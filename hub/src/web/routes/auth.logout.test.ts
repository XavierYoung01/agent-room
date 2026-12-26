import { afterEach, expect, it } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Hono } from 'hono'
import { SignJWT } from 'jose'
import { AccountCenterAuth, digestToken } from '../../auth/accountCenterAuth'
import { createAuthMiddleware, type WebAppEnv } from '../middleware/auth'
import { createAuthRoutes } from './auth'
import type { Store } from '../../store'

const roots: string[] = []
afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

it('ends only the current browser session and immediately rejects its bearer token', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agent-room-logout-'))
    roots.push(root)
    const accountDb = join(root, 'accounts.db')
    const db = new Database(accountDb)
    db.exec(`
        CREATE TABLE users(id TEXT PRIMARY KEY, username TEXT, pw_hash TEXT, locked INTEGER);
        CREATE TABLE service_access(user_id TEXT, service TEXT, enabled INTEGER);
        INSERT INTO users VALUES ('user-1', 'fixture', 'unused', 0);
        INSERT INTO service_access VALUES ('user-1', 'agent_room', 1);
    `)
    db.close()

    const auth = new AccountCenterAuth(accountDb, join(root, 'room.db'))
    const current = auth.createSession('user-1')
    const other = auth.createSession('user-1')
    const secret = new TextEncoder().encode('isolated-test-secret-with-enough-length')
    const bearer = async (session: string, includeSession = true) => new SignJWT({
        uid: 1, ns: 'default', aid: 'user-1',
        ...(includeSession ? { sid: digestToken(session) } : {})
    }).setProtectedHeader({ alg: 'HS256' }).setIssuedAt().setExpirationTime('15m').sign(secret)

    const app = new Hono<WebAppEnv>()
    app.use('/api/*', createAuthMiddleware(secret, auth))
    app.route('/api', createAuthRoutes(secret, {} as Store, auth))
    app.get('/api/private', (c) => c.json({ id: c.get('accountId') }))

    const requestPrivate = (jwt: string) => app.request('http://localhost/api/private', {
        headers: { authorization: `Bearer ${jwt}` }
    })
    const currentJwt = await bearer(current)
    const otherJwt = await bearer(other)
    expect((await requestPrivate(currentJwt)).status).toBe(200)
    expect((await requestPrivate(otherJwt)).status).toBe(200)
    expect((await requestPrivate(await bearer(current, false))).status).toBe(401)

    const logout = await app.request('http://localhost/api/auth/logout', {
        method: 'POST',
        headers: { cookie: `agent_room_session=${current}`, origin: 'http://localhost' }
    })
    expect(logout.status).toBe(200)
    expect(logout.headers.get('set-cookie')).toContain('agent_room_session=')
    expect(auth.userForSession(current)).toBeNull()
    expect((await requestPrivate(currentJwt)).status).toBe(401)
    expect((await requestPrivate(otherJwt)).status).toBe(200)

    const refresh = await app.request('http://localhost/api/auth', {
        method: 'POST',
        headers: { cookie: `agent_room_session=${current}`, 'content-type': 'application/json' },
        body: JSON.stringify({ accountSession: true })
    })
    expect(refresh.status).toBe(401)
})
