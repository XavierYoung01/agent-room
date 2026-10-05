import { describe, expect, it } from 'bun:test'
import { Store } from '../store'
import { CLAUDE_AWAITING_NATIVE_TURN_REASON } from '@hapi/protocol/rooms'

const uuid = () => crypto.randomUUID()
const capabilities = { message: 'exact', interrupt: 'unavailable', resume: 'exact', takeover: 'unavailable' } as const

function fixture() {
    const store = new Store(':memory:')
    const room = store.rooms.createRoom('test', 1, { commandId: uuid(), name: 'Attention', directory: '/tmp', arrangement: '' }).snapshot.room
    const worker = store.rooms.addMember('test', room.id, 1, { commandId: uuid(), kind: 'worker',
        displayName: 'Claude', role: 'Test', provider: 'claude', sessionId: null,
        machineId: 'web-terminal:claude-tab', state: 'ready', capabilities }).member
    const identity = { roomId: room.id, memberId: worker.id, sessionId: 'claude-session-a', paneId: '%7', socket: 'private-socket' }
    store.rooms.bindClaudeSession(room.id, worker.id, { ...identity, controlEpoch: worker.controlEpoch })
    const waiterId = uuid()
    store.rooms.registerClaudeWaiter(room.id, worker.id, identity.sessionId, identity.paneId, identity.socket, waiterId)
    const reminderId = uuid()
    const received = store.rooms.receiveLocalReminder(room.id, worker.id, {
        commandId: uuid(), provider: 'monitor-reminders', reminderId, cycleId: uuid(), text: 'Continue task'
    })
    const delivery = store.rooms.claimNextDelivery()!
    expect(store.rooms.reserveClaudeWake(delivery)).toBe(waiterId)
    const wake = store.rooms.pollClaudeWaiter(room.id, worker.id, identity.sessionId, identity.paneId, identity.socket, waiterId)
    expect(wake).toMatchObject({ state: 'wake', eventId: received.event.id })
    expect(store.rooms.acknowledgeClaudeWake(room.id, worker.id, identity.sessionId, identity.paneId, identity.socket,
        waiterId, received.event.id, wake.turnId!)).toBe(true)
    store.rooms.markDeliveryUnknown(delivery.id, delivery.attemptId!, CLAUDE_AWAITING_NATIVE_TURN_REASON)
    return { store, room, worker, identity, reminderId, wake, delivery }
}

describe('bound Claude awaiting reminder attention', () => {
    it('turns amber for a same-session permission request, then clears on Stop without replay', () => {
        const { store, room, worker, identity, reminderId, wake } = fixture()
        try {
            expect(store.rooms.localReminderDelivery(room.id, reminderId)?.attention).toBeNull()
            store.rooms.registerClaudePermission(room.id, worker.id, identity.sessionId, identity.paneId, identity.socket,
                { requestId: uuid(), toolName: 'Bash', toolInput: { command: 'pwd' }, cwd: '/tmp', expiresAt: Date.now() + 60_000 })
            expect(store.rooms.localReminderDelivery(room.id, reminderId)).toMatchObject({
                state: 'unknown', uncertaintyReason: CLAUDE_AWAITING_NATIVE_TURN_REASON, attention: 'native_prompt'
            })
            expect(store.rooms.finishClaudeReachTurn(room.id, worker.id, identity.sessionId, identity.paneId,
                identity.socket, wake.turnId!, 'success')).toBe(true)
            expect(store.rooms.localReminderDelivery(room.id, reminderId)).toMatchObject({ state: 'accepted', attention: null })
        } finally { store.close() }
    })

    it('uses exact native waiting state, rejects a new session, and marks only a long unresolved wait for review', () => {
        const { store, room, worker, identity, reminderId } = fixture()
        try {
            store.rooms.setClaudeNativeState(room.id, worker.id, identity.sessionId, identity.paneId, identity.socket, 'waiting_user')
            expect(store.rooms.localReminderDelivery(room.id, reminderId)?.attention).toBe('waiting_user')
            store.rooms.bindClaudeSession(room.id, worker.id, { ...identity, sessionId: 'claude-session-b', controlEpoch: worker.controlEpoch })
            expect(store.rooms.localReminderDelivery(room.id, reminderId)?.attention).toBeNull()
            expect(store.rooms.localReminderDelivery(room.id, reminderId, Date.now() + 180_001)?.attention).toBe('stalled')
            expect(store.rooms.getDeliveryById(store.rooms.listDeliveriesForEvent(
                store.rooms.localReminderDelivery(room.id, reminderId)!.eventId)[0]!.id)?.state).toBe('unknown')
        } finally { store.close() }
    })

    it('uses one delivery for both surfaces, rejects cross-room/non-owner reads and a changed control epoch', () => {
        const { store, room, worker, identity, reminderId, delivery } = fixture()
        try {
            const other = store.rooms.createRoom('test', 1, { commandId: uuid(), name: 'Other', directory: '/tmp', arrangement: '' }).snapshot.room
            expect(store.rooms.listDeliveryAttention('test', room.id, 1, [delivery.id])).toEqual({ [delivery.id]: null })
            store.rooms.registerClaudePermission(room.id, worker.id, identity.sessionId, identity.paneId, identity.socket,
                { requestId: uuid(), toolName: 'Bash', toolInput: { command: 'pwd' }, cwd: '/tmp', expiresAt: Date.now() + 60_000 })
            expect(store.rooms.listDeliveryAttention('test', room.id, 1, [delivery.id, delivery.id])).toEqual({ [delivery.id]: 'native_prompt' })
            expect(store.rooms.localReminderDelivery(room.id, reminderId)?.attention).toBe('native_prompt')
            expect(store.rooms.listDeliveryAttention('test', other.id, 1, [delivery.id])).toEqual({})
            expect(() => store.rooms.listDeliveryAttention('test', room.id, 2, [delivery.id])).toThrow('Only the room owner')
            store.rooms.controlMember('test', room.id, worker.id, 1,
                { commandId: uuid(), expectedControlEpoch: worker.controlEpoch, action: 'hold' })
            expect(store.rooms.listDeliveryAttention('test', room.id, 1, [delivery.id])).toEqual({ [delivery.id]: null })
            expect(store.rooms.localReminderDelivery(room.id, reminderId)?.attention).toBeNull()
        } finally { store.close() }
    })
})
