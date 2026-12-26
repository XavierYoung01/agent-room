import { preparePiRoomProfile, loadPiRoomProfile, findPiRoomSession } from '@/pi/roomProfile'
import { RoomNativeTaskDispatchSchema, type RoomNativeLaunchEnvelope } from '@hapi/protocol/roomAgentPolicy'
import { verifyNativeResume } from './nativeSavedSessions'
import { realpath } from 'node:fs/promises'
import { logger } from '@/ui/logger'
import type { SpawnSessionOptions, SpawnSessionResult } from '@/modules/common/rpcTypes'
import type { RoomNativeTaskLaunchReceipt } from '@hapi/protocol/roomAgentPolicy'
import { RoomLaunchLedger, type RoomLaunchRequest } from './roomLaunchLedger'
import { classifyLaunchFailure } from '@hapi/protocol/roomLaunchReason'
import { preserveClaudeSession, restoreClaudeSession } from './claudeSessionVault'

/** A wrapper that just exited may need a moment before its provider process is gone (see providerOrphans.ts). */
const IN_USE_RETRIES = 5
const IN_USE_RETRY_MS = 2000
export type NativeTaskHooks = {
    restoreClaude: (nativeSessionId: string) => Promise<unknown>
    preserveClaude: (nativeSessionId: string) => Promise<unknown>
    sleep: (ms: number) => Promise<void>
    now: () => number
}
const defaultHooks: NativeTaskHooks = {
    restoreClaude: id => restoreClaudeSession(id), preserveClaude: id => preserveClaudeSession(id),
    sleep: ms => new Promise(resolve => setTimeout(resolve, ms)), now: () => Date.now(),
}

/** Private Runner adapter. Machine RPC is wired; no public Hub route is wired. */
export async function dispatchNativeRoomTask(
    ledger: RoomLaunchLedger,
    envelope: RoomLaunchRequest & Pick<RoomNativeLaunchEnvelope, 'piConnection'>,
    workspaceAllowed: (canonicalPath: string) => Promise<boolean>,
    spawnSession: (options: SpawnSessionOptions) => Promise<SpawnSessionResult>,
    verifyResume = verifyNativeResume,
    hooks: Partial<NativeTaskHooks> = {}
): Promise<{ state: 'bound'; receipt: RoomNativeTaskLaunchReceipt } |
    { state: 'unknown_attempt' }> {
    const { piConnection, ...request } = envelope
    const h = { ...defaultHooks, ...hooks }
    // Strip all secret-bearing fields before ledger persistence or child binding.
    const identity = RoomNativeTaskDispatchSchema.parse({namespace:request.namespace,roomId:request.roomId,
        commandId:request.commandId,memberId:request.memberId,launchNonce:request.launchNonce,provider:request.provider,
        workspace:request.workspace,machineId:request.machineId,...(request.resume?{resume:request.resume}:{})})
    if (request.provider === 'pi' && !piConnection) throw new Error('Pi connection is required')
    const record = await ledger.runOnce(request, async () => {
        let spawnInvoked = false
        let spawnError: string | undefined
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
            } else if (request.resume) {
                // A transcript removed by Claude's retention timer is linked back before the provider looks for it.
                if (request.provider === 'claude') await h.restoreClaude(request.resume.nativeSessionId)
                for (let attempt = 0; ; attempt++) {
                    try { await verifyResume(request.provider, canonical, request.resume); break }
                    catch (error) {
                        if (attempt >= IN_USE_RETRIES || !(error instanceof Error) || !/still in use/.test(error.message)) throw error
                        await h.sleep(IN_USE_RETRY_MS)
                    }
                }
            }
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
            if (result.type === 'error') spawnError = result.errorMessage
            if (result.type !== 'success' || !result.nativeSessionId || !result.providerStoreFingerprint)
                throw new Error('Native provider launch lacks exact persisted session/store receipt')
            if (request.provider === 'claude') void h.preserveClaude(result.nativeSessionId)
            return { hapiSessionId: result.sessionId, nativeSessionId: result.nativeSessionId,
                providerStoreFingerprint: result.providerStoreFingerprint,
                machineId: request.machineId, runnerGeneration: request.runnerGeneration }
        } catch (error) {
            logger.debug('[RUNNER NATIVE ROOM] Launch failed', {
                commandId: request.commandId, provider: request.provider,
                phase: spawnInvoked ? 'spawn' : 'preflight',
                message: error instanceof Error ? error.message : String(error)
            })
            ledger.recordReason(request, classifyLaunchFailure(spawnError ?? (error instanceof Error ? error.message : String(error)),
                spawnInvoked ? 'spawn' : 'preflight', h.now()))
            if (!spawnInvoked && !request.resume) ledger.recordInitialFailure(request, 'not_started')
            if (!spawnInvoked && request.resume) ledger.recordResumePreflightFailure(request)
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
