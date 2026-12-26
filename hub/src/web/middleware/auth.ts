import type { MiddlewareHandler } from 'hono'
import { z } from 'zod'
import { jwtVerify } from 'jose'
import { isAccountJwtSessionActive, type AccountCenterAuth } from '../../auth/accountCenterAuth'

export type WebAppEnv = {
    Variables: {
        userId: number
        namespace: string
        accountId: string | null
    }
}

const jwtPayloadSchema = z.object({
    uid: z.number(),
    ns: z.string(),
    aid: z.string().optional(),
    sid: z.string().optional()
})

export function createAuthMiddleware(
    jwtSecret: Uint8Array,
    accountAuth: AccountCenterAuth | null = null
): MiddlewareHandler<WebAppEnv> {
    return async (c, next) => {
        const path = c.req.path
        if (path === '/api/auth' || path.startsWith('/api/auth/') || path === '/api/bind' || path.startsWith('/api/room-tools/') || path === '/api/room-reminders/events') {
            await next()
            return
        }

        const authorization = c.req.header('authorization')
        const tokenFromHeader = authorization?.startsWith('Bearer ') ? authorization.slice('Bearer '.length) : undefined
        const tokenFromQuery = path === '/api/events' ? c.req.query().token : undefined
        const token = tokenFromHeader ?? tokenFromQuery

        if (!token) {
            return c.json({ error: 'Missing authorization token' }, 401)
        }

        try {
            const verified = await jwtVerify(token, jwtSecret, { algorithms: ['HS256'] })
            const parsed = jwtPayloadSchema.safeParse(verified.payload)
            if (!parsed.success) {
                return c.json({ error: 'Invalid token payload' }, 401)
            }
            if (!isAccountJwtSessionActive(accountAuth, parsed.data)) {
                return c.json({ error: 'Account session has ended' }, 401)
            }

            c.set('userId', parsed.data.uid)
            c.set('namespace', parsed.data.ns)
            c.set('accountId', parsed.data.aid ?? null)
            await next()
            return
        } catch {
            return c.json({ error: 'Invalid token' }, 401)
        }
    }
}
