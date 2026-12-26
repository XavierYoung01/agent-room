import type { RoomNativeTaskReservation } from './nativeLifecycle'
import { RoomConflictError } from './errors'
import { enrollReservedNativeTaskThroughRpc, inspectReservedNativeTaskThroughRpc, launchReservedNativeTaskThroughRpc } from './nativeTaskLaunch'
import type { RoomStore } from './store'
import type { SyncEngine } from '../sync/syncEngine'

/**
 * One resume path for the owner's Resume button and the Manager's `room_agent resume` (T-190, D-080).
 *
 * It adds no new authority: it runs the owner path's guards (`reservePermanentResume`: same native identity,
 * verified exit of the old process, control epoch, restore before resume) and the Runner's own launch, then
 * enrolls. What it adds is the step people used to do by hand: an earlier attempt whose outcome is unknown is
 * inspected first ("Check connection"), and only an authenticated Runner proof settles it. An attempt that
 * turns out to be running is adopted, never started twice. It is idempotent by commandId, and joins a call
 * that is still in progress, because the MCP bridge gives up after 20 s while a resume can take minutes.
 */
export type ResumeRequest = {
    namespace: string
    roomId: string
    ownerUserId: number
    memberId: string
    commandId: string
    expectedControlEpoch: number
    authorizeStart?: () => void
}

export type ResumeOutcome = {
    member: Awaited<ReturnType<typeof enrollReservedNativeTaskThroughRpc>>
    /** Set when an earlier attempt, not this call, turned out to be the running one. */
    adoptedCommandId?: string
}

const running = new Map<string, Promise<ResumeOutcome>>()
const memberBusy = new Map<string, string>()

export function resumeNativeAgent(store: RoomStore, engine: SyncEngine, request: ResumeRequest): Promise<ResumeOutcome> {
    const commandKey = `${request.roomId}:${request.commandId}`
    const joined = running.get(commandKey)
    if (joined) return joined
    const memberKey = `${request.roomId}:${request.memberId}`
    const busy = memberBusy.get(memberKey)
    if (busy) {
        return Promise.reject(new RoomConflictError('Another resume of this Agent is already running; wait for it or repeat its command',
            { commandId: busy, state: 'starting', inspectionRequired: false }))
    }
    memberBusy.set(memberKey, request.commandId)
    // Registered before any work starts, so a synchronous guard failure cannot leave the maps stale.
    const operation = Promise.resolve().then(() => runResume(store, engine, request)).finally(() => {
        running.delete(commandKey)
        if (memberBusy.get(memberKey) === request.commandId) memberBusy.delete(memberKey)
    })
    running.set(commandKey, operation)
    return operation
}

async function runResume(store: RoomStore, engine: SyncEngine, request: ResumeRequest): Promise<ResumeOutcome> {
    const same = store.native.getReservation(request.namespace, request.roomId, request.commandId)
    if (same) return await continueAttempt(store, engine, request, same)
    const adopted = await settleEarlierAttempts(store, engine, request)
    if (adopted) return adopted
    request.authorizeStart?.()
    const created = store.native.reservePermanentResume(request.namespace, request.roomId, request.ownerUserId,
        request.memberId, request.commandId, request.expectedControlEpoch)
    return await launchAndEnroll(store, engine, request, created.reservation)
}

/** A repeat of this command: continue from wherever the recorded attempt stopped. */
async function continueAttempt(store: RoomStore, engine: SyncEngine, request: ResumeRequest,
    existing: RoomNativeTaskReservation): Promise<ResumeOutcome> {
    if (existing.memberId !== request.memberId || existing.targetControlEpoch !== request.expectedControlEpoch || !existing.resume)
        throw new RoomConflictError('Resume command identity changed')
    switch (existing.state) {
        case 'reserved':
            request.authorizeStart?.()
            return await launchAndEnroll(store, engine, request, existing)
        case 'starting':
        case 'unknown_attempt': {
            const settled = await inspectAttempt(store, engine, request, existing)
            if (settled.state === 'active') return { member: await enroll(store, engine, request, settled.commandId) }
            if (settled.state === 'failed')
                throw new RoomConflictError('This resume attempt failed and left the Agent stopped; start a new one',
                    { commandId: existing.commandId, state: 'failed' })
            throw new RoomConflictError('This resume attempt is not settled yet',
                { commandId: existing.commandId, state: settled.state, inspectionRequired: true })
        }
        case 'active':
            return { member: await enroll(store, engine, request, existing.commandId) }
        case 'failed':
            throw new RoomConflictError('This resume attempt failed and left the Agent stopped; start a new one',
                { commandId: existing.commandId, state: 'failed' })
        default:
            throw new RoomConflictError(`This resume attempt is ${existing.state}`, { commandId: existing.commandId, state: existing.state })
    }
}

/**
 * Earlier attempts of this member with an unknown outcome are inspected (read-only) before a new one may start.
 * Failed with proof: skip it. Running: adopt it. Still unknown: refuse, naming it. Never launches twice.
 */
async function settleEarlierAttempts(store: RoomStore, engine: SyncEngine, request: ResumeRequest): Promise<ResumeOutcome | null> {
    for (const earlier of store.native.unsettledResumeAttempts(request.roomId, request.memberId)) {
        if (earlier.commandId === request.commandId) continue
        if (running.has(`${request.roomId}:${earlier.commandId}`))
            throw new RoomConflictError('An earlier resume of this Agent is still running', { commandId: earlier.commandId, state: earlier.state, inspectionRequired: false })
        if (earlier.targetControlEpoch !== request.expectedControlEpoch)
            throw new RoomConflictError('An earlier resume of this Agent belongs to a different control epoch',
                { commandId: earlier.commandId, state: earlier.state, inspectionRequired: true })
        if (earlier.state === 'reserved') {
            request.authorizeStart?.()
            return await launchAndEnroll(store, engine, request, earlier)
        }
        const settled = await inspectAttempt(store, engine, request, earlier)
        if (settled.state === 'failed') continue
        if (settled.state === 'active')
            return { member: await enroll(store, engine, request, settled.commandId), adoptedCommandId: settled.commandId }
        throw new RoomConflictError('An earlier resume of this Agent is not settled yet',
            { commandId: earlier.commandId, state: settled.state, inspectionRequired: true })
    }
    return null
}

/**
 * Read-only check of an earlier attempt with the Runner. If the Runner cannot answer right now, the attempt stays
 * unsettled and the caller gets the same "unfinished" conflict the owner has always seen; nothing is launched.
 */
async function inspectAttempt(store: RoomStore, engine: SyncEngine, request: ResumeRequest,
    attempt: RoomNativeTaskReservation): Promise<RoomNativeTaskReservation> {
    try {
        return await inspectReservedNativeTaskThroughRpc(store.native, request.namespace, request.roomId, attempt.commandId, engine)
    } catch (error) {
        report('inspect', request, attempt.commandId, error)
        throw new RoomConflictError('An earlier resume is unfinished. Inspect that attempt before trying again.',
            { commandId: attempt.commandId, state: attempt.state, inspectionRequired: true })
    }
}

async function enroll(store: RoomStore, engine: SyncEngine, request: ResumeRequest, commandId: string) {
    try {
        return await enrollReservedNativeTaskThroughRpc(store, request.namespace, request.roomId, commandId, engine)
    } catch (error) {
        report('enroll', request, commandId, error)
        throw error
    }
}

async function launchAndEnroll(store: RoomStore, engine: SyncEngine, request: ResumeRequest,
    reservation: RoomNativeTaskReservation): Promise<ResumeOutcome> {
    if (!reservation.dispatchMachineId) throw new RoomConflictError('Resume has no pinned Runner machine')
    try {
        await launchReservedNativeTaskThroughRpc(store.native, request.namespace, request.roomId, reservation.commandId,
            reservation.dispatchMachineId, engine)
    } catch (error) {
        report('launch', request, reservation.commandId, error)
        throw error
    }
    return { member: await enroll(store, engine, request, reservation.commandId) }
}

/** A failure that leaves no reason behind cannot be fixed systematically (D-080). */
function report(phase: 'launch' | 'inspect' | 'enroll', request: ResumeRequest, commandId: string, error: unknown): void {
    console.warn('[native-resume]', JSON.stringify({ phase, roomId: request.roomId, memberId: request.memberId, commandId,
        message: error instanceof Error ? error.message : String(error) }))
}
