import { describe, expect, it } from 'bun:test'
import { Store } from '../store'
import { RoomManagerScheduler, type ManagerContext, type ManagerResult, type RoomManagerClient } from './manager'

const id = () => crypto.randomUUID()
const capabilities = { message: 'exact', interrupt: 'exact', resume: 'exact', takeover: 'exact' } as const

describe('room manager scheduler', () => {
    it('commits a validated manager dispatch and outbox row in one transaction', async () => {
        const store = new Store(':memory:')
        const room = store.rooms.createRoom('default', 1, { commandId: id(), name: 'Room', directory: '/tmp/room', arrangement: 'Student drafts.' })
        const student = store.rooms.addMember('default', room.snapshot.room.id, 1, {
            commandId: id(), kind: 'worker', displayName: 'Student', role: 'Draft', provider: 'codex',
            sessionId: 'codex-student', state: 'ready', capabilities
        }).member
        const human = store.rooms.postHumanMessage('default', room.snapshot.room.id, 1, { commandId: id(), text: 'Please begin.', recipientIds: [] })
        const client: RoomManagerClient = {
            model: 'fake-qwen',
            decide: async (context: ManagerContext): Promise<ManagerResult> => ({
                decision: {
                    sourceCursor: context.snapshot.room.eventSeq,
                    instructionRevision: context.snapshot.room.arrangementRevision,
                    actions: [{ type: 'dispatch', memberId: student.id, instruction: 'Draft the proposal.', sourceEventIds: [human.event.id] }],
                    reason: 'The arrangement assigns drafting to Student.'
                }, requestId: 'fake-1', latencyMs: 5
            })
        }
        const observed: string[] = []
        const scheduler = new RoomManagerScheduler(store.rooms, client, (_namespace, events) => observed.push(...events.map(event => event.id)))
        scheduler.wake('default', room.snapshot.room.id)
        await scheduler.waitForIdle(room.snapshot.room.id)

        const snapshot = store.rooms.getSnapshot('default', room.snapshot.room.id)
        expect(snapshot.pendingDeliveries).toHaveLength(1)
        expect(snapshot.pendingDeliveries[0]?.memberId).toBe(student.id)
        const events = store.rooms.listEvents('default', room.snapshot.room.id, human.event.seq, 20).events
        expect(events.map(event => event.kind)).toEqual(['assignment_created'])
        expect(observed).toEqual([events[0]?.id])
        expect(snapshot.room.managerCursor).toBe(snapshot.room.eventSeq)
        store.close()
    })

    it('rejects invented coworkers without creating assignments or deliveries', () => {
        const store = new Store(':memory:')
        const room = store.rooms.createRoom('default', 1, { commandId: id(), name: 'Room', directory: '/tmp/room', arrangement: 'Work.' })
        const human = store.rooms.postHumanMessage('default', room.snapshot.room.id, 1, { commandId: id(), text: 'Start.', recipientIds: [] })
        const current = store.rooms.getSnapshot('default', room.snapshot.room.id)
        expect(() => store.rooms.commitManagerDecision('default', room.snapshot.room.id, {
            sourceCursor: current.room.eventSeq,
            instructionRevision: current.room.arrangementRevision,
            actions: [{ type: 'dispatch', memberId: id(), instruction: 'Do it.', sourceEventIds: [human.event.id] }],
            reason: 'Invalid invented worker.'
        }, { model: 'fake', promptVersion: 'test', requestId: 'fake', latencyMs: 1 })).toThrow('unavailable coworker')
        expect(store.rooms.getSnapshot('default', room.snapshot.room.id).pendingDeliveries).toHaveLength(0)
        store.close()
    })

    it('rejects a response superseded by a human instruction amendment', () => {
        const store = new Store(':memory:')
        const room = store.rooms.createRoom('default', 1, { commandId: id(), name: 'Room', directory: '/tmp/room', arrangement: 'Old.' })
        const before = store.rooms.getSnapshot('default', room.snapshot.room.id)
        store.rooms.amendArrangement('default', room.snapshot.room.id, 1, { commandId: id(), expectedRevision: 1, arrangement: 'New.' })
        expect(() => store.rooms.commitManagerDecision('default', room.snapshot.room.id, {
            sourceCursor: before.room.eventSeq,
            instructionRevision: before.room.arrangementRevision,
            actions: [], reason: 'Stale.'
        }, { model: 'fake', promptVersion: 'test', requestId: 'fake', latencyMs: 1 })).toThrow('stale')
        store.close()
    })
})

