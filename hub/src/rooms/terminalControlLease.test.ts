import { describe, expect, it } from 'bun:test'
import { TerminalControlBusyError, TerminalControlLease } from './terminalControlLease'
import { Database } from 'bun:sqlite'
import { RoomStore } from './store'

describe('TerminalControlLease', () => {
    it('revokes a live Room control on archival and keeps its input gate pending owner confirmation', async () => {
        const db = new Database(':memory:')
        const store = new RoomStore(db)
        const room = store.createRoom('default', 1, { commandId: crypto.randomUUID(), name: 'Archive', directory: '', arrangement: '' }).snapshot.room
        const member = store.addMember('default', room.id, 1, { commandId: crypto.randomUUID(), kind: 'worker',
            displayName: 'Worker', role: 'Test', provider: 'codex', machineId: 'web-terminal:tab-aaaaaaaaaaaa', state: 'ready',
            capabilities: { message: 'inferred', interrupt: 'unavailable', resume: 'exact', takeover: 'exact' } }).member
        const gate = new TerminalControlLease(store)
        let closed = 0
        const binding = { roomId: room.id, memberId: member.id, epoch: member.controlEpoch }
        const lease = await gate.take('tab-aaaaaaaaaaaa', () => { closed++ }, { binding })
        const result = store.deleteRoom('default', room.id, 1, { commandId: crypto.randomUUID(), confirmation: 'Archive' })
        gate.revokeTabs(result.affectedTabs)
        expect(closed).toBe(1)
        expect(lease.current()).toBe(false)
        expect(gate.status('tab-aaaaaaaaaaaa').needsConfirmation).toBe(true)
        expect((await gate.withAutomation('tab-aaaaaaaaaaaa', async () => 'unexpected')).done).toBe(false)
        expect(gate.confirmRelease('tab-aaaaaaaaaaaa', binding)).toBe(true)
        db.close()
    })

    it('waits for an already claimed delivery before taking control', async () => {
        const gate = new TerminalControlLease()
        let finish!: () => void
        const sending = gate.withAutomation('tab-a', () => new Promise<void>(resolve => { finish = resolve }))
        const taking = gate.take('tab-a')
        expect(gate.isControlled('tab-a')).toBe(true)
        expect(await gate.withAutomation('tab-a', async () => 'later')).toEqual({ done: false })
        finish()
        expect(await sending).toEqual({ done: true, value: undefined })
        const lease = await taking
        expect(lease.current()).toBe(true)
        lease.release()
        expect((await gate.withAutomation('tab-a', async () => 'sent'))).toEqual({ done: true, value: 'sent' })
    })

    it('defers delivery and Manager wake while human control is held, then wakes both', async () => {
        const gate = new TerminalControlLease()
        const lease = await gate.take('tab-a')
        const actions: string[] = []
        gate.onRelease('tab-a', () => actions.push('delivery'))
        gate.onRelease('tab-a', () => actions.push('manager'))
        expect(await gate.withAutomation('tab-a', async () => actions.push('paste'))).toEqual({ done: false })
        expect(actions).toEqual([])
        lease.release()
        expect(actions).toEqual(['delivery', 'manager'])
        expect(await gate.withAutomation('tab-a', async () => actions.push('paste'))).toEqual({ done: true, value: 3 })
    })

    it('rejects another controller, then permits an explicit claim after release', async () => {
        const gate = new TerminalControlLease()
        let revoked = 0
        const first = await gate.take('tab-a', () => { revoked++ })
        await expect(gate.take('tab-a')).rejects.toBeInstanceOf(TerminalControlBusyError)
        expect(revoked).toBe(0)
        first.release()
        const second = await gate.take('tab-a')
        expect(revoked).toBe(0)
        expect(first.current()).toBe(false)
        expect(second.current()).toBe(true)
        first.release()
        expect(gate.isControlled('tab-a')).toBe(true)
        second.release()
        expect(gate.isControlled('tab-a')).toBe(false)
    })

    it('expires a controller but keeps deliveries blocked until upstream detach is acknowledged', async () => {
        const gate = new TerminalControlLease()
        let revoked = 0, woken = 0
        const lease = await gate.take('tab-a', () => { revoked++ }, { holder: 'You', ttlMs: 100 })
        expect(gate.status('tab-a')).toMatchObject({ held: true, holder: 'You' })
        gate.onRelease('tab-a', () => { woken++ })
        expect(await gate.withAutomation('tab-a', async () => 'blocked')).toEqual({ done: false })
        await Bun.sleep(140)
        expect(lease.current()).toBe(false)
        expect(gate.status('tab-a')).toMatchObject({ held: true, pending: true, holder: 'Room terminal view (releasing)' })
        expect([revoked, woken]).toEqual([1, 0])
        expect(await gate.withAutomation('tab-a', async () => 'premature')).toEqual({ done: false })
        lease.release() // The proxy calls this only after the upstream socket closes.
        expect(gate.status('tab-a').held).toBe(false)
        expect([revoked, woken]).toEqual([1, 1])
        expect(await gate.withAutomation('tab-a', async () => 'sent')).toEqual({ done: true, value: 'sent' })
    })

    it('renews only the current lease and prevents an in-flight claimant race', async () => {
        const gate = new TerminalControlLease()
        let finish!: () => void
        const sending = gate.withAutomation('tab-a', () => new Promise<void>(resolve => { finish = resolve }))
        const taking = gate.take('tab-a', undefined, { ttlMs: 100 })
        await expect(gate.take('tab-a')).rejects.toBeInstanceOf(TerminalControlBusyError)
        finish()
        await sending
        const lease = await taking
        await Bun.sleep(60)
        expect(lease.renew()).toBe(true)
        await Bun.sleep(60)
        expect(lease.current()).toBe(true)
        lease.release()
        expect(lease.renew()).toBe(false)
    })

    it('persists an unfinished control across Hub reconstruction and freezes Agent paste until owner confirmation', async () => {
        const db = new Database(':memory:')
        const firstStore = new RoomStore(db)
        const room = firstStore.createRoom('default', 1, { commandId: crypto.randomUUID(), name: 'Crash', directory: '', arrangement: '' }).snapshot.room
        const member = firstStore.addMember('default', room.id, 1, { commandId: crypto.randomUUID(), kind: 'worker',
            displayName: 'Worker', role: 'Test', provider: 'codex', machineId: 'web-terminal:tab-aaaaaaaaaaaa', state: 'ready',
            capabilities: { message: 'inferred', interrupt: 'unavailable', resume: 'exact', takeover: 'exact' } }).member
        const binding = { roomId: room.id, memberId: member.id, epoch: member.controlEpoch }
        const firstGate = new TerminalControlLease(firstStore)
        const lease = await firstGate.take('tab-aaaaaaaaaaaa', undefined, { holder: 'You', binding })
        expect(firstStore.terminalControlRecord('tab-aaaaaaaaaaaa')?.state).toBe('active')
        const restartedStore = new RoomStore(db)
        const restartedGate = new TerminalControlLease(restartedStore)
        expect(lease.current()).toBe(false)
        expect(restartedGate.status('tab-aaaaaaaaaaaa')).toMatchObject({ held: true, needsConfirmation: true })
        let pasted = false, woken = false
        restartedGate.onRelease('tab-aaaaaaaaaaaa', () => { woken = true })
        expect(await restartedGate.withAutomation('tab-aaaaaaaaaaaa', async () => { pasted = true })).toEqual({ done: false })
        await expect(restartedGate.take('tab-aaaaaaaaaaaa', undefined, { binding })).rejects.toBeInstanceOf(TerminalControlBusyError)
        expect(restartedGate.confirmRelease('tab-aaaaaaaaaaaa', { ...binding, epoch: binding.epoch + 1 })).toBe(false)
        expect(pasted).toBe(false)
        expect(restartedGate.confirmRelease('tab-aaaaaaaaaaaa', binding)).toBe(true)
        expect(woken).toBe(true)
        expect((await restartedGate.withAutomation('tab-aaaaaaaaaaaa', async () => { pasted = true })).done).toBe(true)
        expect(pasted).toBe(true)
        db.close()
    })
})
