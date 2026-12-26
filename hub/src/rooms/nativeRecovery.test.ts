import { describe, expect, it, mock } from 'bun:test'
import type { RoomStore } from './store'
import type { SyncEngine } from '../sync/syncEngine'
import { NativeRoomRecovery } from './nativeRecovery'

const first = '11111111-1111-4111-8111-111111111111'
const second = '22222222-2222-4222-8222-222222222222'

describe('automatic boot recovery sweep', () => {
    it.each([
        ['darwin:1793485700:100001', 'darwin:1793485700:152001', false],
        ['darwin:1793485700:100001', `darwin:${second}`, false],
        [`darwin:${first}`, 'darwin:1793485700:152001', false],
        [`darwin:${first}`, `linux:${second}`, false],
        [`linux:${first}`, `darwin:${second}`, false],
        [`darwin:${first}`, `darwin:${first}`, false],
        [`darwin:${first}`, `darwin:${second}`, true],
        [`linux:${first}`, `linux:${second}`, true],
    ])('only reserves compatible stable UUID changes (%s -> %s)', async (before, after, expected) => {
        const reserve = mock(() => { throw new Error('fixture stops before any launch') })
        const store = {
            listManagerRooms: () => [{ namespace: 'test', roomId: 'room' }],
            getSnapshot: () => ({ room: { lifecycleState: 'active' }, members: [{
                id: 'member', executionBackend: 'native-hapi', automationHeld: false,
                state: 'ready', sessionId: 'session', machineId: 'machine', controlEpoch: 7
            }] }),
            native: { reserveBootRecovery: reserve }
        } as unknown as RoomStore
        const engine = {
            getSessionByNamespace: () => ({ active: false, metadata: { nativeBootId: before } }),
            getMachine: () => ({ active: true, namespace: 'test', metadata: { nativeBootId: after } })
        } as unknown as SyncEngine
        await new NativeRoomRecovery(store, () => engine).sweep()
        if (expected) expect(reserve).toHaveBeenCalledWith('test', 'room', 'member', 7, after)
        expect(reserve).toHaveBeenCalledTimes(expected ? 1 : 0)
    })
})
