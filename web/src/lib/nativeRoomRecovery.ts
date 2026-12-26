type RecoveryMember = {
    id: string
    state: string
    controlEpoch: number
    sessionId?: string | null
    executionBackend?: string
    session: { active: boolean } | null
    profile: { archivedAt: number | null } | null
}

type PendingStop = {
    commandId: string
    memberId?: string
    controlEpoch: number
    action: 'stop' | 'archive' | 'remove'
    state: string
}

type StopResult = { state: string; action?: PendingStop['action']; operationId?: string; reason?: string }
type RoomState<T extends RecoveryMember = RecoveryMember> = { members: T[]; operations?: PendingStop[]; fallback?: boolean }
type Request = (path: string, body: Record<string, unknown>) => Promise<unknown>

const stopCheckWindowMs = 65_000
const stopPendingMessage = 'The Runner has yet to verify the original exit. Try Resume again when it is available.'

function isRecoveryStop(member: RecoveryMember, operation?: PendingStop): operation is PendingStop {
    return operation?.action === 'stop' && operation.state !== 'stopped' && operation.controlEpoch === member.controlEpoch
}

export function canResumeRoomMember(member: RecoveryMember, operation?: PendingStop): boolean {
    return Boolean(member.profile) && (member.state === 'offline' ||
        (!member.session?.active && !member.profile?.archivedAt &&
            (member.state === 'ready' || (member.state === 'held' && isRecoveryStop(member, operation)))))
}

async function confirmStop(request: Request, path: string, epoch: number, operationId: string, initial: StopResult, requireDisconnected = false): Promise<StopResult> {
    let result = initial
    // Inspect a dispatched command by its original ID. A waiting command
    // has yet to dispatch, so the same command may still pass its stop fence.
    const deadline = Date.now() + stopCheckWindowMs
    let delay = 1_000
    while (['waiting', 'stopping', 'unknown'].includes(result.state) && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, Math.min(delay, deadline - Date.now())))
        const waiting = result.state === 'waiting'
        result = await request(waiting ? path : path + '/inspect', {
            commandId: operationId, expectedControlEpoch: epoch, ...(waiting ? { action: 'stop', ...(requireDisconnected ? { requireDisconnected: true } : {}) } : {}),
        }) as StopResult
        if ((!waiting && result.state === 'waiting') || (result.operationId && result.operationId !== operationId) || (result.action && result.action !== 'stop'))
            throw new Error('The stop operation changed during recovery. Refresh the Agent status before resuming.')
        delay = Math.min(delay * 2, 5_000)
    }
    return result
}

/** Reconcile the old execution before restarting the same native session. */
export async function resumeRoomMember(member: RecoveryMember, request: Request, readState: () => Promise<RoomState>,
    commandId: () => string, operation?: PendingStop): Promise<{ state: 'resumed' | 'pending'; reason?: string }> {
    if (!canResumeRoomMember(member, operation)) throw new Error('This Agent is not ready to resume')
    return stopAndResume(member, request, readState, commandId, operation)
}

function currentStop(state: RoomState, member: RecoveryMember) {
    return state.operations?.find(o => o.memberId === member.id && o.controlEpoch === member.controlEpoch && o.state !== 'stopped')
}

export function canRestartRoomMember(member: RecoveryMember, operation?: PendingStop): boolean {
    return Boolean(member.sessionId && member.profile && member.profile.archivedAt === null && member.session?.active &&
        member.executionBackend === 'native-hapi' && ['ready', 'held'].includes(member.state) && !operation)
}

export function canBulkResumeRoomMember(member: RecoveryMember, operation?: PendingStop): boolean {
    return (member as { identityHealth?: string | null }).identityHealth !== 'lost' && Boolean(member.sessionId && member.profile?.archivedAt === null && !member.session?.active &&
        member.executionBackend === 'native-hapi' && (!operation || isRecoveryStop(member, operation)) &&
        ['offline', 'ready', 'held'].includes(member.state))
}

export async function restartRoomMember(member: RecoveryMember, request: Request, readState: () => Promise<RoomState>,
    commandId: () => string) {
    const current = await readRestartCandidate(member, readState)
    if (!current) throw new Error('The Agent changed before restart. Refresh its status and try again.')
    return stopAndResume(current, request, readState, commandId)
}

async function readRestartCandidate(member: RecoveryMember, readState: () => Promise<RoomState>) {
    const state = await readState()
    const current = matchingMember(state, member)
    return current && canRestartRoomMember(current, currentStop(state, current)) ? current : null
}

function matchingMember(state: RoomState, member: RecoveryMember) {
    if (state.fallback) return null
    return state.members.find(item => item.id === member.id && item.sessionId === member.sessionId &&
        item.controlEpoch === member.controlEpoch) ?? null
}

export function restartableRoomMembers<T extends RecoveryMember>(state: RoomState<T>): T[] {
    return state.fallback ? [] : state.members.filter(member => canRestartRoomMember(member, currentStop(state, member)))
}

export function restartRoomMembers<T extends RecoveryMember>(members: readonly T[], request: Request,
    readState: () => Promise<RoomState>, commandId: () => string, onProgress: (done: number) => void) {
    return runRoomMemberBatch(members, async member => {
        const current = await readRestartCandidate(member, readState)
        return current ? stopAndResume(current, request, readState, commandId) : null
    }, onProgress)
}

export function resumeRoomMembers<T extends RecoveryMember>(members: readonly T[], request: Request,
    readState: () => Promise<RoomState>, commandId: () => string, onProgress: (done: number) => void) {
    return runRoomMemberBatch(members, async member => {
        const state = await readState()
        const current = matchingMember(state, member)
        const operation = current ? currentStop(state, current) : undefined
        return current && canBulkResumeRoomMember(current, operation)
            ? stopAndResume(current, request, readState, commandId, operation, true) : null
    }, onProgress)
}

async function runRoomMemberBatch<T extends RecoveryMember>(members: readonly T[],
    run: (member: T) => Promise<{state: 'resumed' | 'pending'; reason?: string} | null>,
    onProgress: (done: number) => void) {
    let resumed = 0, skipped = 0
    const issues: Array<{ member: T; reason: string }> = []
    for (const [index, member] of members.entries()) {
        try {
            const result = await run(member)
            if (!result) skipped++
            else if (result.state === 'resumed') resumed++
            else issues.push({ member, reason: result.reason ?? stopPendingMessage })
        } catch (error) {
            issues.push({ member, reason: error instanceof Error ? error.message : String(error) })
        } finally {
            onProgress(index + 1)
        }
    }
    return { resumed, skipped, issues }
}

async function stopAndResume(member: RecoveryMember, request: Request, readState: () => Promise<RoomState>,
    commandId: () => string, operation?: PendingStop, requireDisconnected = false):
    Promise<{ state: 'resumed' | 'pending'; reason?: string }> {
    let epoch = member.controlEpoch
    if (member.state !== 'offline') {
        const path = `agents/${member.id}/stop`
        const original = isRecoveryStop(member, operation) ? operation : undefined
        let result = original
            ? { state: original.state, operationId: original.commandId, action: original.action }
            : await request(path, { commandId: commandId(), expectedControlEpoch: epoch, action: 'stop',
                ...(requireDisconnected ? { requireDisconnected: true } : {}) }) as StopResult
        if (result.action && result.action !== 'stop')
            throw new Error('An earlier Agent action is in progress. Review its result before resuming.')
        if (result.state !== 'stopped' && result.operationId)
            result = await confirmStop(request, path, epoch, result.operationId, result, requireDisconnected)
        if (result.state !== 'stopped') return { state: 'pending', reason: result.operationId ? stopPendingMessage : result.reason ?? stopPendingMessage }
        const current = await readState()
        const stopped = current.members.find(item => item.id === member.id)
        if (current.fallback || stopped?.state !== 'offline' || stopped.sessionId !== member.sessionId ||
            stopped.controlEpoch !== epoch + 1 || !stopped.profile || stopped.profile.archivedAt !== null)
            throw new Error('The Agent changed during recovery. Refresh its status before resuming.')
        epoch = stopped.controlEpoch
    }
    if (member.profile?.archivedAt) {
        await request(`agents/${member.id}/restore`, {
            commandId: commandId(), expectedControlEpoch: epoch, expectedArchivedAt: member.profile.archivedAt,
        })
    }
    await request(`agents/${member.id}/resume`, { commandId: commandId(), expectedControlEpoch: epoch })
    return { state: 'resumed' }
}
