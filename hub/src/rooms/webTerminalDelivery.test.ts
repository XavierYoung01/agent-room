import { describe, expect, it } from 'bun:test'
import { Store } from '../store'
import { HapiRoomDeliveryAdapter } from './hapiDeliveryAdapter'
import { RoomDeliveryDispatcher } from './dispatcher'
import { WebTerminalKnownFailure } from './webTerminalInventory'
import { TerminalControlLease } from './terminalControlLease'

describe('durable Web Terminal delivery', () => {
    it('defers a direct Manager mention while its Codex process is absent, then delivers once when present', async () => {
        const store = new Store(':memory:')
        const room = store.rooms.createRoom('default', 1, { commandId: crypto.randomUUID(), name: 'Test', directory: '', arrangement: '' })
        store.rooms.attachManagerTerminal('default', room.snapshot.room.id, 'web-terminal:tab-manager')
        const managerId = room.snapshot.room.managerMemberId
        const post = store.rooms.postHumanMessage('default', room.snapshot.room.id, 1, {
            commandId: crypto.randomUUID(), text: '@manager please inspect', recipientIds: [managerId]
        })
        let running = false, sends = 0, notices = 0
        const adapter = new HapiRoomDeliveryAdapter(store.rooms, () => null,
            async () => { sends++; return { receipt: 'manager-receipt' } }, undefined, undefined, {
                running: async () => running,
                changed: () => { notices++ }
            })
        const now = Date.now()
        const deferred = await new RoomDeliveryDispatcher(store.rooms, adapter, () => now).dispatchOne()
        expect(deferred).toMatchObject({ state: 'pending', attemptCount: 0 })
        expect(sends).toBe(0)
        expect(notices).toBe(1)
        expect(store.rooms.getSnapshot('default', room.snapshot.room.id).members[0]?.state).toBe('offline')
        expect(store.rooms.listEvents('default', room.snapshot.room.id, post.event.seq, 10).events.filter(e => e.kind === 'attention_required')).toHaveLength(1)
        running = true
        const accepted = await new RoomDeliveryDispatcher(store.rooms, adapter, () => now + 5_001).dispatchOne()
        expect(accepted?.state).toBe('accepted')
        expect(sends).toBe(1)
        expect(store.rooms.getSnapshot('default', room.snapshot.room.id).members[0]?.state).toBe('ready')
        store.close()
    })
    it('queues an exact recipient once, dispatches outside the request, and records final status', async () => {
        const store = new Store(':memory:')
        const room = store.rooms.createRoom('default', 1, { commandId: crypto.randomUUID(), name: 'Test', directory: '', arrangement: '' })
        const member = store.rooms.addMember('default', room.snapshot.room.id, 1, {
            commandId: crypto.randomUUID(), kind: 'worker', displayName: 'Claude', role: 'Worker', provider: 'claude',
            sessionId: null, machineId: 'web-terminal:tab-one', state: 'ready',
            capabilities: { message: 'inferred', interrupt: 'unavailable', resume: 'exact', takeover: 'exact' }
        }).member
        const input = { commandId: crypto.randomUUID(), text: '@claude please review', recipientIds: [member.id] }
        const first = store.rooms.postHumanMessage('default', room.snapshot.room.id, 1, input)
        const repeat = store.rooms.postHumanMessage('default', room.snapshot.room.id, 1, input)
        expect(first.deliveries).toMatchObject([{ memberId: member.id, sessionId: 'web-terminal:tab-one', state: 'pending' }])
        expect(repeat.deliveries[0]?.id).toBe(first.deliveries[0]?.id)
        const sent: string[] = []
        const adapter = new HapiRoomDeliveryAdapter(store.rooms, () => null, async (tabId, text) => {
            sent.push(`${tabId}|${text}`)
            await Bun.sleep(20)
            return { receipt: 'terminal-receipt' }
        })
        const dispatcher = new RoomDeliveryDispatcher(store.rooms, adapter)
        const dispatch = dispatcher.dispatchOne()
        expect(store.rooms.listDeliveriesForEvent(first.event.id)[0]?.state).toBe('sending')
        expect((await dispatch)?.state).toBe('accepted')
        expect(sent).toHaveLength(1)
        expect(sent[0]).toContain('[Agent Room: Test]\nRoom event #3 by You (human)')
        expect(sent[0]).toContain('Current members (roster v2): @manager (manager, offline), @claude (worker, ready)')
        expect(sent[0]).toEndWith('\n\n@claude please review')
        expect(store.rooms.listEvents('default', room.snapshot.room.id, first.event.seq, 10).events.at(-1)).toMatchObject({
            kind: 'delivery_updated', payload: { state: 'accepted' }, recipientIds: [member.id]
        })
        expect(await dispatcher.dispatchOne()).toBeNull()
        store.close()
    })

    it('retries pre-paste failures but leaves uncertain post-paste outcomes for human inspection', async () => {
        const setup = () => {
            const store = new Store(':memory:')
            const room = store.rooms.createRoom('default', 1, { commandId: crypto.randomUUID(), name: 'Test', directory: '', arrangement: '' })
            const member = store.rooms.addMember('default', room.snapshot.room.id, 1, {
                commandId: crypto.randomUUID(), kind: 'worker', displayName: 'Codex', role: 'Worker', provider: 'codex',
                sessionId: null, machineId: 'web-terminal:tab-two', state: 'ready',
                capabilities: { message: 'inferred', interrupt: 'unavailable', resume: 'exact', takeover: 'exact' }
            }).member
            const post = store.rooms.postHumanMessage('default', room.snapshot.room.id, 1, {
                commandId: crypto.randomUUID(), text: '@codex hello', recipientIds: [member.id]
            })
            return { store, post }
        }
        const before = setup()
        const failed = await new RoomDeliveryDispatcher(before.store.rooms,
            new HapiRoomDeliveryAdapter(before.store.rooms, () => null, async () => { throw new WebTerminalKnownFailure('load-buffer failed') })).dispatchOne()
        expect(failed?.state).toBe('pending')
        expect(failed?.lastError).toBe('load-buffer failed')
        expect(before.store.rooms.listDeliveriesForEvent(before.post.event.id)[0]?.nextAttemptAt).toBeGreaterThan(Date.now())
        before.store.close()

        const after = setup()
        const uncertain = await new RoomDeliveryDispatcher(after.store.rooms,
            new HapiRoomDeliveryAdapter(after.store.rooms, () => null, async () => { throw new Error('Enter could not be confirmed') })).dispatchOne()
        expect(uncertain?.state).toBe('unknown')
        expect(after.store.rooms.claimNextDelivery()).toBeNull()
        after.store.close()
    })

    it('defers a queued terminal message throughout manual control, then submits it once after release', async () => {
        const store = new Store(':memory:')
        const room = store.rooms.createRoom('default', 1, { commandId: crypto.randomUUID(), name: 'Test', directory: '', arrangement: '' })
        const member = store.rooms.addMember('default', room.snapshot.room.id, 1, {
            commandId: crypto.randomUUID(), kind: 'worker', displayName: 'Codex', role: 'Worker', provider: 'codex',
            sessionId: null, machineId: 'web-terminal:tab-held', state: 'ready',
            capabilities: { message: 'inferred', interrupt: 'unavailable', resume: 'exact', takeover: 'exact' }
        }).member
        const post = store.rooms.postHumanMessage('default', room.snapshot.room.id, 1, {
            commandId: crypto.randomUUID(), text: '@codex hello', recipientIds: [member.id]
        })
        const control = new TerminalControlLease()
        const lease = await control.take('tab-held')
        let sends = 0, releases = 0
        const dispatcher = new RoomDeliveryDispatcher(store.rooms,
            new HapiRoomDeliveryAdapter(store.rooms, () => null, async () => { sends++; return { receipt: 'terminal-receipt' } },
                control, () => { releases++ }), () => 10_000)
        const deferred = await dispatcher.dispatchOne()
        expect(deferred).toMatchObject({ id: post.deliveries[0]!.id, state: 'pending', attemptCount: 0 })
        expect(sends).toBe(0)
        lease.release()
        expect(releases).toBe(1)
        const accepted = await new RoomDeliveryDispatcher(store.rooms,
            new HapiRoomDeliveryAdapter(store.rooms, () => null, async () => { sends++; return { receipt: 'terminal-receipt' } }, control),
            () => Number.MAX_SAFE_INTEGER).dispatchOne()
        expect(accepted?.state).toBe('accepted')
        expect(sends).toBe(1)
        store.close()
    })
})

describe('Web Terminal delivery follows the recipient\'s current tab', () => {
    it('never pastes a queued Manager message into the tab it left, and delivers once to the new tab', async () => {
        const store = new Store(':memory:')
        const room = store.rooms.createRoom('default', 1, { commandId: crypto.randomUUID(), name: 'Test', directory: '', arrangement: '' })
        store.rooms.attachManagerTerminal('default', room.snapshot.room.id, 'web-terminal:tab-old')
        const managerId = room.snapshot.room.managerMemberId
        const post = store.rooms.postHumanMessage('default', room.snapshot.room.id, 1, {
            commandId: crypto.randomUUID(), text: '@manager please inspect', recipientIds: [managerId]
        })
        expect(post.deliveries).toMatchObject([{ sessionId: 'web-terminal:tab-old', state: 'pending' }])
        store.rooms.attachManagerTerminal('default', room.snapshot.room.id, 'web-terminal:tab-new')
        const pasted: string[] = []
        const adapter = new HapiRoomDeliveryAdapter(store.rooms, () => null,
            async (tab: string) => { pasted.push(tab); return { receipt: `receipt-${tab}` } }, undefined, undefined,
            { running: async () => true, changed: () => {} })
        const now = Date.now()
        const moved = await new RoomDeliveryDispatcher(store.rooms, adapter, () => now).dispatchOne()
        expect(moved).toMatchObject({ state: 'pending', sessionId: 'web-terminal:tab-new', attemptCount: 0 })
        expect(moved?.lastError).toContain('moved from web-terminal:tab-old to web-terminal:tab-new')
        expect(pasted).toEqual([])
        const accepted = await new RoomDeliveryDispatcher(store.rooms, adapter, () => now + 1).dispatchOne()
        expect(accepted?.state).toBe('accepted')
        expect(pasted).toEqual(['tab-new'])
        expect(await new RoomDeliveryDispatcher(store.rooms, adapter, () => now + 10_000).dispatchOne()).toBeNull()
        expect(pasted).toEqual(['tab-new'])
        store.close()
    })

    it('keeps a delivery visibly pending, and writes nowhere, while its recipient has no tab', async () => {
        const store = new Store(':memory:')
        const room = store.rooms.createRoom('default', 1, { commandId: crypto.randomUUID(), name: 'Test', directory: '', arrangement: '' })
        const member = store.rooms.addMember('default', room.snapshot.room.id, 1, {
            commandId: crypto.randomUUID(), kind: 'worker', displayName: 'Claude', role: 'Worker', provider: 'claude',
            sessionId: null, machineId: 'web-terminal:tab-one', state: 'ready',
            capabilities: { message: 'inferred', interrupt: 'unavailable', resume: 'exact', takeover: 'exact' }
        }).member
        store.rooms.postHumanMessage('default', room.snapshot.room.id, 1, { commandId: crypto.randomUUID(), text: '@claude please review', recipientIds: [member.id] })
        // Simulate a tab detach that did not change the control epoch.
        ;(store.rooms as any).db.prepare('UPDATE room_members SET machine_id=NULL WHERE id=?').run(member.id)
        const pasted: string[] = []
        const adapter = new HapiRoomDeliveryAdapter(store.rooms, () => null, async (tab: string) => { pasted.push(tab); return { receipt: 'r' } })
        const waiting = await new RoomDeliveryDispatcher(store.rooms, adapter, () => Date.now()).dispatchOne()
        expect(waiting).toMatchObject({ state: 'pending', sessionId: 'web-terminal:tab-one' })
        expect(waiting?.lastError).toContain('no current Web Terminal tab')
        expect(pasted).toEqual([])
        store.close()
    })
})
