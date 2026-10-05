import { Database } from 'bun:sqlite'
import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** Refuse a room schema migration unless a verified, self-contained SQLite snapshot exists. */
export function backupRoomBeforeMigration(db: Database, dbPath: string): string | null {
    if (dbPath === ':memory:' || dbPath.startsWith('file::memory:')) return null
    const hasMeta = db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='room_schema_meta'").get()
    if (!hasMeta) return null
    const sourceVersion = db.query('SELECT version FROM room_schema_meta WHERE singleton=1').get() as { version: number } | undefined
    if (!sourceVersion || ![1, 2, 3, 4, 5, 6, 7, 8, 9].includes(sourceVersion.version)) return null
    const version = sourceVersion.version

    const root = join(dirname(dbPath), `pre-room-v${version + 1}-backups`)
    const output = join(root, `${new Date().toISOString().replaceAll(':', '').replaceAll('.', '-')}-${randomUUID()}`)
    mkdirSync(output, { recursive: true, mode: 0o700 })
    chmodSync(output, 0o700)
    const snapshot = join(output, 'hapi.db')
    // sqlite3's online backup API includes uncheckpointed WAL pages. Never copy
    // the live db file itself: doing so could silently omit the latest events.
    const backup = spawnSync('/usr/bin/sqlite3', ['-bail', dbPath], {
        input: `.backup ${JSON.stringify(snapshot)}\n`, encoding: 'utf8', timeout: 30_000
    })
    if (backup.error || backup.status !== 0) throw new Error(`Room v${version} backup failed; migration refused: ${backup.error?.message ?? backup.stderr}`)
    chmodSync(snapshot, 0o600)
    // .backup preserves the source's WAL journal mode. Convert the standalone
    // snapshot to DELETE so it is readable without sidecar files when restored.
    const standalone = new Database(snapshot, { readwrite: true, strict: true })
    try { standalone.exec('PRAGMA journal_mode = DELETE') } finally { standalone.close() }
    const verification = new Database(snapshot, { readonly: true, strict: true })
    try {
        const integrity = verification.query('PRAGMA integrity_check').get() as { integrity_check: string } | undefined
        const copiedVersion = verification.query('SELECT version FROM room_schema_meta WHERE singleton=1').get() as { version: number } | undefined
        if (integrity?.integrity_check !== 'ok' || copiedVersion?.version !== version) {
            throw new Error(`Room v${version} backup invalid: integrity=${integrity?.integrity_check ?? 'missing'}, version=${copiedVersion?.version ?? 'missing'}`)
        }
    } finally {
        verification.close()
    }
    const bytes = readFileSync(snapshot)
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    const manifest = { createdAt: Date.now(), sourceDb: dbPath, roomSchemaVersion: version,
        files: [{ path: 'hapi.db', size: statSync(snapshot).size, sha256 }] }
    writeFileSync(join(output, 'manifest.json'), JSON.stringify(manifest, null, 2), { mode: 0o600, flag: 'wx' })
    if (createHash('sha256').update(readFileSync(snapshot)).digest('hex') !== sha256) throw new Error(`Room v${version} backup checksum mismatch; migration refused`)
    return output
}
