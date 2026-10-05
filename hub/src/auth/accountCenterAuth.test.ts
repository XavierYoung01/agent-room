import { afterEach, describe, expect, it } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { pbkdf2Sync } from 'node:crypto'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { AccountCenterAuth } from './accountCenterAuth'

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
        auth.deleteSession(token)
        expect(auth.userForSession(token)).toBeNull()

        const expiring = auth.createSession('user-1')
        now += 13 * 60 * 60 * 1000
        expect(auth.userForSession(expiring)).toBeNull()
    })
})
