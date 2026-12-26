import { afterEach, describe, expect, it } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { pbkdf2Sync } from 'node:crypto'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { AccountCenterAuth, AGENT_ROOM_SESSION_SECONDS, digestToken, isAccountJwtSessionActive } from './accountCenterAuth'

const roots: string[] = []

afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function fixture() {
    const root = mkdtempSync(join(tmpdir(), 'agent-room-auth-'))
    roots.push(root)
    const accountDb = join(root, 'accounts.db')
    const sessionDb = join(root, 'hapi.db')
    const password = 'correct horse battery staple'
    const salt = 'test-salt'
    const digest = pbkdf2Sync(password, salt, 100_000, 32, 'sha256').toString('hex')
    const db = new Database(accountDb)
    db.exec(`
        CREATE TABLE users(id TEXT PRIMARY KEY, username TEXT, pw_hash TEXT, locked INTEGER);
        CREATE TABLE service_access(user_id TEXT, service TEXT, enabled INTEGER);
    `)
    db.prepare('INSERT INTO users VALUES (?, ?, ?, 0)').run('user-1', 'joelyang', `pbkdf2_sha256$100000$${salt}$${digest}`)
    db.prepare('INSERT INTO service_access VALUES (?, ?, 1)').run('user-1', 'agent_room')
    db.exec('PRAGMA journal_mode = WAL')
    db.close()
    return { root, accountDb, sessionDb, password }
}

describe('AccountCenterAuth', () => {
    it('authenticates only users with Agent Room access and stores session digests', async () => {
        const item = fixture()
        const auth = new AccountCenterAuth(item.accountDb, item.sessionDb)
        expect(await auth.authenticate('joelyang', item.password)).toEqual({ id: 'user-1', username: 'joelyang' })
        expect(await auth.authenticate('joelyang', 'wrong password')).toBeNull()

        const token = auth.createSession('user-1')
        expect(auth.userForSession(token)?.username).toBe('joelyang')
        expect(readFileSync(item.sessionDb).includes(Buffer.from(token))).toBe(false)

        const db = new Database(item.accountDb)
        db.prepare("UPDATE service_access SET enabled = 0 WHERE service = 'agent_room'").run()
        db.close()
        expect(auth.userForSession(token)).toBeNull()
    })

    it('expires and deletes sessions without retaining the raw token', () => {
        const item = fixture()
        let now = 1_000
        const auth = new AccountCenterAuth(item.accountDb, item.sessionDb, () => now)
        const token = auth.createSession('user-1')
        expect(auth.userForSession(token)?.id).toBe('user-1')
        expect(auth.userForSessionHash(digestToken(token))?.id).toBe('user-1')
        const otherDevice = auth.createSession('user-1')
        auth.deleteSession(token)
        expect(auth.userForSession(token)).toBeNull()
        expect(auth.userForSessionHash(digestToken(token))).toBeNull()
        expect(auth.userForSession(otherDevice)?.id).toBe('user-1')

        const expiring = auth.createSession('user-1')
        now += AGENT_ROOM_SESSION_SECONDS * 1000 + 1
        expect(auth.userForSession(expiring)).toBeNull()
    })

    it('binds account JWT claims to a live session of the same account', () => {
        const item = fixture()
        const auth = new AccountCenterAuth(item.accountDb, item.sessionDb)
        const session = auth.createSession('user-1')
        const sid = digestToken(session)
        expect(isAccountJwtSessionActive(auth, { aid: 'user-1', sid })).toBe(true)
        expect(isAccountJwtSessionActive(auth, { aid: 'user-1' })).toBe(false)
        expect(isAccountJwtSessionActive(auth, { aid: 'user-2', sid })).toBe(false)
        expect(isAccountJwtSessionActive(null, { aid: 'user-1', sid })).toBe(false)
        expect(isAccountJwtSessionActive(null, {})).toBe(true)
        auth.deleteSession(session)
        expect(isAccountJwtSessionActive(auth, { aid: 'user-1', sid })).toBe(false)
    })

    it('spends a full password derivation on unknown usernames', async () => {
        const item = fixture()
        const auth = new AccountCenterAuth(item.accountDb, item.sessionDb)
        // Warm up SQLite and the PBKDF2 worker before timing.
        await auth.authenticate('joelyang', 'warm-up wrong password')
        let started = performance.now()
        expect(await auth.authenticate('joelyang', 'wrong password')).toBeNull()
        const knownMs = performance.now() - started
        started = performance.now()
        expect(await auth.authenticate('no-such-user', 'wrong password')).toBeNull()
        const unknownMs = performance.now() - started
        // Fixture hash uses 100k rounds; the unknown-user path uses 600k. Before
        // the fix it returned without any derivation (well under 1 ms).
        expect(unknownMs).toBeGreaterThan(knownMs * 0.8)
    })
})
