import { describe, expect, it } from 'bun:test'
import { Store } from '../store'
import { RoomDeliveryDispatcher, type RoomDeliveryAdapter } from './dispatcher'

const id = () => crypto.randomUUID()
const capabilities = { message: 'exact', interrupt: 'exact', resume: 'exact', takeover: 'exact' } as const

function queued(store: Store) {
    const room = store.rooms.createRoom('default', 1, { commandId: id(), name: 'Room', directory: '/tmp/room', arrangement: 'Work.' })
    const member = store.rooms.addMember('default', room.snapshot.room.id, 1, {
        commandId: id(), kind: 'worker', displayName: 'Worker', role: 'Work', provider: 'codex', sessionId: 'session-1', state: 'ready', capabilities
    }).member
    return store.rooms.postHumanMessage('default', room.snapshot.room.id, 1, { commandId: id(), text: '@worker Do it', recipientIds: [member.id] }).deliveries[0]!
}

describe('room delivery dispatcher', () => {
    it('does not replay or overwrite an in-flight result when the room is archived', async () => {
        const store = new Store(':memory:')
        const initial = queued(store)
        let release!: () => void
        let entered!: () => void
        const sending = new Promise<void>(resolve => { entered = resolve })
        const barrier = new Promise<void>(resolve => { release = resolve })
        const dispatcher = new RoomDeliveryDispatcher(store.rooms, {
            send: async () => { entered(); await barrier; return { status: 'accepted', receipt: 'late' } }
        })
        const pending = dispatcher.dispatchOne()
        await sending
        store.rooms.deleteRoom('default', initial.roomId, 1, { commandId: id(), confirmation: 'Room' })
        release()
        expect((await pending)?.state).toBe('unknown')
        expect(await dispatcher.dispatchOne()).toBeNull()
        expect(store.rooms.getDeliveryById(initial.id)?.nativeReceipt).toBeNull()
        store.close()
    })

    it('persists native acceptance and its receipt', async () => {
        const store = new Store(':memory:')
        const initial = queued(store)
        const adapter: RoomDeliveryAdapter = { send: async () => ({ status: 'accepted', receipt: 'native-turn-1' }) }
        const result = await new RoomDeliveryDispatcher(store.rooms, adapter).dispatchOne()
        expect(result?.id).toBe(initial.id)
        expect(result?.state).toBe('accepted')
        expect(result?.nativeReceipt).toBe('native-turn-1')
        store.close()
    })

    it('backs off known-unsent failures but never retries an ambiguous send', async () => {
        const retryStore = new Store(':memory:')
        const pending = queued(retryStore)
        const failed = await new RoomDeliveryDispatcher(retryStore.rooms, {
            send: async () => ({ status: 'known-failure', error: 'offline' })
        }, () => 10_000, () => 0).dispatchOne()
        expect(failed?.id).toBe(pending.id)
        expect(failed?.state).toBe('pending')
        expect(failed?.nextAttemptAt).toBe(10_750)
        expect(retryStore.rooms.claimNextDelivery(10_749)).toBeNull()
        retryStore.close()

        const unknownStore = new Store(':memory:')
        queued(unknownStore)
        const unknown = await new RoomDeliveryDispatcher(unknownStore.rooms, {
            send: async () => { throw new Error('connection dropped after write') }
        }).dispatchOne()
        expect(unknown?.state).toBe('unknown')
        expect(unknownStore.rooms.claimNextDelivery(Number.MAX_SAFE_INTEGER)).toBeNull()
        unknownStore.close()
    })

    it('keeps a disconnected native delivery pending without exhausting attempts', async () => {
        const store = new Store(':memory:')
        const initial = queued(store)
        let now = 10_000
        const dispatcher = new RoomDeliveryDispatcher(store.rooms, {
            send: async () => ({ status: 'deferred', reason: 'remote TUI offline', retryAfterMs: 5_000 })
        }, () => now)
        for (let cycle = 0; cycle < 7; cycle++) {
            const deferred = await dispatcher.dispatchOne()
            expect(deferred).toMatchObject({ id: initial.id, state: 'pending', attemptCount: 0, nextAttemptAt: now + 5_000 })
            expect(store.rooms.claimNextDelivery(now + 4_999)).toBeNull()
            now += 5_000
        }
        store.close()
    })

    it('dispatches Web Terminal messages while legacy automation is held', async () => {
        const store = new Store(':memory:')
        const room = store.rooms.createRoom('default', 1, { commandId: id(), name: 'Room', directory: '', arrangement: '' })
        const native = store.rooms.addMember('default', room.snapshot.room.id, 1, {
            commandId: id(), kind: 'worker', displayName: 'Native', role: 'Work', provider: 'codex',
            sessionId: 'native-session', state: 'ready', capabilities
        }).member
        const terminal = store.rooms.addMember('default', room.snapshot.room.id, 1, {
            commandId: id(), kind: 'worker', displayName: 'Terminal', role: 'Work', provider: 'codex',
            sessionId: null, machineId: 'web-terminal:tab-one', state: 'ready', capabilities
        }).member
        const nativePost = store.rooms.postHumanMessage('default', room.snapshot.room.id, 1,
            { commandId: id(), text: '@native Native task', recipientIds: [native.id] })
        const terminalPost = store.rooms.postHumanMessage('default', room.snapshot.room.id, 1,
            { commandId: id(), text: '@terminal Terminal task', recipientIds: [terminal.id] })
        const sent: string[] = []
        const dispatcher = new RoomDeliveryDispatcher(store.rooms, {
            send: async (delivery) => { sent.push(delivery.sessionId); return { status: 'accepted', receipt: 'ok' } }
        }, Date.now, Math.random, true)
        expect((await dispatcher.dispatchOne())?.id).toBe(terminalPost.deliveries[0]?.id)
        expect(await dispatcher.dispatchOne()).toBeNull()
        expect(sent).toEqual(['web-terminal:tab-one'])
        expect(store.rooms.nextEligibleDeliveryAt(true)).toBeNull()
        expect(store.rooms.listDeliveriesForEvent(nativePost.event.id)[0]?.state).toBe('pending')
        store.close()
    })
})
