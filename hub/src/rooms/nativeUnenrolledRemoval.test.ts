import { describe, expect, it } from 'bun:test'
import { Database } from 'bun:sqlite'
import { RoomStore } from './store'

function fixture(role: 'worker' | 'manager' = 'worker') {
    const db = new Database(':memory:')
    db.exec('PRAGMA foreign_keys=ON')
    db.exec('CREATE TABLE sessions(id TEXT PRIMARY KEY,namespace TEXT NOT NULL,machine_id TEXT,metadata TEXT); CREATE TABLE machines(id TEXT PRIMARY KEY,namespace TEXT NOT NULL,active INTEGER NOT NULL); INSERT INTO machines VALUES (\'machine\',\'test\',1)')
    const store = new RoomStore(db)
    const room = store.createRoom('test', 1, { commandId: crypto.randomUUID(), name: 'Private', directory: '/tmp', arrangement: '', native: true }).snapshot.room
    const r = store.native.reservePermanentAgent('test', room.id, 1, { commandId: crypto.randomUUID(), role, displayName: 'Avery', provider: 'codex', workspace: '/tmp', machineId: 'machine', contextPolicy: { mode: 'off' } }).reservation
    store.native.markLaunchStarted(room.id, r.commandId)
    const receipt = { roomId: room.id, commandId: r.commandId, memberId: r.memberId, launchNonce: r.launchNonce, provider: 'codex' as const, hapiSessionId: 'private-hapi', nativeSessionKey: crypto.randomUUID(), providerStoreFingerprint: 'a'.repeat(64), machineId: 'machine', runnerGeneration: 'runner-private' }
    db.prepare('INSERT INTO sessions VALUES (?,?,?,?)').run(receipt.hapiSessionId, 'test', 'machine', JSON.stringify({ startedBy: 'runner', machineId: 'machine', codexSessionId: receipt.nativeSessionKey, codexStoreFingerprint: receipt.providerStoreFingerprint, capabilities: { concurrentClients: true } }))
    store.native.bindTaskSession('test', receipt)
    const input = { commandId: crypto.randomUUID(), expectedControlEpoch: 0, action: 'remove' as const }
    return { db, store, room, r, receipt, input }
}

describe('remove attested native Agent before enrollment', () => {
    it('uses the original receipt, preserves no-enrollment, and removes only after verified stop', () => {
        const f = fixture()
        try {
            const op = f.store.native.reserveMemberStop('test', f.room.id, 1, f.r.memberId, f.input)
            expect(op.request).toMatchObject({ hapiSessionId: f.receipt.hapiSessionId, nativeSessionKey: f.receipt.nativeSessionKey, controlEpoch: 0 })
            expect(f.db.prepare('SELECT session_id FROM room_members WHERE id=?').get(f.r.memberId)).toEqual({ session_id: null })
            expect(f.store.native.beginMemberStop(f.room.id, f.input.commandId)).toBe(true)
            f.store.native.finishMemberStop(f.room.id, f.input.commandId, 'unknown')
            const restarted = new RoomStore(f.db)
            expect(restarted.native.inspectMemberStop('test', f.room.id, 1, f.r.memberId, f.input.commandId, 0).state).toBe('unknown')
            expect(restarted.native.reserveMemberStop('test', f.room.id, 1, f.r.memberId, { ...f.input, commandId: crypto.randomUUID() }).request.operationId).toBe(f.input.commandId)
            expect(f.db.prepare('SELECT state FROM room_members WHERE id=?').get(f.r.memberId)).toEqual({ state: 'held' })
            restarted.native.finishMemberStop(f.room.id, f.input.commandId, 'stopped')
            expect(restarted.native.inspectMemberStop('test', f.room.id, 1, f.r.memberId, f.input.commandId, 0).state).toBe('stopped')
            expect(restarted.native.reserveMemberStop('test', f.room.id, 1, f.r.memberId, f.input).state).toBe('stopped')
            expect(f.db.prepare('SELECT state,control_epoch,session_id FROM room_members WHERE id=?').get(f.r.memberId)).toEqual({ state: 'removed', control_epoch: 1, session_id: null })
            expect(f.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
        } finally { f.db.close() }
    })
    it.each(['owner', 'namespace', 'epoch', 'receipt-epoch', 'native-id', 'other-session', 'missing-receipt'] as const)('rejects %s before reserving Stop', reason => {
        const f = fixture()
        try {
            if (reason === 'receipt-epoch') f.db.prepare('UPDATE room_native_task_reservations SET target_control_epoch=1').run()
            if (reason === 'native-id') f.db.prepare('UPDATE sessions SET metadata=?').run(JSON.stringify({ startedBy: 'runner', machineId: 'machine', codexSessionId: 'wrong', codexStoreFingerprint: 'a'.repeat(64), capabilities: { concurrentClients: true } }))
            if (reason === 'other-session') f.db.prepare("UPDATE room_members SET session_id='other-session' WHERE id=?").run(f.r.memberId)
            if (reason === 'missing-receipt') f.db.prepare('UPDATE room_native_task_reservations SET native_session_key=NULL').run()
            expect(() => f.store.native.reserveMemberStop(reason === 'namespace' ? 'other' : 'test', f.room.id, reason === 'owner' ? 2 : 1, f.r.memberId, { ...f.input, expectedControlEpoch: reason === 'epoch' ? 1 : 0 })).toThrow()
            expect(f.db.prepare('SELECT COUNT(*) n FROM room_native_member_operations').get()).toEqual({ n: 0 })
        } finally { f.db.close() }
    })
    it('does not turn this remove path into unenrolled Stop or archive', () => {
        const f = fixture()
        try {
            for (const action of ['stop', 'archive'] as const) expect(() => f.store.native.reserveMemberStop('test', f.room.id, 1, f.r.memberId, { ...f.input, action })).toThrow()
        } finally { f.db.close() }
    })
    it('cannot remove the Manager, even when its launch is attested', () => {
        const f = fixture('manager')
        try {
            expect(() => f.store.native.reserveMemberStop('test', f.room.id, 1, f.r.memberId, f.input)).toThrow('Manager cannot be removed')
            expect(f.db.prepare('SELECT COUNT(*) n FROM room_native_member_operations').get()).toEqual({ n: 0 })
        } finally { f.db.close() }
    })
    it('rejects receipt changes during an unknown Stop rather than replaying it', () => {
        const f = fixture()
        try {
            f.store.native.reserveMemberStop('test', f.room.id, 1, f.r.memberId, f.input)
            f.store.native.beginMemberStop(f.room.id, f.input.commandId)
            f.store.native.finishMemberStop(f.room.id, f.input.commandId, 'unknown')
            f.db.prepare("UPDATE room_native_task_reservations SET runner_generation='different'").run()
            expect(() => f.store.native.inspectMemberStop('test', f.room.id, 1, f.r.memberId, f.input.commandId, 0)).toThrow('receipt changed')
            expect(() => f.store.native.reserveMemberStop('test', f.room.id, 1, f.r.memberId, { ...f.input, commandId: crypto.randomUUID() })).toThrow('receipt changed')
            expect(f.db.prepare('SELECT COUNT(*) n FROM room_native_member_operations').get()).toEqual({ n: 1 })
        } finally { f.db.close() }
    })

})
