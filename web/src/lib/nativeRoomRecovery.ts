type RecoveryMember = {
    id: string
    state: string
    controlEpoch: number
    session: { active: boolean } | null
    profile: { archivedAt: number | null } | null
}

type StopResult = { state: string; action?: string; reason?: string }
type RoomState = { members: RecoveryMember[] }
type Request = (path: string, body: Record<string, unknown>) => Promise<unknown>

export function canResumeRoomMember(member: RecoveryMember): boolean {
    return Boolean(member.profile) && (member.state === 'offline' ||
        (member.state === 'ready' && !member.session?.active && !member.profile?.archivedAt))
}

/** A lost connection is not exit proof. Stop the exact old execution first. */
export async function resumeRoomMember(member: RecoveryMember, request: Request, readState: () => Promise<RoomState>, commandId: () => string): Promise<{ state: 'resumed' | 'pending'; reason?: string }> {
    if (!canResumeRoomMember(member)) throw new Error('This Agent is not ready to resume')
    let epoch = member.controlEpoch
    if (member.state !== 'offline') {
        const result = await request(`agents/${member.id}/stop`, {
            commandId: commandId(), expectedControlEpoch: epoch, action: 'stop',
        }) as StopResult
        if (result.state !== 'stopped') return { state: 'pending', reason: result.reason ?? 'Stop is not confirmed. Check the pending operation before resuming.' }
        if (result.action && result.action !== 'stop')
            throw new Error('An earlier Agent action finished. Review its result before resuming.')
        const current = await readState()
        const stopped = current.members.find(item => item.id === member.id)
        if (stopped?.state !== 'offline' || stopped.controlEpoch !== epoch + 1)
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
