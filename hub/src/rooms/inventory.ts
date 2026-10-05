import type { RoomAgentInventoryItem } from '@hapi/protocol/rooms'
import type { Session } from '../sync/syncEngine'
import type { RoomStore } from './store'

export function managedSessionInventory(sessions: Session[], roomStore: RoomStore, namespace: string, machineId: string): RoomAgentInventoryItem[] {
    const result: RoomAgentInventoryItem[] = []
    for (const session of sessions) {
        if (session.metadata?.machineId !== machineId) continue
        const flavor = session.metadata?.flavor
        const provider = flavor === 'claude' ? 'claude' : flavor === 'codex' ? 'codex' : null
        if (!provider) continue
        const nativeSessionId = provider === 'claude' ? session.metadata?.claudeSessionId : session.metadata?.codexSessionId
        const membership = roomStore.findActiveMembershipBySession(namespace, session.id)
        result.push({
            id: `hapi:${session.id}`, source: 'hapi', provider, hapiSessionId: session.id,
            nativeSessionId: nativeSessionId ?? null, machineId, host: session.metadata?.host ?? 'local',
            pid: session.metadata?.hostPid ?? null, processStartedAt: null, directory: session.metadata?.path ?? null,
            label: session.metadata?.name ?? session.metadata?.summary?.text ?? null,
            state: session.active ? 'connected' : 'saved', identityConfidence: nativeSessionId ? 'exact' : 'inferred',
            roomId: membership?.roomId ?? null,
            terminalTabId: null, terminalWorkspaceId: null, terminalWorkspaceTitle: null,
            terminalUrl: null, activity: !session.active ? null : Object.keys(session.agentState?.requests??{}).length ? 'waiting_approval' : session.thinking ? 'working' : 'idle', activitySource: 'native', observedAt: Date.now(),
            lastActivityAt: session.updatedAt ?? null, model: null,
            capabilities: provider === 'codex'
                ? { message: 'exact', interrupt: 'exact', resume: 'exact', takeover: 'exact' }
                : { message: 'exact', interrupt: 'inferred', resume: 'exact', takeover: 'inferred' }
        })
    }
    return result.sort((a, b) => Number(b.state === 'connected') - Number(a.state === 'connected'))
}

export function localBareProcessInventory(): RoomAgentInventoryItem[] {
    const output = Bun.spawnSync(['ps', '-axo', 'pid=,lstart=,comm='], { stdout: 'pipe', stderr: 'ignore' }).stdout.toString()
    const items: RoomAgentInventoryItem[] = []
    for (const line of output.split('\n')) {
        const match = line.trim().match(/^(\d+)\s+(.{24})\s+(.+)$/)
        if (!match) continue
        const executable = match[3]!.trim().split('/').at(-1)?.toLowerCase()
        const provider = executable === 'claude' ? 'claude' : executable === 'codex' ? 'codex' : null
        if (!provider) continue
        items.push({
            id: `process:${match[1]}`, source: 'process', provider, hapiSessionId: null, nativeSessionId: null,
            machineId: null, host: 'local', pid: Number(match[1]), processStartedAt: match[2]!.trim(), directory: null,
            label: null, state: 'enrollment-needed', identityConfidence: 'unavailable', roomId: null,
            terminalTabId: null, terminalWorkspaceId: null, terminalWorkspaceTitle: null,
            terminalUrl: null, activity: null, activitySource: 'inferred', observedAt: Date.now(), lastActivityAt: null, model: null,
            capabilities: { message: 'unavailable', interrupt: 'unavailable', resume: 'inferred', takeover: 'unavailable' }
        })
    }
    return items
}
