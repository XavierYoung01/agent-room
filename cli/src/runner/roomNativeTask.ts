import { preparePiRoomProfile, loadPiRoomProfile, findPiRoomSession } from '@/pi/roomProfile'
import { RoomNativeTaskDispatchSchema, type RoomNativeLaunchEnvelope } from '@hapi/protocol/roomAgentPolicy'
import { verifyNativeResume } from './nativeSavedSessions'
import { realpath } from 'node:fs/promises'
import type { SpawnSessionOptions, SpawnSessionResult } from '@/modules/common/rpcTypes'
import type { RoomNativeTaskLaunchReceipt } from '@hapi/protocol/roomAgentPolicy'
import { RoomLaunchLedger, type RoomLaunchRequest } from './roomLaunchLedger'

/** Private Runner adapter. Machine RPC is wired; no public Hub route is wired. */
export async function dispatchNativeRoomTask(
    ledger: RoomLaunchLedger,
    envelope: RoomLaunchRequest & Pick<RoomNativeLaunchEnvelope, 'piConnection'>,
    workspaceAllowed: (canonicalPath: string) => Promise<boolean>,
    spawnSession: (options: SpawnSessionOptions) => Promise<SpawnSessionResult>,
    verifyResume = verifyNativeResume
): Promise<{ state: 'bound'; receipt: RoomNativeTaskLaunchReceipt } |
    { state: 'unknown_attempt' }> {
    const { piConnection, ...request } = envelope
    // Strip all secret-bearing fields before ledger persistence or child binding.
    const identity = RoomNativeTaskDispatchSchema.parse({namespace:request.namespace,roomId:request.roomId,
        commandId:request.commandId,memberId:request.memberId,launchNonce:request.launchNonce,provider:request.provider,
        workspace:request.workspace,machineId:request.machineId,...(request.resume?{resume:request.resume}:{})})
    if (request.provider === 'pi' && !piConnection) throw new Error('Pi connection is required')
    const record = await ledger.runOnce(request, async () => {
        let spawnInvoked = false
        try {
            const canonical = await realpath(request.workspace)
            if (canonical !== request.workspace || !(await workspaceAllowed(canonical)))
                throw new Error('Native task workspace is no longer within Runner roots')
            if (request.provider === 'pi') {
                await preparePiRoomProfile(request, piConnection!)
                if (request.resume) {
                    const profile = await loadPiRoomProfile(request)
                    if (profile.fingerprint !== request.resume.providerStoreFingerprint) throw new Error('Pi Agent store changed')
                    await findPiRoomSession(request, request.resume.nativeSessionId, canonical)
                }
            } else if (request.resume) await verifyResume(request.provider, canonical, request.resume)
            spawnInvoked = true
            const result = await spawnSession({ directory: canonical, machineId: request.machineId,
                existingSessionId: ledger.resumeHapiSessionId(request),
                agent: request.provider, resumeSessionId: request.resume?.nativeSessionId, sessionType: 'simple', startingMode: 'remote',
                approvedNewDirectoryCreation: false,
                nativeRoomTask: { ...identity, runnerGeneration: request.runnerGeneration },
                onInitialProcessExit: request.resume ? undefined : pid => {
                    const current = ledger.inspect(request)
                    if (current && !current.receipt && ['starting', 'unknown_attempt'].includes(current.state))
                        ledger.recordInitialFailure(request, 'verified_exit', pid)
                },
                validateDirectory: async path => {
                    try { return await realpath(path) === canonical && await workspaceAllowed(canonical) }
                    catch { return false }
                } })
            if (!request.resume && result.type === 'error' && result.nativeInitialExit)
                ledger.recordInitialFailure(request, 'verified_exit', result.nativeInitialExit.pid)
            if (!request.resume && result.type === 'error' && result.nativeNotStarted)
                ledger.recordInitialFailure(request, 'not_started')
            if (result.type !== 'success' || !result.nativeSessionId || !result.providerStoreFingerprint)
                throw new Error('Native provider launch lacks exact persisted session/store receipt')
            return { hapiSessionId: result.sessionId, nativeSessionId: result.nativeSessionId,
                providerStoreFingerprint: result.providerStoreFingerprint,
                machineId: request.machineId, runnerGeneration: request.runnerGeneration }
        } catch (error) {
            if (!spawnInvoked && !request.resume) ledger.recordInitialFailure(request, 'not_started')
            throw error
        }
    })
    if (record.state !== 'bound' || !record.receipt) return { state: 'unknown_attempt' }
    return { state: 'bound', receipt: { roomId: record.roomId, commandId: record.commandId,
        memberId: record.memberId, launchNonce: record.launchNonce, provider: request.provider,
        nativeSessionKey: record.receipt.nativeSessionId,
        providerStoreFingerprint: record.receipt.providerStoreFingerprint,
        hapiSessionId: record.receipt.hapiSessionId, machineId: record.receipt.machineId,
        runnerGeneration: record.receipt.runnerGeneration } }
}
