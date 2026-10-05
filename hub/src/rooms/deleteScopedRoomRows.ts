import { Database } from 'bun:sqlite'
import { RoomConflictError } from './errors'

function quoteIdentifier(value: string): string {
    return `"${value.replaceAll('"', '""')}"`
}

function roomScopedTables(db: Database): string[] {
    const tables = db.prepare(`SELECT name FROM sqlite_master
        WHERE type='table' AND name LIKE 'room_%' AND name NOT LIKE 'sqlite_%'
          AND name NOT IN ('room_rooms','room_purge_jobs') ORDER BY name`)
        .all() as Array<{ name: string }>
    return tables.filter(({ name }) => (db.prepare(`PRAGMA table_info(${quoteIdentifier(name)})`)
        .all() as Array<{ name: string }>).some(column => column.name === 'room_id')).map(row => row.name)
}

function hasTable(db: Database, name: string): boolean {
    return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name))
}

function hapiSessionChildTables(db: Database): string[] {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
        .all() as Array<{ name: string }>
    return tables.filter(({ name }) => {
        if (name.startsWith('room_')) return false
        const columns = db.prepare(`PRAGMA table_info(${quoteIdentifier(name)})`).all() as Array<{ name: string }>
        if (!columns.some(column => column.name === 'session_id')) return false
        const foreignKeys = db.prepare(`PRAGMA foreign_key_list(${quoteIdentifier(name)})`).all() as
            Array<{ table: string; from: string; on_delete: string }>
        if (!foreignKeys.some(key => key.table === 'sessions' && key.from === 'session_id' && key.on_delete === 'CASCADE'))
            throw new RoomConflictError(`HAPI session child ${name} has no safe cascade`)
        return true
    }).map(row => row.name)
}

export type RoomNativeCopy = {
    provider: 'claude' | 'codex'
    hapiSessionId: string
    nativeSessionId: string
    providerStoreFingerprint: string
}

/** Capture exact provider copy identities before deleting their Room bindings. */
export function collectRoomNativeCopies(db: Database, roomId: string): RoomNativeCopy[] {
    const rows = db.prepare(`SELECT DISTINCT hapi_session_id sessionId,provider,native_session_key nativeKey,
        provider_store_fingerprint storeFingerprint
        FROM room_native_task_reservations WHERE room_id=? AND hapi_session_id IS NOT NULL`)
        .all(roomId) as Array<{ sessionId: string; provider: string; nativeKey: string | null;
            storeFingerprint: string | null }>
    if (rows.length && !hasTable(db, 'sessions'))
        throw new RoomConflictError('Native HAPI session table is missing')
    const copies = new Map<string, RoomNativeCopy>()
    for (const row of rows) {
        if (!row.nativeKey || !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(row.nativeKey) ||
            !['claude','codex'].includes(row.provider) || !row.storeFingerprint ||
            !/^[\da-f]{64}$/.test(row.storeFingerprint))
            throw new RoomConflictError('Native session ownership is incomplete')
        if (db.prepare('SELECT 1 FROM room_members WHERE room_id<>? AND session_id=? LIMIT 1')
            .get(roomId, row.sessionId) ||
            db.prepare('SELECT 1 FROM room_native_task_reservations WHERE room_id<>? AND hapi_session_id=? LIMIT 1')
                .get(roomId, row.sessionId))
            throw new RoomConflictError('Native HAPI session is shared with another Room')
        const session = db.prepare('SELECT metadata FROM sessions WHERE id=?').get(row.sessionId) as
            { metadata: string | null } | undefined
        if (!session) throw new RoomConflictError('Native HAPI session is missing')
        let metadata: Record<string, unknown>
        try { metadata = JSON.parse(session.metadata ?? '{}') as Record<string, unknown> }
        catch { throw new RoomConflictError('Native HAPI session metadata is invalid') }
        const nativeField = row.provider === 'codex' ? 'codexSessionId' : 'claudeSessionId'
        const storeField = row.provider === 'codex' ? 'codexStoreFingerprint' : 'claudeStoreFingerprint'
        if (metadata.startedBy !== 'runner' || metadata[nativeField] !== row.nativeKey ||
            metadata[storeField] !== row.storeFingerprint)
            throw new RoomConflictError('Native HAPI session identity is not attested')
        const duplicate = db.prepare(`SELECT 1 FROM sessions WHERE id<>? AND json_valid(metadata)
            AND json_extract(metadata,?)=? LIMIT 1`).get(row.sessionId, `$.${nativeField}`, row.nativeKey)
        if (duplicate) throw new RoomConflictError('Native provider session is shared by another HAPI session')
        const copy: RoomNativeCopy = { provider: row.provider as 'claude' | 'codex',
            hapiSessionId: row.sessionId, nativeSessionId: row.nativeKey,
            providerStoreFingerprint: row.storeFingerprint }
        const prior = copies.get(row.sessionId)
        if (prior && JSON.stringify(prior) !== JSON.stringify(copy))
            throw new RoomConflictError('Native HAPI session has conflicting provider identities')
        copies.set(row.sessionId, copy)
    }
    return [...copies.values()].sort((a, b) => a.hapiSessionId.localeCompare(b.hapiSessionId))
}

/**
 * Final Hub row deletion after persistent write fence, exact stops, and Monitor cleanup.
 * Provider history is never touched. Media and backup cleanup follow separately.
 */
export function deleteScopedRoomRows(db: Database, roomId: string): { removedRows: number; tablesChecked: number } {
    db.exec('PRAGMA secure_delete=ON')
    return db.transaction(() => {
        const job = db.prepare("SELECT state FROM room_purge_jobs WHERE target_room_id=?")
            .get(roomId) as { state: string } | undefined
        if (!job || job.state !== 'runner_cleared')
            throw new RoomConflictError('Room purge has no completed Monitor and Runner fences')
        const room = db.prepare('SELECT lifecycle_state FROM room_rooms WHERE id=?')
            .get(roomId) as { lifecycle_state: string } | undefined
        if (!room || room.lifecycle_state !== 'deleting')
            throw new RoomConflictError('Room erasure write fence is not active')
        if (db.prepare(`SELECT 1 FROM room_members WHERE room_id=? AND origin='owned' AND state!='removed'
            AND NOT (execution_backend='native-hapi' AND state='offline' AND automation_held=1
                AND EXISTS (SELECT 1 FROM room_native_member_operations o
                    WHERE o.room_id=room_members.room_id AND o.member_id=room_members.id
                      AND o.state='stopped' AND o.expected_epoch=room_members.control_epoch-1)) LIMIT 1`).get(roomId))
            throw new RoomConflictError('A Room-owned Agent lacks a verified exact stop')
        const retained = JSON.parse((db.prepare('SELECT stop_commands_json FROM room_purge_jobs WHERE target_room_id=?')
            .get(roomId) as { stop_commands_json: string }).stop_commands_json) as Array<{ memberId: string; commandId: string; retained?: true }>
        const unsettled = db.prepare("SELECT member_id,command_id,expected_epoch FROM room_native_member_operations WHERE room_id=? AND state!='stopped'")
            .all(roomId) as Array<{ member_id: string; command_id: string; expected_epoch: number }>
        for (const op of unsettled) {
            if (!retained.some(item => item.retained && item.memberId === op.member_id && item.commandId === op.command_id) ||
                !db.prepare("SELECT 1 FROM room_members WHERE room_id=? AND id=? AND origin='attached' AND automation_held=1 AND control_epoch=?")
                    .get(roomId, op.member_id, op.expected_epoch))
                throw new RoomConflictError('Native stop outcome is unsettled')
        }
        if (db.prepare(`SELECT 1 FROM room_native_task_reservations WHERE room_id=?
            AND state IN ('reserved','starting','unknown_attempt','cancel_requested','settling','blocked') LIMIT 1`).get(roomId))
            throw new RoomConflictError('Native launch or cancellation outcome is unsettled')
        if (db.prepare("SELECT 1 FROM room_manager_launch_requests WHERE room_id=? AND state IN ('reserved','unknown') LIMIT 1").get(roomId))
            throw new RoomConflictError('Manager launch outcome is unsettled')
        if (db.prepare("SELECT 1 FROM room_deliveries WHERE room_id=? AND state='sending' LIMIT 1").get(roomId))
            throw new RoomConflictError('A delivery is still sending')
        const before = JSON.stringify(db.prepare('PRAGMA foreign_key_check').all())
        const ownedHapiSessions = collectRoomNativeCopies(db, roomId).map(copy => copy.hapiSessionId)
        const sessionChildTables = ownedHapiSessions.length ? hapiSessionChildTables(db) : []
        const tables = roomScopedTables(db)
        let removedRows = 1
        for (const table of tables) removedRows += (db.prepare(`SELECT count(*) n FROM ${quoteIdentifier(table)} WHERE room_id=?`)
            .get(roomId) as { n: number }).n
        // NO ACTION child relationships make a single fixed table order unsafe.
        // Every successful statement remains inside one transaction; if none can
        // advance, the whole operation rolls back without losing a single row.
        let remaining = tables
        while (remaining.length) {
            const blocked: string[] = []
            for (const table of remaining) {
                try { db.prepare(`DELETE FROM ${quoteIdentifier(table)} WHERE room_id=?`).run(roomId) }
                catch (error) {
                    if (!(error instanceof Error) || !/FOREIGN KEY constraint failed/i.test(error.message)) throw error
                    blocked.push(table)
                }
            }
            if (blocked.length === remaining.length)
                throw new RoomConflictError('Room records have an unresolved foreign key dependency')
            remaining = blocked
        }
        // Keep the fenced Room header visible to its owner while media and
        // shared backup history are still being cleared. The final step
        // removes it and commits the minimal tombstone in one transaction.
        db.prepare("UPDATE room_rooms SET name='Deleting room',directory='',arrangement='',updated_at=? WHERE id=? AND lifecycle_state='deleting'")
            .run(Date.now(), roomId)
        // The Room's native conversation is also stored in HAPI core tables.
        // Delete it only when the exact Runner identity has no other consumer.
        for (const sessionId of ownedHapiSessions) {
            if (hasTable(db, 'events')) {
                const events = db.prepare(`DELETE FROM events WHERE related_session_id=? OR source_ref=? OR sink_ref=?`)
                    .run(sessionId, sessionId, sessionId)
                removedRows += events.changes
            }
            for (const table of sessionChildTables) removedRows += (db.prepare(
                `SELECT count(*) n FROM ${quoteIdentifier(table)} WHERE session_id=?`).get(sessionId) as { n: number }).n
            db.prepare('DELETE FROM sessions WHERE id=?').run(sessionId)
            if (db.prepare('SELECT 1 FROM sessions WHERE id=?').get(sessionId))
                throw new RoomConflictError('Native HAPI session changed before erasure')
            for (const table of sessionChildTables) {
                if (db.prepare(`SELECT 1 FROM ${quoteIdentifier(table)} WHERE session_id=? LIMIT 1`).get(sessionId))
                    throw new RoomConflictError(`HAPI session child remains in ${table}`)
            }
            removedRows++
        }
        for (const table of tables) {
            if (db.prepare(`SELECT 1 FROM ${quoteIdentifier(table)} WHERE room_id=? LIMIT 1`).get(roomId))
                throw new RoomConflictError(`Room records remain in ${table}`)
        }
        if (JSON.stringify(db.prepare('PRAGMA foreign_key_check').all()) !== before)
            throw new RoomConflictError('Room record deletion changed foreign key integrity')
        db.prepare(`UPDATE room_purge_jobs SET state='records_deleted',removed_rows=?,
            stop_commands_json=?,updated_at=?
            WHERE target_room_id=? AND state='runner_cleared'`).run(removedRows, JSON.stringify(retained.filter(item => item.retained)), Date.now(), roomId)
        return { removedRows, tablesChecked: tables.length }
    })()
}
