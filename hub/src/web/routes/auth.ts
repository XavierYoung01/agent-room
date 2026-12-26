import { Hono } from 'hono'
import { deleteCookie, getCookie, setCookie } from 'hono/cookie'
import { SignJWT } from 'jose'
import { AuthRequestSchema } from '@hapi/protocol'
import { getConfiguration } from '../../configuration'
import { constantTimeEquals } from '../../utils/crypto'
import { parseAccessToken } from '../../utils/accessToken'
import { validateTelegramInitData } from '../telegramInitData'
import { getOrCreateOwnerId } from '../../config/ownerId'
import type { WebAppEnv } from '../middleware/auth'
import type { Store } from '../../store'
import {
    AGENT_ROOM_SESSION_COOKIE,
    AGENT_ROOM_SESSION_SECONDS,
    digestToken,
    type AccountCenterAuth,
    type AccountIdentity
} from '../../auth/accountCenterAuth'

const LOGIN_WINDOW_MS = 10 * 60 * 1000
const LOGIN_FAILURE_LIMIT = 8
// Per-username cap across all addresses, so rotating IPs cannot keep guessing
// one account. Kept above the per-address cap for the owner's own typos.
const LOGIN_USERNAME_FAILURE_LIMIT = 10
const LOGIN_FAILURE_KEYS_MAX = 10_000

/** Sliding-window failure counters keyed by address and by username. */
export class LoginFailureLimiter {
    private readonly failures = new Map<string, number[]>()

    constructor(private readonly now: () => number = Date.now) {}

    private recent(key: string, now: number): number[] {
        const recent = (this.failures.get(key) ?? []).filter(at => at > now - LOGIN_WINDOW_MS)
        if (recent.length > 0) this.failures.set(key, recent)
        else this.failures.delete(key)
        return recent
    }

    blocked(address: string, username: string): boolean {
        const now = this.now()
        return this.recent(`ip:${address}`, now).length >= LOGIN_FAILURE_LIMIT
            || this.recent(`user:${normalizeLoginUsername(username)}`, now).length >= LOGIN_USERNAME_FAILURE_LIMIT
    }

    recordFailure(address: string, username: string): void {
        const now = this.now()
        if (this.failures.size >= LOGIN_FAILURE_KEYS_MAX) {
            for (const key of [...this.failures.keys()]) this.recent(key, now)
        }
        for (const key of [`ip:${address}`, `user:${normalizeLoginUsername(username)}`]) {
            this.failures.set(key, [...this.recent(key, now), now])
        }
    }

    /** A success clears its address only; the username window keeps guarding the account. */
    recordSuccess(address: string): void {
        this.failures.delete(`ip:${address}`)
    }
}

function normalizeLoginUsername(username: string): string {
    return username.trim().toLowerCase()
}

function requestAddress(c: { req: { header(name: string): string | undefined } }): string {
    return c.req.header('CF-Connecting-IP')?.slice(0, 64)
        ?? c.req.header('x-forwarded-for')?.split(',')[0]?.trim().slice(0, 64)
        ?? 'local'
}

export function sameOrigin(c: { req: { header(name: string): string | undefined, url: string } }): boolean {
    const origin = c.req.header('origin')
    if (!origin || origin === 'null') return true
    try {
        const requestUrl = new URL(c.req.url)
        const allowedHosts = new Set([requestUrl.host.toLowerCase()])
        for (const name of ['host', 'x-forwarded-host']) {
            const host = c.req.header(name)?.split(',')[0]?.trim().toLowerCase()
            if (host) allowedHosts.add(host)
        }
        return allowedHosts.has(new URL(origin).host.toLowerCase())
    } catch {
        return false
    }
}

async function issueJwt(
    jwtSecret: Uint8Array,
    input: { userId: number, namespace: string, account?: AccountIdentity, sessionHash?: string }
): Promise<string> {
    if (input.account && !input.sessionHash) throw new Error('Account session is required for JWT')
    const token = new SignJWT({
        uid: input.userId,
        ns: input.namespace,
        ...(input.account ? { aid: input.account.id, sid: input.sessionHash } : {})
    })
        .setProtectedHeader({ alg: 'HS256' })
        .setIssuedAt()
        .setExpirationTime(input.account ? '15m' : '4h')
    return await token.sign(jwtSecret)
}

export function createAuthRoutes(
    jwtSecret: Uint8Array,
    store: Store,
    accountAuth: AccountCenterAuth | null = null
): Hono<WebAppEnv> {
    const app = new Hono<WebAppEnv>()
    const failures = new LoginFailureLimiter()

    app.get('/auth/methods', (c) => c.json({ accountCenter: accountAuth !== null }))

    app.post('/auth/logout', (c) => {
        if (!sameOrigin(c)) return c.json({ error: 'Cross-origin request denied' }, 403)
        const session = getCookie(c, AGENT_ROOM_SESSION_COOKIE)
        if (session) accountAuth?.deleteSession(session)
        deleteCookie(c, AGENT_ROOM_SESSION_COOKIE, { path: '/' })
        return c.json({ ok: true })
    })

    app.post('/auth', async (c) => {
        const json = await c.req.json().catch(() => null)
        const parsed = AuthRequestSchema.safeParse(json)
        if (!parsed.success) {
            return c.json({ error: 'Invalid body' }, 400)
        }

        let userId: number
        let username: string | undefined
        let firstName: string | undefined
        let lastName: string | undefined
        let namespace: string
        let account: AccountIdentity | undefined
        let sessionHash: string | undefined

        // Access Token authentication (CLI_API_TOKEN)
        if ('accessToken' in parsed.data) {
            const configuration = getConfiguration()
            const parsedToken = parseAccessToken(parsed.data.accessToken)
            if (!parsedToken || !constantTimeEquals(parsedToken.baseToken, configuration.cliApiToken)) {
                return c.json({ error: 'Invalid access token' }, 401)
            }
            userId = await getOrCreateOwnerId()
            firstName = 'Web User'
            namespace = parsedToken.namespace
        } else if ('initData' in parsed.data) {
            const configuration = getConfiguration()
            if (!configuration.telegramEnabled || !configuration.telegramBotToken) {
                return c.json({ error: 'Telegram authentication is disabled. Configure TELEGRAM_BOT_TOKEN.' }, 503)
            }

            // Telegram initData authentication
            const result = validateTelegramInitData(parsed.data.initData, configuration.telegramBotToken)
            if (!result.ok) {
                return c.json({ error: result.error }, 401)
            }

            const telegramUserId = String(result.user.id)
            const storedUser = store.users.getUser('telegram', telegramUserId)
            if (!storedUser) {
                return c.json({ error: 'not_bound' }, 401)
            }

            userId = await getOrCreateOwnerId()
            username = result.user.username
            firstName = result.user.first_name
            lastName = result.user.last_name
            namespace = storedUser.namespace
        } else {
            if (!accountAuth) return c.json({ error: 'Account Center authentication is not configured' }, 503)
            if ('username' in parsed.data) {
                if (!sameOrigin(c)) return c.json({ error: 'Cross-origin request denied' }, 403)
                const address = requestAddress(c)
                if (failures.blocked(address, parsed.data.username)) {
                    return c.json({ error: 'Too many login attempts. Please try again later.' }, 429)
                }
                account = await accountAuth.authenticate(parsed.data.username, parsed.data.password) ?? undefined
                if (!account) {
                    failures.recordFailure(address, parsed.data.username)
                    return c.json({ error: 'Invalid username, password, or service access' }, 401)
                }
                failures.recordSuccess(address)
                const session = accountAuth.createSession(account.id)
                sessionHash = digestToken(session)
                const secure = c.req.header('x-forwarded-proto')?.split(',')[0]?.trim() === 'https'
                    || new URL(c.req.url).protocol === 'https:'
                setCookie(c, AGENT_ROOM_SESSION_COOKIE, session, {
                    httpOnly: true,
                    secure,
                    sameSite: 'Strict',
                    maxAge: AGENT_ROOM_SESSION_SECONDS,
                    path: '/'
                })
            } else {
                const session = getCookie(c, AGENT_ROOM_SESSION_COOKIE) ?? ''
                account = accountAuth.userForSession(session) ?? undefined
                if (!account) return c.json({ error: 'Account session is missing or expired' }, 401)
                sessionHash = digestToken(session)
            }
            userId = await getOrCreateOwnerId()
            username = account.username
            firstName = account.username
            namespace = 'default'
        }

        const token = await issueJwt(jwtSecret, { userId, namespace, account, sessionHash })

        c.header('Cache-Control', 'no-store')
        return c.json({
            token,
            user: {
                id: userId,
                username,
                firstName,
                lastName
            }
        })
    })

    return app
}
