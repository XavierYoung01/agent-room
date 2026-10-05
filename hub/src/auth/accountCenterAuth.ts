import { Database } from 'bun:sqlite'
import { createHash, pbkdf2, randomBytes, timingSafeEqual } from 'node:crypto'
import { promisify } from 'node:util'

const deriveKey = promisify(pbkdf2)

export const AGENT_ROOM_SERVICE = 'agent_room'
export const AGENT_ROOM_SESSION_COOKIE = 'agent_room_session'
export const AGENT_ROOM_SESSION_SECONDS = 12 * 60 * 60

type AccountRow = {
    id: string
    username: string
    pw_hash: string
}

export type AccountIdentity = {
    id: string
    username: string
}

function digestToken(token: string): string {
    return createHash('sha256').update(token).digest('hex')
}

async function verifyPassword(password: string, stored: string): Promise<boolean> {
    try {
        const parts = stored.split('$')
        let rounds: number
        let salt: string
        let expectedHex: string
        if (parts.length === 4 && parts[0] === 'pbkdf2_sha256') {
            rounds = Number(parts[1])
            salt = parts[2] ?? ''
            expectedHex = parts[3] ?? ''
        } else if (parts.length === 2) {
            rounds = 260_000
            salt = parts[0] ?? ''
            expectedHex = parts[1] ?? ''
        } else {
            return false
        }
        if (!Number.isInteger(rounds) || rounds < 100_000 || rounds > 2_000_000) return false
        const expected = Buffer.from(expectedHex, 'hex')
        if (expected.length === 0 || expected.toString('hex') !== expectedHex.toLowerCase()) return false
        const actual = await deriveKey(password, salt, rounds, expected.length, 'sha256')
        return timingSafeEqual(actual, expected)
    } catch {
        return false
    }
}

function withDatabase<T>(path: string, readonly: boolean, operation: (db: Database) => T): T {
    // SQLite readonly handles cannot attach a WAL index when the writer has
    // removed the last -shm file. Open the existing account DB read/write, then
    // enforce query-only mode at SQLite level so WAL databases remain readable.
    const db = new Database(path, readonly
        ? { readwrite: true, strict: true }
        : { create: true, readwrite: true, strict: true })
    try {
        db.exec('PRAGMA busy_timeout = 10000')
        if (readonly) db.exec('PRAGMA query_only = ON')
        return operation(db)
    } finally {
        db.close()
    }
}

export class AccountCenterAuth {
    constructor(
        private readonly accountDbPath: string,
        private readonly sessionDbPath: string,
        private readonly now: () => number = Date.now
    ) {
        withDatabase(this.sessionDbPath, false, (db) => {
            db.exec(`
                CREATE TABLE IF NOT EXISTS room_web_sessions (
                    token_hash TEXT PRIMARY KEY,
                    account_user_id TEXT NOT NULL,
                    expires_at INTEGER NOT NULL,
                    created_at INTEGER NOT NULL
                );
                CREATE INDEX IF NOT EXISTS idx_room_web_sessions_expiry
                    ON room_web_sessions(expires_at);
            `)
            db.prepare('DELETE FROM room_web_sessions WHERE expires_at <= ?').run(this.now())
        })
    }

    async authenticate(username: string, password: string): Promise<AccountIdentity | null> {
        const normalized = username.trim()
        if (!normalized || !password) return null
        const row = withDatabase(this.accountDbPath, true, (db) => db.query(`
            SELECT u.id, u.username, u.pw_hash
            FROM users u
            JOIN service_access a ON a.user_id = u.id
            WHERE u.username = ? AND u.locked = 0
              AND a.service = ? AND a.enabled = 1
            LIMIT 1
        `).get(normalized, AGENT_ROOM_SERVICE) as AccountRow | null)
        if (!row || !await verifyPassword(password, row.pw_hash)) return null
        return { id: row.id, username: row.username }
    }

    authorizeUser(userId: string): AccountIdentity | null {
        return withDatabase(this.accountDbPath, true, (db) => {
            const row = db.query(`
                SELECT u.id, u.username
                FROM users u
                JOIN service_access a ON a.user_id = u.id
                WHERE u.id = ? AND u.locked = 0
                  AND a.service = ? AND a.enabled = 1
                LIMIT 1
            `).get(userId, AGENT_ROOM_SERVICE) as Pick<AccountRow, 'id' | 'username'> | null
            return row ? { id: row.id, username: row.username } : null
        })
    }

    createSession(userId: string): string {
        const token = randomBytes(32).toString('base64url')
        const now = this.now()
        withDatabase(this.sessionDbPath, false, (db) => db.prepare(`
            INSERT INTO room_web_sessions(token_hash, account_user_id, expires_at, created_at)
            VALUES (?, ?, ?, ?)
        `).run(digestToken(token), userId, now + AGENT_ROOM_SESSION_SECONDS * 1000, now))
        return token
    }

    userForSession(token: string): AccountIdentity | null {
        if (!token) return null
        const tokenHash = digestToken(token)
        const session = withDatabase(this.sessionDbPath, false, (db) => db.query(`
            SELECT account_user_id
            FROM room_web_sessions
            WHERE token_hash = ? AND expires_at > ?
            LIMIT 1
        `).get(tokenHash, this.now()) as { account_user_id: string } | null)
        if (!session) return null
        const user = this.authorizeUser(session.account_user_id)
        if (!user) this.deleteSession(token)
        return user
    }

    deleteSession(token: string): void {
        if (!token) return
        withDatabase(this.sessionDbPath, false, (db) => {
            db.prepare('DELETE FROM room_web_sessions WHERE token_hash = ?').run(digestToken(token))
        })
    }
}

export function createAccountCenterAuthFromEnvironment(sessionDbPath: string): AccountCenterAuth | null {
    const accountDbPath = process.env.AGENT_ROOM_ACCOUNT_DB?.trim()
    if (!accountDbPath) return null
    return new AccountCenterAuth(accountDbPath, sessionDbPath)
}
