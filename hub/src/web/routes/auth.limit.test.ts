import { afterEach, describe, expect, it } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { pbkdf2Sync } from 'node:crypto'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Hono } from 'hono'
import { AccountCenterAuth } from '../../auth/accountCenterAuth'
import type { WebAppEnv } from '../middleware/auth'
import { createAuthRoutes, LoginFailureLimiter } from './auth'
import type { Store } from '../../store'

const roots: string[] = []
afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('LoginFailureLimiter', () => {
    it('limits one username across rotating addresses', () => {
        const limiter = new LoginFailureLimiter(() => 1_000)
        for (let i = 0; i < 10; i++) {
            expect(limiter.blocked(`198.51.100.${i}`, 'Owner')).toBe(false)
            limiter.recordFailure(`198.51.100.${i}`, ' owner ')
        }
        expect(limiter.blocked('203.0.113.9', 'OWNER')).toBe(true)
        expect(limiter.blocked('203.0.113.9', 'someone-else')).toBe(false)
    })

    it('keeps the per-address limit and its sliding window', () => {
        let now = 1_000
        const limiter = new LoginFailureLimiter(() => now)
        for (let i = 0; i < 8; i++) limiter.recordFailure('198.51.100.1', `user-${i}`)
        expect(limiter.blocked('198.51.100.1', 'fresh-user')).toBe(true)
        expect(limiter.blocked('198.51.100.2', 'fresh-user')).toBe(false)
        now += 10 * 60 * 1000 + 1
        expect(limiter.blocked('198.51.100.1', 'fresh-user')).toBe(false)
    })

    it('clears only the address on success', () => {
        const limiter = new LoginFailureLimiter(() => 1_000)
        for (let i = 0; i < 10; i++) limiter.recordFailure('198.51.100.1', 'owner')
        limiter.recordSuccess('198.51.100.1')
        expect(limiter.blocked('198.51.100.1', 'other')).toBe(false)
        expect(limiter.blocked('198.51.100.1', 'owner')).toBe(true)
    })
})

it('returns 429 for a username guessed from many addresses', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agent-room-login-limit-'))
    roots.push(root)
    const accountDb = join(root, 'accounts.db')
    const salt = 'test-salt'
    const digest = pbkdf2Sync('correct horse battery staple', salt, 100_000, 32, 'sha256').toString('hex')
    const db = new Database(accountDb)
    db.exec(`
        CREATE TABLE users(id TEXT PRIMARY KEY, username TEXT, pw_hash TEXT, locked INTEGER);
        CREATE TABLE service_access(user_id TEXT, service TEXT, enabled INTEGER);
    `)
    db.prepare('INSERT INTO users VALUES (?, ?, ?, 0)').run('user-1', 'fixture', `pbkdf2_sha256$100000$${salt}$${digest}`)
    db.prepare('INSERT INTO service_access VALUES (?, ?, 1)').run('user-1', 'agent_room')
    db.close()

    const app = new Hono<WebAppEnv>()
    app.route('/api', createAuthRoutes(new TextEncoder().encode('isolated-limit-secret'), {} as Store,
        new AccountCenterAuth(accountDb, join(root, 'room.db'))))
    const login = (address: string, password: string) => app.request('http://localhost/api/auth', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'cf-connecting-ip': address },
        body: JSON.stringify({ username: 'fixture', password })
    })

    for (let i = 0; i < 10; i++) expect((await login(`198.51.100.${i}`, 'wrong')).status).toBe(401)
    // Even the correct password is refused while the username window is full.
    expect((await login('203.0.113.1', 'correct horse battery staple')).status).toBe(429)
})
