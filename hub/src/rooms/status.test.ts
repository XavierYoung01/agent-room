import { describe, expect, it } from 'bun:test'
import type { RoomAgentInventoryItem, RoomSnapshot } from '@hapi/protocol/rooms'
import { inventoryChangeSignature, RoomInventoryChangeMonitor, roomMemberStatuses, withNativeTurnState } from './status'

describe('room status observation', () => {
    it('preserves terminal output separately when a bound native turn reports idle', () => {
        const terminal = { machineId: 'web-terminal:tab-a', activity: 'working', activitySource: 'inferred',
            observedAt: 200_000, lastActivityAt: 199_000 } as RoomAgentInventoryItem
        const merged = withNativeTurnState(terminal, { state: 'idle', since: 195_000 })
        expect(merged.activity).toBe('idle')
        expect(merged.activitySource).toBe('native')
        expect(merged.terminalOutputRecent).toBe(true)
        expect(merged.lastActivityAt).toBe(199_000)
        expect(withNativeTurnState({ ...terminal, activity: 'idle' }, { state: 'running', since: 195_000 }).terminalOutputRecent).toBe(false)
        expect(withNativeTurnState(terminal).terminalOutputRecent).toBe(true)
    })
    it('shows inferred recent output, quiet, and offline without claiming native progress', () => {
        const snapshot = { room: { id: 'room' }, members: [
            { id: 'a', displayName: 'Active', machineId: 'web-terminal:a', provider: 'codex' },
            { id: 'b', displayName: 'Quiet', machineId: 'web-terminal:b', provider: 'claude' },
            { id: 'c', displayName: 'Gone', machineId: 'web-terminal:c', provider: 'claude' },
            { id: 'd', displayName: 'Kicked', machineId: 'web-terminal:d', provider: 'codex', state: 'removed' }
        ] } as RoomSnapshot
        const inventory = [
            { machineId: 'web-terminal:a', activity: 'working', lastActivityAt: 100, observedAt: 200 },
            { machineId: 'web-terminal:b', activity: 'idle', lastActivityAt: null, observedAt: 201 }
        ] as RoomAgentInventoryItem[]
        const status = roomMemberStatuses(snapshot, inventory)
        expect(status.observedAt).toBe(201)
        expect(status.members.map(member => member.state)).toEqual(['recent_output', 'quiet', 'offline'])
        expect(status.members.every(member => member.source === 'inferred')).toBe(true)
        expect(status.members[2]?.meaning).toContain('neither quiet nor recent output proves model progress')
    })

    it('ignores poll timestamps and order, but detects real inventory changes', () => {
        const base = [
            { machineId: 'web-terminal:b', provider: 'claude', label: 'B', state: 'connected', activity: 'idle', lastActivityAt: null, model: null, observedAt: 1 },
            { machineId: 'web-terminal:a', provider: 'codex', label: 'A', state: 'connected', activity: 'working', lastActivityAt: 5, model: null, observedAt: 1 }
        ] as RoomAgentInventoryItem[]
        const reordered = [...base].reverse().map(item => ({ ...item, observedAt: 2 }))
        expect(inventoryChangeSignature(base)).toBe(inventoryChangeSignature(reordered))
        expect(inventoryChangeSignature(base)).toBe(inventoryChangeSignature(base.map(item => ({ ...item, lastActivityAt: 999 }))))
        expect(inventoryChangeSignature(base)).not.toBe(inventoryChangeSignature([{ ...base[0]!, activity: 'working' }, base[1]!]))
    })

    it('emits one change after baseline and coalesces concurrent sweeps', async () => {
        let current = { machineId: 'web-terminal:a', provider: 'codex', label: 'A', state: 'connected', activity: 'idle', lastActivityAt: null, model: null, observedAt: 1 } as RoomAgentInventoryItem
        let probes = 0
        const changes: number[] = []
        const monitor = new RoomInventoryChangeMonitor(async () => { probes++; await Bun.sleep(1); return [current] }, at => changes.push(at))
        await Promise.all([monitor.sweep(), monitor.sweep()])
        expect(probes).toBe(1)
        expect(changes).toHaveLength(0)
        current = { ...current, observedAt: 2 }
        await monitor.sweep()
        expect(changes).toHaveLength(0)
        current = { ...current, activity: 'working', lastActivityAt: 3 }
        await monitor.sweep()
        expect(changes).toHaveLength(1)
    })
})
