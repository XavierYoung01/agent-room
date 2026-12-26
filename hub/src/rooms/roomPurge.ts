import { createHash, randomUUID } from 'node:crypto'
import { Database } from 'bun:sqlite'
import type { RoomNativeStopRequest } from '@hapi/protocol/roomAgentPolicy'
import { RoomAuthorizationError, RoomConflictError, RoomNotFoundError, RoomValidationError } from './errors'
import type { RoomNativeLifecycleStore } from './nativeLifecycle'
import { collectRoomNativeCopies, deleteScopedRoomRows } from './deleteScopedRoomRows'
import { removeRoomMediaDirectory } from './removeRoomMediaDirectory'
import { removeRoomOperationJournals } from './removeAgentRoomHistory'

export const ROOM_PURGE_TABLE_SQL = `CREATE TABLE room_purge_jobs (
    target_room_id TEXT PRIMARY KEY, namespace TEXT NOT NULL, owner_user_id INTEGER NOT NULL,
    command_id TEXT NOT NULL UNIQUE, request_hash TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('stopping','blocked','monitor_pending','monitor_cleared','runner_cleared',
        'records_deleted','hub_file_failed','media_failed','backups_pending','logs_pending','complete')),
    stop_commands_json TEXT NOT NULL, attached_member_count INTEGER NOT NULL DEFAULT 0,
    removed_rows INTEGER, last_error TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
)`
export const ROOM_PURGE_INDEX_SQL = 'CREATE INDEX idx_room_purge_owner ON room_purge_jobs(namespace,owner_user_id,state)'

type JobRow = { target_room_id: string; namespace: string; owner_user_id: number; command_id: string;
    request_hash: string; state: string; stop_commands_json: string; attached_member_count: number;
    removed_rows: number | null; last_error: string | null }
type StopCommand = { memberId: string; commandId: string; retained?: true; retentionHash?: string }

export class RoomPurgeStore {
    constructor(private readonly db: Database, private readonly native: RoomNativeLifecycleStore) {}

    /** Machines whose native processes or launch ledgers this deletion must touch. */
    requiredRunnerMachineIds(namespace: string, roomId: string, ownerUserId: number): string[] {
        const room = this.db.prepare('SELECT owner_user_id FROM room_rooms WHERE namespace=? AND id=?')
            .get(namespace, roomId) as { owner_user_id: number } | undefined
        if (!room) throw new RoomNotFoundError('Room not found')
        if (room.owner_user_id !== ownerUserId) throw new RoomAuthorizationError('Room owner required')
        return (this.db.prepare(`SELECT DISTINCT machine_id FROM (
            SELECT machine_id FROM room_native_task_reservations WHERE room_id=? AND machine_id IS NOT NULL
            UNION SELECT machine_id FROM room_members WHERE room_id=? AND origin='owned'
                AND execution_backend='native-hapi' AND machine_id IS NOT NULL
        ) ORDER BY machine_id`).all(roomId, roomId) as Array<{ machine_id: string }>).map(row => row.machine_id)
    }

    request(namespace: string, roomId: string, ownerUserId: number,
        input: { commandId: string; confirmation: string; deleteConfirmation: string }) {
        return this.db.transaction(() => {
            const requestHash = createHash('sha256').update(JSON.stringify({ roomId, ...input })).digest('hex')
            const prior = this.db.prepare('SELECT * FROM room_purge_jobs WHERE command_id=? OR target_room_id=?')
                .get(input.commandId, roomId) as JobRow | undefined
            if (prior) {
                if (prior.target_room_id !== roomId || prior.namespace !== namespace ||
                    prior.owner_user_id !== ownerUserId || prior.command_id !== input.commandId ||
                    prior.request_hash !== requestHash) throw new RoomConflictError('Purge command identity changed')
                return { inserted: false, job: this.get(namespace, roomId, ownerUserId) }
            }
            const room = this.db.prepare('SELECT name,owner_user_id,lifecycle_state FROM room_rooms WHERE namespace=? AND id=?')
                .get(namespace, roomId) as { name: string; owner_user_id: number; lifecycle_state: string } | undefined
            if (!room) throw new RoomNotFoundError('Room not found')
            if (room.owner_user_id !== ownerUserId) throw new RoomAuthorizationError('Room owner required')
            if (room.lifecycle_state !== 'active' && room.lifecycle_state !== 'deleted')
                throw new RoomConflictError('Room is already closing')
            if (input.confirmation !== room.name || input.deleteConfirmation !== 'DELETE ROOM')
                throw new RoomValidationError('Confirm the exact Room name and DELETE ROOM')
            const unsettled = [
                "SELECT 1 FROM room_deliveries WHERE room_id=? AND state IN ('sending','unknown') LIMIT 1",
                "SELECT 1 FROM room_native_task_reservations WHERE room_id=? AND state IN ('reserved','starting','unknown_attempt','cancel_requested','settling','blocked') LIMIT 1",
                "SELECT 1 FROM room_manager_launch_requests WHERE room_id=? AND state IN ('reserved','unknown') LIMIT 1",
                "SELECT 1 FROM room_terminal_control_leases WHERE room_id=? LIMIT 1"
            ]
            if (unsettled.some(sql => this.db.prepare(sql).get(roomId)))
                throw new RoomConflictError('Unsettled Room operation; inspect it before deletion')
            const members = this.db.prepare(`SELECT id,origin,execution_backend,state,control_epoch,session_id,
                automation_held FROM room_members WHERE room_id=? AND state!='removed' ORDER BY kind='manager' DESC,id`)
                .all(roomId) as Array<{ id: string; origin: string; execution_backend: string;
                    state: string; control_epoch: number; session_id: string | null; automation_held: number }>
            const stops: StopCommand[] = []
            for (const member of members.filter(item => item.origin === 'owned')) {
                const verified = member.execution_backend === 'native-hapi' && member.state === 'offline' &&
                    member.automation_held === 1 && Boolean(this.db.prepare(`SELECT 1 FROM room_native_member_operations
                    WHERE room_id=? AND member_id=? AND state='stopped' AND expected_epoch=? LIMIT 1`)
                        .get(roomId, member.id, member.control_epoch - 1))
                if (verified) continue
                if (member.execution_backend !== 'native-hapi')
                    throw new RoomConflictError('Owned Agent lacks an exact native stop path; resolve it before deletion')
                const commandId = randomUUID()
                const op = this.native.reserveMemberStop(namespace, roomId, ownerUserId, member.id,
                    { commandId, expectedControlEpoch: member.control_epoch, action: 'stop',
                        allowArchivedRoomForPurge: true, allowCompletedOfflineReceipt: true })
                stops.push({ memberId: member.id, commandId: op.request.operationId })
            }
            const now = Date.now()
            this.db.prepare("UPDATE room_deliveries SET state='canceled',last_error='Room deletion requested',next_attempt_at=NULL,updated_at=? WHERE room_id=? AND state='pending'")
                .run(now, roomId)
            this.db.prepare('UPDATE room_worker_credentials SET revoked_at=? WHERE room_id=? AND revoked_at IS NULL').run(now, roomId)
            this.db.prepare('UPDATE room_reminder_credentials SET revoked_at=? WHERE room_id=? AND revoked_at IS NULL').run(now, roomId)
            this.db.prepare('UPDATE room_members SET automation_held=1,updated_at=? WHERE room_id=?').run(now, roomId)
            this.db.prepare("UPDATE room_native_manager_leases SET state='held',updated_at=? WHERE room_id=? AND state='active'")
                .run(now, roomId)
            this.db.prepare("UPDATE room_manager_supervisions SET state='cancelled',ended_at=?,ended_by='system:purge',end_reason='Room deletion requested',updated_at=? WHERE room_id=? AND state='active'")
                .run(now, now, roomId)
            this.db.prepare("UPDATE room_native_prompts SET state='expired',decision=NULL,updated_at=? WHERE room_id=? AND state IN ('pending','answered','fallback')")
                .run(now, roomId)
            this.db.prepare('UPDATE room_claude_bindings SET waiter_id=NULL,waiter_expires_at=NULL,waiter_heartbeat_at=NULL,wake_event_id=NULL,wake_ack_at=NULL,updated_at=? WHERE room_id=?')
                .run(now, roomId)
            const changed = this.db.prepare("UPDATE room_rooms SET lifecycle_state='deleting',deleted_at=?,updated_at=?,decision_generation=decision_generation+1 WHERE id=? AND lifecycle_state IN ('active','deleted')")
                .run(now, now, roomId)
            if (changed.changes !== 1) throw new RoomConflictError('Room lifecycle changed during deletion')
            const state = stops.length ? 'stopping' : 'monitor_pending'
            this.db.prepare(`INSERT INTO room_purge_jobs
                (target_room_id,namespace,owner_user_id,command_id,request_hash,state,stop_commands_json,
                 attached_member_count,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)`)
                .run(roomId, namespace, ownerUserId, input.commandId, requestHash, state,
                    JSON.stringify(stops), members.filter(item => item.origin === 'attached').length, now, now)
            return { inserted: true, job: this.get(namespace, roomId, ownerUserId) }
        })()
    }

    get(namespace: string, roomId: string, ownerUserId: number) {
        const row = this.db.prepare('SELECT * FROM room_purge_jobs WHERE target_room_id=? AND namespace=?')
            .get(roomId, namespace) as JobRow | undefined
        if (!row) throw new RoomNotFoundError('Room deletion job not found')
        if (row.owner_user_id !== ownerUserId) throw new RoomAuthorizationError('Room owner required')
        const stops = (JSON.parse(row.stop_commands_json) as StopCommand[]).map(command => {
            const op = this.db.prepare('SELECT state,request_json FROM room_native_member_operations WHERE room_id=? AND command_id=?')
                .get(roomId, command.commandId) as { state: string; request_json: string } | undefined
            const identity = op ? JSON.parse(op.request_json) as RoomNativeStopRequest : undefined
            return { ...command, state: command.retained ? 'retained' : op?.state ?? 'missing',
                hapiSessionId: identity?.hapiSessionId, controlEpoch: identity?.controlEpoch }
        })
        return { roomId, commandId: row.command_id, state: row.state, stops,
            attachedMembersNotStopped: row.attached_member_count, removedRows: row.removed_rows,
            lastError: row.last_error, providerHistoryRetained: true }
    }

    stopRequest(namespace: string, roomId: string, ownerUserId: number, command: StopCommand):
        { state: string; request: RoomNativeStopRequest } {
        const job = this.get(namespace, roomId, ownerUserId)
        if (!job.stops.some(item => item.commandId === command.commandId && item.memberId === command.memberId))
            throw new RoomConflictError('Stop command does not belong to this deletion')
        const row = this.db.prepare('SELECT state,request_json FROM room_native_member_operations WHERE room_id=? AND command_id=? AND member_id=?')
            .get(roomId, command.commandId, command.memberId) as { state: string; request_json: string } | undefined
        if (!row) throw new RoomConflictError('Exact stop request is missing')
        const request = JSON.parse(row.request_json) as RoomNativeStopRequest
        if (request.operationId !== command.commandId || request.launch.roomId !== roomId ||
            request.launch.memberId !== command.memberId) throw new RoomConflictError('Stop identity changed')
        return { state: row.state, request }
    }

    /** Explicit owner decision, bound to the original stop command/session/epoch.
     * This revokes Room access but does not claim the provider process exited. */
    retainSession(namespace: string, roomId: string, ownerUserId: number,
        input: { memberId: string; stopCommandId: string; hapiSessionId: string;
            expectedControlEpoch: number; confirmation: string }) {
        return this.db.transaction(() => {
            const job = this.get(namespace, roomId, ownerUserId)
            const command = job.stops.find(item => item.memberId === input.memberId && item.commandId === input.stopCommandId)
            if (!command) throw new RoomConflictError('Stop does not belong to this deletion')
            const retentionHash = createHash('sha256').update(JSON.stringify({ memberId: input.memberId,
                stopCommandId: input.stopCommandId, hapiSessionId: input.hapiSessionId,
                expectedControlEpoch: input.expectedControlEpoch, confirmation: input.confirmation })).digest('hex')
            if (command.retained) {
                if (command.retentionHash !== retentionHash) throw new RoomConflictError('Retained session decision changed')
                return job
            }
            const room = this.db.prepare('SELECT name,lifecycle_state FROM room_rooms WHERE id=? AND namespace=?')
                .get(roomId, namespace) as { name: string; lifecycle_state: string } | undefined
            if (!room || room.name !== input.confirmation || room.lifecycle_state !== 'deleting')
                throw new RoomConflictError('Confirm the exact deleting Room name')
            const op = this.stopRequest(namespace, roomId, ownerUserId, command)
            if (op.request.hapiSessionId !== input.hapiSessionId || op.request.controlEpoch !== input.expectedControlEpoch)
                throw new RoomConflictError('Retained session identity or epoch changed')
            if (job.state !== 'blocked' || op.state !== 'unknown')
                throw new RoomConflictError('Only an uncertain stopped target can be explicitly retained')
            const now = Date.now()
            const changed = this.db.prepare(`UPDATE room_members SET origin='attached',automation_held=1,updated_at=?
                WHERE room_id=? AND id=? AND session_id=? AND control_epoch=? AND automation_held=1`)
                .run(now, roomId, input.memberId, input.hapiSessionId, input.expectedControlEpoch)
            if (changed.changes !== 1) throw new RoomConflictError('Retained member control identity changed')
            this.db.prepare('UPDATE room_worker_credentials SET revoked_at=? WHERE member_id=? AND revoked_at IS NULL').run(now, input.memberId)
            this.db.prepare("UPDATE room_native_manager_leases SET state='revoked',updated_at=? WHERE member_id=?").run(now, input.memberId)
            const commands = job.stops.map(item => ({ memberId: item.memberId, commandId: item.commandId,
                ...(item.retained ? { retained: true, retentionHash: item.retentionHash } : item.commandId === input.stopCommandId ? { retained: true, retentionHash } : {}) }))
            this.db.prepare('UPDATE room_purge_jobs SET stop_commands_json=?,last_error=NULL,updated_at=? WHERE target_room_id=?')
                .run(JSON.stringify(commands), now, roomId)
            this.advanceStops(roomId)
            return this.get(namespace, roomId, ownerUserId)
        })()
    }

    beginStop(roomId: string, commandId: string) { return this.native.beginMemberStop(roomId, commandId) }
    finishStop(roomId: string, commandId: string, state: 'stopped' | 'unknown') {
        this.native.finishMemberStop(roomId, commandId, state)
    }

    advanceStops(roomId: string) {
        return this.db.transaction(() => {
            const row = this.db.prepare('SELECT state,stop_commands_json FROM room_purge_jobs WHERE target_room_id=?')
                .get(roomId) as { state: string; stop_commands_json: string } | undefined
            if (!row || !['stopping','blocked','monitor_pending'].includes(row.state))
                throw new RoomConflictError('Deletion stop phase is not active')
            const commands = JSON.parse(row.stop_commands_json) as StopCommand[]
            const states = commands.map(item => item.retained ? 'retained' : (this.db.prepare('SELECT state FROM room_native_member_operations WHERE room_id=? AND command_id=?')
                .get(roomId, item.commandId) as { state: string } | undefined)?.state ?? 'missing')
            const state = states.every(item => item === 'stopped' || item === 'retained') ? 'monitor_pending' :
                states.some(item => ['unknown','missing','stopping'].includes(item)) ? 'blocked' : 'stopping'
            this.db.prepare('UPDATE room_purge_jobs SET state=?,updated_at=? WHERE target_room_id=?')
                .run(state, Date.now(), roomId)
            return state
        })()
    }

    monitorCleared(roomId: string) {
        const changed = this.db.prepare("UPDATE room_purge_jobs SET state='monitor_cleared',last_error=NULL,updated_at=? WHERE target_room_id=? AND state='monitor_pending'")
            .run(Date.now(), roomId)
        if (changed.changes !== 1) throw new RoomConflictError('Monitor cleanup is outside deletion phase')
    }
    runnerTargets(roomId: string) {
        collectRoomNativeCopies(this.db, roomId)
        const rows = this.db.prepare(`SELECT command_id,machine_id FROM room_native_task_reservations
            WHERE room_id=? AND state IN ('active','completed') AND machine_id IS NOT NULL ORDER BY machine_id,command_id`)
            .all(roomId) as Array<{ command_id: string; machine_id: string }>
        const groups = new Map<string, string[]>()
        for (const row of rows) groups.set(row.machine_id, [...(groups.get(row.machine_id) ?? []), row.command_id])
        const retained = (JSON.parse((this.db.prepare('SELECT stop_commands_json FROM room_purge_jobs WHERE target_room_id=?')
            .get(roomId) as JobRow).stop_commands_json) as StopCommand[]).filter(item => item.retained)
            .map(item => this.db.prepare('SELECT request_json FROM room_native_member_operations WHERE room_id=? AND command_id=?')
                .get(roomId, item.commandId) as { request_json: string })
            .map(row => (JSON.parse(row.request_json) as RoomNativeStopRequest).launch.commandId)
        return [...groups].map(([machineId, launchCommandIds]) => ({ machineId, launchCommandIds,
            ...(retained.length ? { retainedLaunchCommandIds: retained.filter(id => launchCommandIds.includes(id)) } : {}) }))
    }
    runnerCleared(roomId: string) {
        const changed = this.db.prepare("UPDATE room_purge_jobs SET state='runner_cleared',last_error=NULL,updated_at=? WHERE target_room_id=? AND state='monitor_cleared'")
            .run(Date.now(), roomId)
        if (changed.changes !== 1) throw new RoomConflictError('Runner cleanup is outside deletion phase')
    }
    error(roomId: string, message: string) {
        this.db.prepare('UPDATE room_purge_jobs SET last_error=?,updated_at=? WHERE target_room_id=?')
            .run(message.slice(0, 500), Date.now(), roomId)
    }
    async clearOperationJournals(roomId: string) {
        const job = this.db.prepare('SELECT state FROM room_purge_jobs WHERE target_room_id=?').get(roomId) as { state: string } | undefined
        if (job?.state !== 'runner_cleared') throw new RoomConflictError('Room journal cleanup is outside deletion phase')
        const sessions = collectRoomNativeCopies(this.db, roomId).map(copy => copy.hapiSessionId)
        const credentials = this.db.prepare('SELECT token_hash FROM room_worker_credentials WHERE room_id=?')
            .all(roomId) as Array<{ token_hash: string }>
        return removeRoomOperationJournals({ sessions: [...new Set(sessions)],
            credentialHashes: credentials.map(row => row.token_hash) })
    }
    deleteRecords(roomId: string) { return deleteScopedRoomRows(this.db, roomId) }
    finishFiles(roomId: string, mediaRoot?: string) {
        const row = this.db.prepare('SELECT state FROM room_purge_jobs WHERE target_room_id=?').get(roomId) as { state: string } | undefined
        if (!row || !['records_deleted','hub_file_failed','media_failed'].includes(row.state))
            throw new RoomConflictError('Room records have not been deleted')
        try {
            this.db.exec('VACUUM')
            const checkpoint = this.db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() as Record<string, number>
            if (Object.values(checkpoint)[0] !== 0) throw new Error('Hub WAL checkpoint is busy')
            const integrity = this.db.prepare('PRAGMA integrity_check').get() as Record<string, string>
            if (Object.values(integrity)[0] !== 'ok') throw new Error('Hub database integrity failed')
        } catch (error) {
            this.db.prepare("UPDATE room_purge_jobs SET state='hub_file_failed',last_error=?,updated_at=? WHERE target_room_id=?")
                .run(error instanceof Error ? error.message : String(error), Date.now(), roomId)
            return 'hub_file_failed'
        }
        try { removeRoomMediaDirectory(roomId, mediaRoot) }
        catch (error) {
            this.db.prepare("UPDATE room_purge_jobs SET state='media_failed',last_error=?,updated_at=? WHERE target_room_id=?")
                .run(error instanceof Error ? error.message : String(error), Date.now(), roomId)
            return 'media_failed'
        }
        this.db.prepare("UPDATE room_purge_jobs SET state='backups_pending',last_error=NULL,updated_at=? WHERE target_room_id=?")
            .run(Date.now(), roomId)
        return 'backups_pending'
    }
    complete(roomId: string) {
        this.db.transaction(() => {
            const row = this.db.prepare('SELECT state FROM room_purge_jobs WHERE target_room_id=?')
                .get(roomId) as { state: string } | undefined
            if (row?.state !== 'logs_pending') throw new RoomConflictError('Room deletion cleanup is incomplete')
            if (this.db.prepare("DELETE FROM room_rooms WHERE id=? AND lifecycle_state='deleting'").run(roomId).changes !== 1)
                throw new RoomConflictError('Fenced Room header changed before final deletion')
            this.db.prepare("UPDATE room_purge_jobs SET state='complete',last_error=NULL,stop_commands_json=?,updated_at=? WHERE target_room_id=?")
                .run(JSON.stringify((JSON.parse((this.db.prepare('SELECT stop_commands_json FROM room_purge_jobs WHERE target_room_id=?').get(roomId) as JobRow).stop_commands_json) as StopCommand[]).filter(item => item.retained)), Date.now(), roomId)
        })()
    }
    backupsCleared(roomId: string) {
        const changed = this.db.prepare("UPDATE room_purge_jobs SET state='logs_pending',last_error=NULL,updated_at=? WHERE target_room_id=? AND state='backups_pending'")
            .run(Date.now(), roomId)
        if (changed.changes !== 1) throw new RoomConflictError('Backup cleanup is outside deletion phase')
    }
}
