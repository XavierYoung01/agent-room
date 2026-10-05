import { verifyNativeResume } from './nativeSavedSessions'
import { realpath } from 'node:fs/promises'
import type { SpawnSessionOptions, SpawnSessionResult } from '@/modules/common/rpcTypes'
import type { RoomNativeTaskLaunchReceipt } from '@hapi/protocol/roomAgentPolicy'
import { RoomLaunchLedger, type RoomLaunchRequest } from './roomLaunchLedger'

/** Private Runner adapter. Machine RPC is wired; no public Hub route is wired. */
export async function dispatchNativeRoomTask(
    ledger: RoomLaunchLedger,
    request: RoomLaunchRequest,
    workspaceAllowed: (canonicalPath: string) => Promise<boolean>,
    spawnSession: (options: SpawnSessionOptions) => Promise<SpawnSessionResult>,
    verifyResume = verifyNativeResume
): Promise<{ state: 'bound'; receipt: RoomNativeTaskLaunchReceipt } |
    { state: 'unknown_attempt' }> {
    const record = await ledger.runOnce(request, async () => {
        const canonical = await realpath(request.workspace)
        if (canonical !== request.workspace || !(await workspaceAllowed(canonical)))
            throw new Error('Native task workspace is no longer within Runner roots')
        if (request.resume) await verifyResume(request.provider, canonical, request.resume)
        const result = await spawnSession({ directory: canonical, machineId: request.machineId,
            existingSessionId: ledger.resumeHapiSessionId(request),
            agent: request.provider, resumeSessionId: request.resume?.nativeSessionId, sessionType: 'simple', startingMode: 'remote',
            approvedNewDirectoryCreation: false,
            nativeRoomTask: { namespace: request.namespace, roomId: request.roomId,
                commandId: request.commandId, memberId: request.memberId,
                launchNonce: request.launchNonce, provider: request.provider,
                workspace: request.workspace, machineId: request.machineId,
                runnerGeneration: request.runnerGeneration, ...(request.resume ? { resume: request.resume } : {}) },
            validateDirectory: async path => {
                try { return await realpath(path) === canonical && await workspaceAllowed(canonical) }
                catch { return false }
            } })
        if (result.type !== 'success' || !result.nativeSessionId || !result.providerStoreFingerprint)
            throw new Error('Native provider launch lacks exact persisted session/store receipt')
        return { hapiSessionId: result.sessionId, nativeSessionId: result.nativeSessionId,
            providerStoreFingerprint: result.providerStoreFingerprint,
            machineId: request.machineId, runnerGeneration: request.runnerGeneration }
    })
    if (record.state !== 'bound' || !record.receipt) return { state: 'unknown_attempt' }
    return { state: 'bound', receipt: { roomId: record.roomId, commandId: record.commandId,
        memberId: record.memberId, launchNonce: record.launchNonce, provider: request.provider,
        nativeSessionKey: record.receipt.nativeSessionId,
        providerStoreFingerprint: record.receipt.providerStoreFingerprint,
        hapiSessionId: record.receipt.hapiSessionId, machineId: record.receipt.machineId,
        runnerGeneration: record.receipt.runnerGeneration } }
}
