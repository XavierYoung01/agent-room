import { createHash } from 'node:crypto'
import { existsSync, lstatSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import type { Metadata } from '@/api/types'

export const CANONICAL_AGY_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

export type AgySqliteStatement = {
    get: (...params: unknown[]) => unknown
    all: (...params: unknown[]) => unknown[]
    run: (...params: unknown[]) => unknown
}

export type AgySqliteDatabase = {
    prepare: (sql: string) => AgySqliteStatement
    exec: (sql: string) => unknown
    close: () => void
}

export function agyStoreDirectory(storeDir?: string): string {
    const raw = resolve(storeDir?.trim() || process.env.HAPI_AGY_STORE_DIR?.trim() || join(homedir(), '.gemini', 'antigravity-cli'))
    try {
        return existsSync(raw) ? realpathSync(raw) : raw
    } catch {
        return raw
    }
}

export function agyStoreFingerprint(storeDir?: string): string {
    return createHash('sha256').update(`agy:${agyStoreDirectory(storeDir)}`).digest('hex')
}

export function agyConversationSummariesDbPath(storeDir?: string): string {
    return join(agyStoreDirectory(storeDir), 'conversation_summaries.db')
}

export function agyConversationDbPath(sessionId: string, storeDir?: string): string | null {
    if (!CANONICAL_AGY_UUID_RE.test(sessionId)) {
        return null
    }
    return join(agyStoreDirectory(storeDir), 'conversations', `${sessionId}.db`)
}

function isWithinCanonicalDirectory(filePath: string, rootDir: string): boolean {
    const rel = relative(rootDir, filePath)
    return rel !== '' && rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel)
}

export function hasAgyConversationDb(sessionId: string, storeDir?: string): boolean {
    const dbPath = agyConversationDbPath(sessionId, storeDir)
    if (!dbPath) {
        return false
    }
    try {
        const rootReal = agyStoreDirectory(storeDir)
        const conversationsDir = dirname(dbPath)
        const conversationsStat = lstatSync(conversationsDir)
        if (conversationsStat.isSymbolicLink() || !conversationsStat.isDirectory()) {
            return false
        }
        const stat = lstatSync(dbPath)
        if (stat.isSymbolicLink() || !stat.isFile() || stat.size <= 0) {
            return false
        }
        const realDbPath = realpathSync(dbPath)
        return isWithinCanonicalDirectory(realDbPath, rootReal)
    } catch {
        return false
    }
}

export async function openAgySqliteDatabase(
    dbPath: string,
    options?: { readonly?: boolean },
): Promise<AgySqliteDatabase> {
    if (options?.readonly && !existsSync(dbPath)) {
        throw new Error(`SQLite database does not exist: ${dbPath}`)
    }
    if (typeof Bun !== 'undefined') {
        const { Database, SQLiteError } = await import('bun:sqlite')
        let db = new Database(dbPath, options?.readonly ? { readonly: true } : undefined)
        if (options?.readonly) {
            try {
                db.prepare('PRAGMA schema_version').get()
            } catch (error) {
                db.close()
                if (!(error instanceof SQLiteError) || error.code !== 'SQLITE_CANTOPEN') throw error

                // After the provider closes a WAL database, SQLite may need to recreate its sidecars.
                db = new Database(dbPath, { readwrite: true, create: false })
                try {
                    db.exec('PRAGMA query_only = ON')
                    db.prepare('PRAGMA schema_version').get()
                } catch (fallbackError) {
                    db.close()
                    throw fallbackError
                }
            }
        }
        return {
            prepare: (sql: string) => db.prepare(sql) as unknown as AgySqliteStatement,
            exec: (sql: string) => db.exec(sql),
            close: () => db.close(),
        }
    }
    const { DatabaseSync } = await import('node:sqlite')
    let db: InstanceType<typeof DatabaseSync>
    try {
        db = new DatabaseSync(dbPath, options?.readonly ? { readOnly: true } : undefined)
        db.prepare('SELECT 1').get()
    } catch {
        db = new DatabaseSync(dbPath)
    }
    return {
        prepare: (sql: string) => db.prepare(sql) as unknown as AgySqliteStatement,
        exec: (sql: string) => db.exec(sql),
        close: () => db.close(),
    }
}

export async function confirmAgyRoomStartup(
    client: { flushMetadata(): Promise<boolean>; getMetadata(): Readonly<Metadata> | null },
    acpSessionId: string,
    storeFingerprint: string,
    binding?: {
        resume?: {
            nativeSessionId: string
            providerStoreFingerprint: string
        }
    } | null,
    storeDir?: string,
): Promise<Readonly<Metadata> & { agySessionId: string; agyStoreFingerprint: string }> {
    if (!CANONICAL_AGY_UUID_RE.test(acpSessionId)) {
        throw new Error('Antigravity did not return a canonical native session UUID')
    }
    if (!/^[0-9a-f]{64}$/.test(storeFingerprint)) {
        throw new Error('Antigravity store fingerprint is invalid')
    }
    if (binding?.resume) {
        if (
            acpSessionId !== binding.resume.nativeSessionId ||
            storeFingerprint !== binding.resume.providerStoreFingerprint
        ) {
            throw new Error('Antigravity did not resume the requested native session and store')
        }
    }
    if (!hasAgyConversationDb(acpSessionId, storeDir)) {
        throw new Error(`Antigravity native session ${acpSessionId} does not exist in store`)
    }
    if (!await client.flushMetadata()) {
        throw new Error('Antigravity native identity was not acknowledged by Hub')
    }
    const metadata = client.getMetadata()
    if (
        !metadata?.agySessionId ||
        metadata.agySessionId !== acpSessionId ||
        metadata.agyStoreFingerprint !== storeFingerprint ||
        metadata.agyNativeIdentitySource !== 'acp-session'
    ) {
        throw new Error('Antigravity did not confirm the configured Room conversation and store')
    }
    return metadata as Readonly<Metadata> & { agySessionId: string; agyStoreFingerprint: string }
}
