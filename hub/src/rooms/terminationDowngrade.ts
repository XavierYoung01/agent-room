import { Database } from 'bun:sqlite'

/** The release runner must first stop Hub and save a consistent cutover copy.
 * This preserves empty v9 tables so a future v8-to-v9 round trip can verify
 * their exact schema; after the first job, only forward repair is permitted.
 */
export function downgradeUnusedRoomTermination(db: Database): void {
    db.transaction(() => {
        const version = db.prepare('SELECT version FROM room_schema_meta WHERE singleton=1').get() as { version: number } | undefined
        if (version?.version !== 9) throw new Error('Only room schema v9 can be downgraded to v8')
        if ((db.prepare('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check !== 'ok' ||
            db.prepare('PRAGMA foreign_key_check').get()) throw new Error('Room database integrity is not proven')
        for (const table of ['room_termination_jobs', 'room_termination_targets', 'room_termination_anomalies']) {
            if (db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get()) throw new Error('A Room termination job exists; forward repair only')
        }
        if (db.prepare("SELECT 1 FROM room_rooms WHERE lifecycle_state IN ('deleting','closed') LIMIT 1").get() ||
            db.prepare("SELECT 1 FROM room_events WHERE kind LIKE 'room_termination_%' LIMIT 1").get()) {
            throw new Error('Room termination history exists; forward repair only')
        }
        db.prepare('UPDATE room_schema_meta SET version=8 WHERE singleton=1 AND version=9').run()
    })()
}
