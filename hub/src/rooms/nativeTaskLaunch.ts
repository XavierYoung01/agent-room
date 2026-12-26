import { describeLaunchReason, type RoomLaunchReason } from '@hapi/protocol/roomLaunchReason'
import type { RoomNativeTaskDispatch, RoomNativeTaskLaunchReceipt } from '@hapi/protocol/roomAgentPolicy'
import type { RoomNativeLifecycleStore, RoomNativeTaskReservation } from './nativeLifecycle'
import type { RpcGateway } from '../sync/rpcGateway'
import type { RoomStore } from './store'
import type { SyncEngine } from '../sync/syncEngine'
import { RoomConflictError } from './errors'
import { NativeRoomCredentialMissingError } from '../sync/rpcGateway'
import { codexCatalogFrom, latestCodexSol, ROOM_CLAUDE_CREATION_DEFAULTS, ROOM_CODEX_CREATION_DEFAULTS, type RequestedAgentConfig } from './roomModelCatalog'

type NativeTaskTransport = Pick<RpcGateway, 'launchNativeRoomTask' | 'inspectNativeRoomTask'> & Partial<Pick<RpcGateway, 'nativeRoomDiagnostics'>>
type NativeEnrollmentTransport = Pick<RpcGateway, 'enrollNativeRoomTask'> & Pick<SyncEngine, 'applySessionConfig'> & Partial<Pick<SyncEngine, 'getSession' | 'renameNativeSession' | 'inspectNativeRoomEnrollment' | 'listCodexModelsForMachine'>>

// Concurrent owner/setup requests share one enrollment, never a second secret.
const enrollments = new WeakMap<RoomStore, Map<string, Promise<ReturnType<RoomStore['activateNativeTaskEnrollment']>>>>()

export async function enrollReservedNativeTaskThroughRpc(store: RoomStore,
    namespace: string, roomId: string, commandId: string,
    transport: NativeEnrollmentTransport, options: { recoverMissingCredential?: boolean; requestedConfig?: RequestedAgentConfig } = {}) {
    const key = JSON.stringify([namespace, roomId, commandId])
    let pending = enrollments.get(store)
    if (!pending) { pending = new Map(); enrollments.set(store, pending) }
    const existing = pending.get(key)
    if (existing) return existing
    // Defer work until the promise is registered, including synchronous guards.
    const operation = Promise.resolve().then(async () => {
        const reservation = store.native.assertActiveTaskAdmission(namespace, roomId, commandId)
        const inspection = store.nativeTaskEnrollmentInspection(namespace, roomId, commandId)
        if (inspection) {
            if (!transport.inspectNativeRoomEnrollment)
                throw new RoomConflictError('Native enrollment credential was already issued; inspect or rotate explicitly')
            // This read-only RPC works after Hub restart and a lost enrollment
            // acknowledgement. An unavailable/mismatched vault never triggers replay.
            let ack
            try { ack = await transport.inspectNativeRoomEnrollment(inspection) }
            catch (error) {
                // Only an explicit owner reconnect and a negative response from
                // the exact live handler may replace this undispatched secret.
                // Unknown transport outcomes must never cause rotation/replay.
                if (!(error instanceof NativeRoomCredentialMissingError) || !options.recoverMissingCredential) throw error
                const issued = store.rotateNativeTaskEnrollment(namespace, roomId, commandId, inspection.credentialId)
                return sendNativeEnrollment(store, namespace, roomId, commandId, reservation, issued, transport, false)
            }
            if (ack.hapiSessionId !== inspection.hapiSessionId || ack.credentialId !== inspection.credentialId ||
                ack.runnerGeneration !== inspection.binding.runnerGeneration)
                throw new RoomConflictError('Native enrollment inspection changed identity')
            return store.activateInspectedNativeTaskEnrollment(namespace, roomId, commandId,
                ack.credentialId, ack.hapiSessionId, ack.runnerGeneration)
        }
        const issued = store.prepareNativeTaskEnrollment(namespace, roomId, commandId)
        return sendNativeEnrollment(store, namespace, roomId, commandId, reservation, issued, transport, true, options.requestedConfig)
    })
    pending.set(key, operation)
    try { return await operation }
    finally { if (pending.get(key) === operation) pending.delete(key) }
}

/** Caller supplies the currently issued credential ID after inspecting an
 * unknown result. Rotation revokes it; no launch or delivery is repeated. */
export async function rotateReservedNativeTaskEnrollmentThroughRpc(store: RoomStore,
    namespace: string, roomId: string, commandId: string, expectedCredentialId: string,
    transport: NativeEnrollmentTransport) {
    const reservation = store.native.assertActiveTaskAdmission(namespace, roomId, commandId)
    const issued = store.rotateNativeTaskEnrollment(namespace, roomId, commandId, expectedCredentialId)
    return await sendNativeEnrollment(store, namespace, roomId, commandId, reservation, issued, transport)
}

async function sendNativeEnrollment(store: RoomStore, namespace: string, roomId: string,
    commandId: string, reservation: RoomNativeTaskReservation,
    issued: { credentialId: string; token: string; memberId: string; hapiSessionId: string },
    transport: NativeEnrollmentTransport, configureDefaults = true, requested?: RequestedAgentConfig) {
    // Manager creation, delegation and owner creation reach this coordinator.
    // The first Room enrollment sets the provider default even when the owner
    // adopts a saved conversation. Later resumes have a positive control epoch
    // and keep the mode selected during Room use. A Manager's validated model/effort
    // choice (T-189) rides in the same native call; it is never stored, so an
    // interrupted creation that the owner later recovers falls back to the defaults.
    if (reservation.provider !== 'pi' && reservation.targetControlEpoch === 0 && configureDefaults) {
        const codexCatalog = !reservation.resume && reservation.provider === 'codex' && requested?.model === undefined && reservation.machineId
            ? await transport.listCodexModelsForMachine?.(reservation.machineId).catch(() => undefined)
            : undefined
        const currentSol = latestCodexSol(codexCatalogFrom(codexCatalog, Date.now()))
        store.native.assertActiveTaskAdmission(namespace, roomId, commandId)
        await transport.applySessionConfig(issued.hapiSessionId, {
            permissionMode: reservation.provider === 'claude'
                ? 'bypassPermissions'
                : reservation.provider === 'agy'
                    ? 'always-proceed'
                    : 'yolo',
            ...(!reservation.resume && reservation.provider === 'codex' ? {
                model: requested?.model ?? currentSol?.id ?? ROOM_CODEX_CREATION_DEFAULTS.model,
                modelReasoningEffort: requested?.effort !== undefined ? requested.effort
                    : currentSol && !currentSol.supportedEfforts.includes('medium') ? null : ROOM_CODEX_CREATION_DEFAULTS.modelReasoningEffort,
                serviceTier: ROOM_CODEX_CREATION_DEFAULTS.serviceTier
            } : {}),
            ...(!reservation.resume && reservation.provider === 'claude' ? {
                model: requested?.model === undefined ? ROOM_CLAUDE_CREATION_DEFAULTS.model : requested.model,
                effort: requested?.effort === undefined ? ROOM_CLAUDE_CREATION_DEFAULTS.effort : requested.effort,
            } : {})
        })
        store.native.assertActiveTaskAdmission(namespace, roomId, commandId)
    }
    const ack = await transport.enrollNativeRoomTask({
        binding: { namespace, roomId, commandId, memberId: reservation.memberId,
            launchNonce: reservation.launchNonce, provider: reservation.provider,
            workspace: reservation.workspace, machineId: reservation.machineId!,
            runnerGeneration: reservation.runnerGeneration!, ...(reservation.resume ? { resume: reservation.resume } : {}) },
        hapiSessionId: issued.hapiSessionId, nativeSessionKey: reservation.nativeSessionKey!,
        providerStoreFingerprint: reservation.providerStoreFingerprint!,
        credentialId: issued.credentialId, token: issued.token
    })
    if (ack.hapiSessionId !== issued.hapiSessionId || ack.credentialId !== issued.credentialId ||
        ack.runnerGeneration !== reservation.runnerGeneration)
        throw new Error('Native enrollment acknowledgement changed identity')
    const member = store.activateNativeTaskEnrollment(namespace, roomId, commandId,
        issued.credentialId, issued.token, ack.hapiSessionId, ack.runnerGeneration)
    // Fresh Claude may not have a transcript until its first turn. Cosmetic
    // naming must not strand a valid, idle process before Room enrollment.
    try {
        if (!reservation.resume && transport.getSession?.(issued.hapiSessionId)?.metadata?.nativeSessionRenameVersion === 1) {
            if (!transport.renameNativeSession) throw new Error('Native session rename transport unavailable');
            const snapshot = store.getSnapshot(namespace, roomId);
            const member = snapshot.members.find(value => value.id === reservation.memberId);
            if (!member) throw new Error('Native Agent binding changed before naming');
            const title = `${snapshot.room.name} - ${member.displayName}`.replace(/\s+/g, ' ').slice(0, 512);
            await transport.renameNativeSession(issued.hapiSessionId, reservation.nativeSessionKey!, title);
            store.native.assertActiveTaskAdmission(namespace, roomId, commandId);
        }
    } catch (error) {
        console.warn('[native-room-name]', roomId, reservation.memberId,
            error instanceof Error ? error.message : 'Session naming unavailable')
    }
    return member
}

function exactCommand(namespace: string, reservation: RoomNativeTaskReservation): RoomNativeTaskDispatch {
    if (!reservation.dispatchMachineId) throw new Error('Native task has no pinned Runner machine')
    return { namespace, roomId: reservation.roomId, commandId: reservation.commandId,
        memberId: reservation.memberId, launchNonce: reservation.launchNonce,
        provider: reservation.provider, workspace: reservation.workspace,
        machineId: reservation.dispatchMachineId, ...(reservation.resume ? { resume: reservation.resume } : {}) }
}

/**
 * The dispatch function must target the authenticated Runner selected by the
 * reservation's trusted machine binding. It must never create a substitute
 * session after a timeout. No public route calls this private coordinator yet.
 */
export async function launchReservedNativeTask(
    store: RoomNativeLifecycleStore,
    namespace: string,
    roomId: string,
    commandId: string,
    machineId: string,
    dispatch: (reservation: RoomNativeTaskReservation) => Promise<RoomNativeTaskLaunchReceipt>
): Promise<RoomNativeTaskReservation> {
    store.selectLaunchMachine(namespace, roomId, commandId, machineId)
    // Commit the fence before the external process receives a launch request.
    // A second call cannot pass this transition, even after Hub restart.
    const reservation = store.markLaunchStarted(roomId, commandId)
    try {
        const receipt = await dispatch(reservation)
        return store.bindTaskSession(namespace, receipt)
    } catch (error) {
        const current = store.getReservation(namespace, roomId, commandId)
        if (current?.state === 'starting') store.markLaunchUnknown(roomId, commandId)
        throw error
    }
}

/** A private Hub-to-Runner path. A lost response becomes unknown and is never
 * retried as a new process. No public Room route invokes this yet. */
export async function launchReservedNativeTaskThroughRpc(store: RoomNativeLifecycleStore,
    namespace: string, roomId: string, commandId: string, machineId: string,
    transport: NativeTaskTransport): Promise<RoomNativeTaskReservation> {
    let dispatched = false
    try {
        return await launchReservedNativeTask(store, namespace, roomId, commandId, machineId,
            async reservation => {
                dispatched = true
                const command = exactCommand(namespace, reservation)
                const piConnection = reservation.provider === 'pi' ? store.getPiConnection(namespace, roomId, reservation.memberId) : null
                if (reservation.provider === 'pi' && !piConnection) throw new Error('Pi connection configuration is missing')
                const result = await transport.launchNativeRoomTask({ ...command, ...(piConnection ? { piConnection } : {}) })
                if (result.state !== 'bound') throw new Error('Runner launch outcome is unknown; inspect only')
                return result.receipt
            })
    } catch (error) {
        // A failure the Runner can already prove must not be left as "unknown" for a person to check by hand
        // (D-084 I2). This is the same read-only inspection; it never launches and an unanswered one changes nothing.
        const current = store.getReservation(namespace, roomId, commandId)
        if (!dispatched || current?.state !== 'unknown_attempt') throw error
        let settled: RoomNativeTaskReservation
        try { settled = await inspectReservedNativeTaskThroughRpc(store, namespace, roomId, commandId, transport) }
        catch { throw error }
        if (settled.state === 'failed') {
            const why = store.startFailureReasons(roomId).get(commandId)
            throw new RoomConflictError(why ? `The Agent did not start. ${describeLaunchReason(why).text}` : settled.resume
                ? 'The Agent did not start. The Runner confirmed that no process is running for this session; the reason is recorded in the Runner log.'
                : 'The Agent did not start. The Runner confirmed that nothing is running; retry or delete this setup.',
                { commandId, state: 'failed', launchFailed: true, ...(why ? { reason: { code: why.code, kind: describeLaunchReason(why).kind, phase: why.phase, message: why.message } } : {}) })
        }
        if (settled.state === 'unknown_attempt' || settled.state === 'starting') throw error
        return settled
    }
}

/**
 * Settles the open starts of one member with the Runner, read-only, and returns those it could not settle.
 * Removal and archival call this first: an Agent must not leave while one of its starts could be running (D-084 I4).
 */
export async function settleMemberAttempts(store: RoomNativeLifecycleStore, namespace: string, roomId: string, memberId: string,
    transport: (Pick<RpcGateway, 'inspectNativeRoomTask'> & Partial<Pick<RpcGateway, 'nativeRoomDiagnostics'>>) | null | undefined): Promise<RoomNativeTaskReservation[]> {
    const open: RoomNativeTaskReservation[] = []
    for (const attempt of store.unsettledAttempts(roomId, memberId)) {
        let result = attempt
        if (transport) try { result = await inspectReservedNativeTaskThroughRpc(store, namespace, roomId, attempt.commandId, transport) } catch {}
        if (result.state === 'starting' || result.state === 'unknown_attempt') open.push(result)
    }
    return open
}

/** Read-only reconciliation uses the same command tuple and Runner ledger.
 * An absent or uncertain reply stays quarantined; it never launches again. */
export async function inspectReservedNativeTaskThroughRpc(store: RoomNativeLifecycleStore,
    namespace: string, roomId: string, commandId: string,
    transport: Pick<RpcGateway, 'inspectNativeRoomTask'> & Partial<Pick<RpcGateway, 'launchNativeRoomTask' | 'nativeRoomDiagnostics'>>): Promise<RoomNativeTaskReservation> {
    const reservation = store.getReservation(namespace, roomId, commandId)
    if (reservation?.state === 'failed') return reservation
    if (!reservation || !['starting', 'unknown_attempt'].includes(reservation.state))
        throw new Error('Native task has no unsettled launch to inspect')
    const result = await transport.inspectNativeRoomTask(exactCommand(namespace, reservation))
    if (result.state === 'initial_failed' || result.state === 'failed') {
        // The explanation is asked for before the failure is recorded, so the Room event carries it. Best effort:
        // an older Runner has no such method, and a missing answer never delays or changes the settlement.
        let why: RoomLaunchReason | null = null
        if (transport.nativeRoomDiagnostics && reservation.dispatchMachineId) try {
            why = (await transport.nativeRoomDiagnostics({ namespace, machineId: reservation.dispatchMachineId,
                launches: [{ roomId, commandId }] })).launches.find(l => l.commandId === commandId)?.reason ?? null
        } catch { /* no explanation available */ }
        return result.state === 'initial_failed' ? store.settleInitialFailure(namespace, result.proof, why)
            : store.settleExitedResume(namespace, result.proof, why)
    }
    if (result.state === 'bound') return store.bindTaskSession(namespace, result.receipt)
    if (reservation.state === 'starting') return store.markLaunchUnknown(roomId, commandId)
    return reservation
}
