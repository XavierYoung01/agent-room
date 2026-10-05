import type { RoomAgentInventoryItem, RoomReachLimitStatus, RoomSnapshot } from '@hapi/protocol/rooms'
import { roomMemberHandle } from './mentions'

export function withNativeTurnState(item: RoomAgentInventoryItem, observed?: { state: string; since: number }): RoomAgentInventoryItem {
    const terminalOutputRecent = item.activitySource === 'inferred' && item.activity === 'working'
    if (!observed) return { ...item, terminalOutputRecent }
    const activity = ({ running: 'working', idle: 'idle', waiting_user: 'waiting_user', waiting_approval: 'waiting_approval', offline: 'offline' } as const)[observed.state as 'running' | 'idle' | 'waiting_user' | 'waiting_approval' | 'offline']
    return { ...item, terminalOutputRecent, activity: activity ?? item.activity, activitySource: 'native' }
}

export function inventoryChangeSignature(items: RoomAgentInventoryItem[]): string {
    return JSON.stringify(items.map(item => [item.machineId, item.provider, item.label, item.state, item.activity, item.model])
        .sort((left, right) => String(left[0]).localeCompare(String(right[0]))))
}

export class RoomInventoryChangeMonitor {
    private lastSignature: string | null = null
    private running: Promise<void> | null = null

    constructor(private readonly observe: () => Promise<RoomAgentInventoryItem[]>, private readonly changed: (observedAt: number) => void) {}

    sweep(): Promise<void> {
        if (this.running) return this.running
        this.running = this.doSweep().finally(() => { this.running = null })
        return this.running
    }

    private async doSweep(): Promise<void> {
        const items = await this.observe()
        const signature = inventoryChangeSignature(items)
        if (this.lastSignature !== null && signature !== this.lastSignature) this.changed(Date.now())
        this.lastSignature = signature
    }
}

export function roomMemberStatuses(snapshot: RoomSnapshot, inventory: RoomAgentInventoryItem[], native = new Map<string, { state: string; since: number; controlEpoch: number }>(), reachLimits: RoomReachLimitStatus[] = []) {
    const byMachineId = new Map(inventory.map(item => [item.machineId, item]))
    const byMemberId = new Map(reachLimits.map(item => [item.memberId, item]))
    const observedAt = Math.max(0, ...inventory.map(item => item.observedAt))
    return {
        roomId: snapshot.room.id,
        observedAt,
        members: snapshot.members.filter(member => member.state !== 'removed').map(member => {
            const agent = member.machineId ? byMachineId.get(member.machineId) : undefined
            const exact = member.provider === 'claude' || member.provider === 'codex' ? native.get(member.id) : undefined
            const verified = exact?.controlEpoch === member.controlEpoch ? exact : undefined
            return {
                memberId: member.id,
                handle: `@${roomMemberHandle(member)}`,
                provider: member.provider,
                state: verified ? verified.state : agent?.activity === 'working' ? 'recent_output' : agent ? 'quiet' : 'offline',
                source: verified ? 'native' as const : 'inferred' as const,
                observedAt: verified?.since ?? agent?.observedAt ?? observedAt,
                lastActivityAt: agent?.lastActivityAt ?? null,
                meaning: verified ? `${member.provider === 'claude' ? 'Claude hook' : 'Codex App Server'} lifecycle signal from this bound session.` : 'Terminal observation only; neither quiet nor recent output proves model progress or a pending question.',
                reachLimit: byMemberId.get(member.id) ?? null
            }
        })
    }
}

/** Native Room status never borrows terminal output as a turn observation. */
export function nativeRoomMemberStatuses(snapshot:RoomSnapshot,sessionFor:(id:string)=>import('@hapi/protocol/schemas').Session|undefined|null, reachLimits:RoomReachLimitStatus[]=[]) {
    const observedAt=Date.now()
    return {roomId:snapshot.room.id,observedAt,members:snapshot.members.map(member=> {
        const session=member.executionBackend==='native-hapi'&&member.sessionId?sessionFor(member.sessionId):null
        const pending=Object.keys(session?.agentState?.requests??{}).length
        return {memberId:member.id,handle:'@'+roomMemberHandle(member),provider:member.provider,
            state:!session?.active?'unknown':pending?'waiting_approval':session.thinking?'running':'idle',
            processConnected:session?.active??false,automationHeld:member.automationHeld,
            source:session?.active?'native':'unavailable',observedAt,
            meaning:session?.active?'Bound native runtime state; idle is not proof of task completion.':'No current native connection; legacy processes are not observed or controlled.',
            reachLimit:reachLimits.find(r=>r.memberId===member.id)??null}
    })}}
