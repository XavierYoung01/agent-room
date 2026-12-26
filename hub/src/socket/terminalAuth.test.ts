import { afterEach, expect, it } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { SignJWT } from 'jose'
import { AccountCenterAuth, digestToken } from '../auth/accountCenterAuth'
import { createTerminalAuthMiddleware } from './server'
import type { SocketData } from './socketTypes'

const roots: string[] = []
afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function fixture() {
    const root = mkdtempSync(join(tmpdir(), 'agent-room-terminal-auth-'))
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
    return new AccountCenterAuth(accountDb, join(root, 'room.db'))
}

const secret = new TextEncoder().encode('isolated-terminal-secret-with-enough-length')
const sign = (claims: Record<string, unknown>) => new SignJWT({ uid: 1, ns: 'default', ...claims })
    .setProtectedHeader({ alg: 'HS256' }).setIssuedAt().setExpirationTime('15m').sign(secret)

async function handshake(auth: AccountCenterAuth, token: string): Promise<{ error?: Error, data: SocketData }> {
    const socket = { handshake: { auth: { token } as unknown }, data: {} as SocketData }
    let error: Error | undefined
    await createTerminalAuthMiddleware(secret, auth)(socket, (err) => { error = err })
    return { error, data: socket.data }
}

it('rejects a terminal JWT once its account session has logged out', async () => {
    const auth = fixture()
    const current = auth.createSession('user-1')
    const other = auth.createSession('user-1')
    const currentJwt = await sign({ aid: 'user-1', sid: digestToken(current) })
    const otherJwt = await sign({ aid: 'user-1', sid: digestToken(other) })

    const before = await handshake(auth, currentJwt)
    expect(before.error).toBeUndefined()
    expect(before.data).toEqual({ userId: 1, namespace: 'default' })

    auth.deleteSession(current)
    expect((await handshake(auth, currentJwt)).error?.message).toBe('Account session has ended')
    expect((await handshake(auth, otherJwt)).error).toBeUndefined()
})

it('rejects account terminal JWTs without a bound session or for another account', async () => {
    const auth = fixture()
    const session = auth.createSession('user-1')
    expect((await handshake(auth, await sign({ aid: 'user-1' }))).error?.message).toBe('Account session has ended')
    expect((await handshake(auth, await sign({ aid: 'user-2', sid: digestToken(session) }))).error?.message)
        .toBe('Account session has ended')
})

it('keeps non-account (CLI access token) terminal JWTs working', async () => {
    const auth = fixture()
    const result = await handshake(auth, await sign({}))
    expect(result.error).toBeUndefined()
    expect(result.data.namespace).toBe('default')
})
