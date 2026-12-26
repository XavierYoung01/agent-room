import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { SyncEngine } from '../sync/syncEngine'
import type { RoomPurgeStore } from './roomPurge'
import { removeAgentRoomBackups } from './removeAgentRoomBackups'
import { clearAgentRoomLogs } from './clearAgentRoomLogs'
import { removeAgentRoomHistory } from './removeAgentRoomHistory'

async function clearMonitor(roomId: string, commandId: string): Promise<void> {
    const tokenFile = process.env.AGENT_ROOM_MONITOR_TOKEN_FILE ??
        join(process.env.HOME ?? '', 'Library/Application Support/AgentRoom/state/credentials/monitor-room-token')
    const token = readFileSync(tokenFile, 'utf8').trim()
    if (!token) throw new Error('Monitor bridge credential is unavailable')
    const url = new URL('/api/agent-room/reminders/purge',
        process.env.AGENT_ROOM_MONITOR_URL ?? 'http://127.0.0.1:8091')
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))
        throw new Error('Monitor purge target is not loopback')
    const response = await fetch(url, { method: 'POST', headers: {
        'content-type': 'application/json', 'x-agent-room-monitor-token': token
    }, body: JSON.stringify({ room_id: roomId, command_id: commandId }), signal: AbortSignal.timeout(6_000) })
    const receipt = await response.json().catch(() => ({})) as Record<string, unknown>
    if (response.status !== 200 || receipt.ok !== true || receipt.room_id !== roomId ||
        receipt.command_id !== commandId || receipt.current_file_compacted !== true)
        throw new Error(`Monitor Room fence/compaction was not confirmed (${response.status})`)
}

/** External steps only advance an already durable, owner-authorized deletion job. */
export async function advanceRoomPurge(purge: RoomPurgeStore, namespace: string, roomId: string,
    ownerUserId: number, engine: SyncEngine | null, deferSharedHistory = false) {
    let job = purge.get(namespace, roomId, ownerUserId)
    if (job.state === 'stopping' || job.state === 'blocked') {
        for (const command of job.stops) {
            if (command.retained) continue
            const op = purge.stopRequest(namespace, roomId, ownerUserId, command)
            const inspectOnly = op.state === 'unknown' || op.state === 'stopping'
            if (!engine || (!inspectOnly && (op.state !== 'waiting' || !purge.beginStop(roomId, command.commandId)))) continue
            try {
                const result = await engine.stopNativeRoomSession({ ...op.request, ...(inspectOnly ? { inspectOnly: true as const } : {}) })
                if (result.operationId !== command.commandId || result.hapiSessionId !== op.request.hapiSessionId)
                    throw new Error('Native stop receipt identity changed')
                purge.finishStop(roomId, command.commandId, result.state)
            } catch (error) {
                purge.finishStop(roomId, command.commandId, 'unknown')
                purge.error(roomId, error instanceof Error ? error.message : String(error))
            }
        }
        purge.advanceStops(roomId)
        job = purge.get(namespace, roomId, ownerUserId)
    }
    if (job.state === 'blocked' || job.state === 'stopping' || job.state === 'complete') return job
    if (job.state === 'monitor_pending') {
        try { await clearMonitor(roomId, job.commandId); purge.monitorCleared(roomId) }
        catch (error) { purge.error(roomId, error instanceof Error ? error.message : String(error)); return purge.get(namespace, roomId, ownerUserId) }
        job = purge.get(namespace, roomId, ownerUserId)
    }
    if (job.state === 'monitor_cleared') {
        try {
            const targets = purge.runnerTargets(roomId)
            if (targets.length && !engine) throw new Error('Native Runner is unavailable; ledger retained')
            for (const target of targets) {
                const result = await engine!.purgeNativeRoomLedger({ namespace, roomId,
                    commandId: job.commandId, ...target })
                if (result.roomId !== roomId || result.commandId !== job.commandId || result.state !== 'complete' ||
                    result.records !== target.launchCommandIds.length)
                    throw new Error('Runner ledger cleanup is unconfirmed')
            }
            purge.runnerCleared(roomId)
        } catch (error) { purge.error(roomId, error instanceof Error ? error.message : String(error)); return purge.get(namespace, roomId, ownerUserId) }
        job = purge.get(namespace, roomId, ownerUserId)
    }
    if (job.state === 'runner_cleared') {
        try { await purge.clearOperationJournals(roomId); purge.deleteRecords(roomId) }
        catch (error) { purge.error(roomId, error instanceof Error ? error.message : String(error)); return purge.get(namespace, roomId, ownerUserId) }
        job = purge.get(namespace, roomId, ownerUserId)
    }
    if (['records_deleted', 'hub_file_failed', 'media_failed'].includes(job.state)) {
        purge.finishFiles(roomId)
        job = purge.get(namespace, roomId, ownerUserId)
    }
    if (deferSharedHistory && (job.state === 'backups_pending' || job.state === 'logs_pending')) return job
    if (job.state === 'backups_pending') {
        try { await removeAgentRoomHistory(); removeAgentRoomBackups(); purge.backupsCleared(roomId) }
        catch (error) { purge.error(roomId, error instanceof Error ? error.message : String(error)) }
        job = purge.get(namespace, roomId, ownerUserId)
    }
    if (job.state === 'logs_pending') {
        try { clearAgentRoomLogs(roomId); purge.complete(roomId) }
        catch (error) { purge.error(roomId, error instanceof Error ? error.message : String(error)) }
    }
    return purge.get(namespace, roomId, ownerUserId)
}
