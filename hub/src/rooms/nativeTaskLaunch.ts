import type { RoomNativeTaskDispatch, RoomNativeTaskLaunchReceipt } from '@hapi/protocol/roomAgentPolicy'
import type { RoomNativeLifecycleStore, RoomNativeTaskReservation } from './nativeLifecycle'
import type { RpcGateway } from '../sync/rpcGateway'
import type { RoomStore } from './store'
import type { SyncEngine } from '../sync/syncEngine'

type NativeTaskTransport = Pick<RpcGateway, 'launchNativeRoomTask' | 'inspectNativeRoomTask'>
type NativeEnrollmentTransport = Pick<RpcGateway, 'enrollNativeRoomTask'> & Pick<SyncEngine, 'applySessionConfig'> & Partial<Pick<SyncEngine, 'getSession' | 'renameNativeSession'>>

/** Credential handoff follows the paid launch and exact receipt. A lost RPC
 * answer leaves the member enrollment-needed; the operator must inspect and
 * rotate its credential, never spawn or replay the task. */
export async function enrollReservedNativeTaskThroughRpc(store: RoomStore,
    namespace: string, roomId: string, commandId: string,
    transport: NativeEnrollmentTransport) {
    const reservation = store.native.assertActiveTaskAdmission(namespace, roomId, commandId)
    const issued = store.prepareNativeTaskEnrollment(namespace, roomId, commandId)
    return await sendNativeEnrollment(store, namespace, roomId, commandId, reservation, issued, transport)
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
    transport: NativeEnrollmentTransport) {
    // Manager creation, delegation and owner creation reach this coordinator.
    // Apply only while a fresh Agent awaits its first enrollment; established
    // sessions and resumed provider settings are never reset by this default.
    if (!reservation.resume) {
        await transport.applySessionConfig(issued.hapiSessionId, {
            permissionMode: reservation.provider === 'claude' ? 'bypassPermissions' : 'yolo'
        })
        store.native.assertActiveTaskAdmission(namespace, roomId, commandId)
    }
    if (!reservation.resume && transport.getSession?.(issued.hapiSessionId)?.metadata?.nativeSessionRenameVersion === 1) {
        if (!transport.renameNativeSession) throw new Error('Native session rename transport unavailable');
        const snapshot = store.getSnapshot(namespace, roomId);
        const member = snapshot.members.find(value => value.id === reservation.memberId);
        if (!member) throw new Error('Native Agent binding changed before naming');
        const title = `${snapshot.room.name} - ${member.displayName}`.replace(/\s+/g, ' ').slice(0, 512);
        await transport.renameNativeSession(issued.hapiSessionId, reservation.nativeSessionKey!, title);
        store.native.assertActiveTaskAdmission(namespace, roomId, commandId);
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
    return store.activateNativeTaskEnrollment(namespace, roomId, commandId,
        issued.credentialId, issued.token, ack.hapiSessionId, ack.runnerGeneration)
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
    return await launchReservedNativeTask(store, namespace, roomId, commandId, machineId,
        async reservation => {
            const result = await transport.launchNativeRoomTask(exactCommand(namespace, reservation))
            if (result.state !== 'bound') throw new Error('Runner launch outcome is unknown; inspect only')
            return result.receipt
        })
}

/** Read-only reconciliation uses the same command tuple and Runner ledger.
 * An absent or uncertain reply stays quarantined; it never launches again. */
export async function inspectReservedNativeTaskThroughRpc(store: RoomNativeLifecycleStore,
    namespace: string, roomId: string, commandId: string,
    transport: NativeTaskTransport): Promise<RoomNativeTaskReservation> {
    const reservation = store.getReservation(namespace, roomId, commandId)
    if (reservation?.state === 'failed' && reservation.resume) return reservation
    if (!reservation || !['starting', 'unknown_attempt'].includes(reservation.state))
        throw new Error('Native task has no unsettled launch to inspect')
    const result = await transport.inspectNativeRoomTask(exactCommand(namespace, reservation))
    if (result.state === 'failed') return store.settleExitedResume(namespace, result.proof)
    if (result.state === 'bound') return store.bindTaskSession(namespace, result.receipt)
    if (reservation.state === 'starting') return store.markLaunchUnknown(roomId, commandId)
    return reservation
}
