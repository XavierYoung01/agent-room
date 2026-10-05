import { describe, expect, it } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../store'
import { terminationTargetDigest, type RoomTerminationTarget } from './store'
import { downgradeUnusedRoomTermination } from './terminationDowngrade'

const uuid = () => crypto.randomUUID()

function fixture() {
    const dir = mkdtempSync(join(tmpdir(), 'room-termination-v9-'))
    const path = join(dir, 'hapi.db')
    const store = new Store(path)
    const room = store.rooms.createRoom('default', 1, { commandId: uuid(), name: 'Disposable Room', directory: '', arrangement: '' }).snapshot.room
    const external = store.rooms.addMember('default', room.id, 1, {
        commandId: uuid(), kind: 'worker', displayName: 'External', role: 'Outside', provider: 'codex',
        machineId: 'web-terminal:tab-external123', state: 'ready',
        capabilities: { message: 'exact', interrupt: 'exact', resume: 'exact', takeover: 'exact' }
    }).member
    const candidate = store.rooms.terminationCandidates('default', room.id, 1)[0]!
    const target: RoomTerminationTarget = {
        kind: candidate.kind, room_id: room.id, member_id: candidate.memberId,
        integration_key: candidate.integrationKey, generation: candidate.generation,
        control_epoch: candidate.controlEpoch, instance_id: 'test-instance', state: 'never-created',
        tab_id: null, observer_present: false
    }
    const current = store.rooms.getSnapshot('default', room.id).room
    const input = { commandId: uuid(), confirmation: room.name, stopConfirmation: 'STOP ROOM AGENTS' as const,
        expectedRosterVersion: current.rosterVersion, expectedDecisionGeneration: current.decisionGeneration,
        targetDigest: terminationTargetDigest([target]) }
    return { dir, path, store, room, external, target, input }
}

describe('Room termination v9', () => {
    it('hands off exactly the fresh Manager credential when an unknown launch is proven running', () => {
        const f = fixture()
        try {
            const old = f.store.rooms.createManagerCredential('default', f.room.id)
            const db = new Database(f.path)
            const launchId = uuid()
            f.store.rooms.reserveManagerLaunch('default', f.room.id, 1, launchId, 'start')
            const fresh = f.store.rooms.createManagerCredential('default', f.room.id, true, launchId)
            const unrelated = f.store.rooms.createManagerCredential('default', f.room.id, true)
            expect(() => f.store.rooms.createManagerCredential('default', f.room.id, true, launchId))
                .toThrow('already bound')
            f.store.rooms.finishManagerLaunch('default', f.room.id, launchId, 'unknown')
            f.store.rooms.resolveUnknownManagerLaunch('default', f.room.id, 1, launchId, uuid(),
                'launched', 'tab-123456789abc')
            const active = db.prepare('SELECT id FROM room_worker_credentials WHERE room_id=? AND member_id=? AND revoked_at IS NULL')
                .all(f.room.id, f.room.managerMemberId) as Array<{ id: string }>
            expect(active.map(row => row.id)).toEqual([fresh.id])
            expect(active.map(row => row.id)).not.toContain(old.id)
            expect(active.map(row => row.id)).not.toContain(unrelated.id)
            expect(f.store.rooms.getSnapshot('default', f.room.id).members.find(member => member.id === f.room.managerMemberId)?.machineId)
                .toBe('web-terminal:tab-123456789abc')
            db.close()
        } finally { f.store.close(); rmSync(f.dir, { recursive: true, force: true }) }
    })

    it('revokes a fresh Manager credential when an unknown launch is proven absent', () => {
        const f = fixture()
        try {
            const launchId = uuid()
            f.store.rooms.reserveManagerLaunch('default', f.room.id, 1, launchId, 'start')
            const fresh = f.store.rooms.createManagerCredential('default', f.room.id, true, launchId)
            f.store.rooms.finishManagerLaunch('default', f.room.id, launchId, 'unknown')
            f.store.rooms.resolveUnknownManagerLaunch('default', f.room.id, 1, launchId, uuid(), 'failed', null)
            const db = new Database(f.path)
            expect(db.prepare('SELECT revoked_at FROM room_worker_credentials WHERE id=?').get(fresh.id))
                .toMatchObject({ revoked_at: expect.any(Number) })
            db.close()
        } finally { f.store.close(); rmSync(f.dir, { recursive: true, force: true }) }
    })
    it('refuses to resolve a launched Manager without an exact launch credential', () => {
        const f = fixture()
        try {
            const launchId = uuid()
            f.store.rooms.reserveManagerLaunch('default', f.room.id, 1, launchId, 'start')
            f.store.rooms.createManagerCredential('default', f.room.id, true)
            f.store.rooms.finishManagerLaunch('default', f.room.id, launchId, 'unknown')
            expect(() => f.store.rooms.resolveUnknownManagerLaunch('default', f.room.id, 1, launchId, uuid(),
                'launched', 'tab-123456789abc')).toThrow('never bound')
            expect(f.store.rooms.unknownManagerLaunch('default', f.room.id, 1)?.state).toBe('unknown')
        } finally { f.store.close(); rmSync(f.dir, { recursive: true, force: true }) }
    })
    it('persists a rejected late binding even after closure and never treats it as stopped', () => {
        const f = fixture()
        try {
            f.store.rooms.reserveRoomTermination('default', f.room.id, 1, f.input, [f.target])
            f.store.rooms.setTerminationTargetState('default', f.room.id, f.target.member_id, 'stopped')
            f.store.rooms.finalizeTerminationAfterInventory('default', f.room.id, 1)
            expect(f.store.rooms.getSnapshot('default', f.room.id).room.lifecycleState).toBe('closed')
            f.store.rooms.recordTerminationAnomaly('default', f.room.id, {
                integrationKey: f.target.integration_key, tabId: 'tab-123456789abc', tmuxSession: null,
                instanceId: null, source: 'manager-binding-rejected', state: 'blocked'
            })
            expect(f.store.rooms.getSnapshot('default', f.room.id).room.lifecycleState).toBe('deleting')
            expect(f.store.rooms.getTerminationJob('default', f.room.id, 1)?.anomalies[0]?.state).toBe('blocked')
            f.store.close()
            const reopened = new Store(f.path)
            expect(reopened.rooms.getTerminationJob('default', f.room.id, 1)?.anomalies[0]?.tabId)
                .toBe('tab-123456789abc')
            reopened.close()
        } finally { rmSync(f.dir, { recursive: true, force: true }) }
    })
    it('resolves a fenced unknown Manager launch with owner audit before deletion CAS', () => {
        const f = fixture()
        try {
            const launchId = uuid()
            f.store.rooms.reserveManagerLaunch('default', f.room.id, 1, launchId, 'start')
            f.store.rooms.finishManagerLaunch('default', f.room.id, launchId, 'unknown')
            expect(() => f.store.rooms.reserveRoomTermination('default', f.room.id, 1, f.input, [f.target]))
                .toThrow('unresolved')
            const resolutionId = uuid()
            const event = f.store.rooms.resolveUnknownManagerLaunch('default', f.room.id, 1, launchId,
                resolutionId, 'failed', null)
            expect(event.payload).toMatchObject({ state: 'manager-launch-failed', processStopped: false })
            expect(f.store.rooms.unknownManagerLaunch('default', f.room.id, 1)).toBeNull()
            expect(f.store.rooms.resolveUnknownManagerLaunch('default', f.room.id, 1, launchId,
                resolutionId, 'failed', null).id).toBe(event.id)
            expect(f.store.rooms.reserveRoomTermination('default', f.room.id, 1, f.input, [f.target]).inserted).toBe(true)
        } finally { f.store.close(); rmSync(f.dir, { recursive: true, force: true }) }
    })
    it('archives before exact stop, preserves attachments and closes only after proof', () => {
        const f = fixture()
        try {
            expect(() => f.store.rooms.reserveRoomTermination('default', f.room.id, 2, f.input, [f.target])).toThrow()
            const reserved = f.store.rooms.reserveRoomTermination('default', f.room.id, 1, f.input, [f.target])
            expect(reserved.job.targets[0]?.state).toBe('pending')
            expect(f.store.rooms.getSnapshot('default', f.room.id).room.lifecycleState).toBe('deleting')
            expect(() => f.store.rooms.postHumanMessage('default', f.room.id, 1, {
                commandId: uuid(), text: 'must not dispatch', recipientIds: []
            })).toThrow()
            expect(f.store.rooms.reserveRoomTermination('default', f.room.id, 1, f.input, [f.target]).inserted).toBe(false)
            expect(() => f.store.rooms.reserveRoomTermination('default', f.room.id, 1,
                { ...f.input, confirmation: 'changed' }, [f.target])).toThrow()
            f.store.rooms.setTerminationTargetState('default', f.room.id, f.target.member_id, 'stopped')
            expect(f.store.rooms.getSnapshot('default', f.room.id).room.lifecycleState).toBe('deleting')
            f.store.rooms.finalizeTerminationAfterInventory('default', f.room.id, 1)
            const snapshot = f.store.rooms.getSnapshot('default', f.room.id)
            expect(snapshot.room.lifecycleState).toBe('closed')
            expect(snapshot.members.find(member => member.id === f.external.id)?.state).toBe('ready')
            expect(() => f.store.rooms.restoreRoom('default', f.room.id, 1, uuid())).toThrow()
        } finally { f.store.close(); rmSync(f.dir, { recursive: true, force: true }) }
    })

    it('allows an owner to audit unresolved cleanup without claiming a process stopped', () => {
        const f = fixture()
        try {
            f.store.rooms.reserveRoomTermination('default', f.room.id, 1, f.input, [f.target])
            f.store.rooms.setTerminationTargetState('default', f.room.id, f.target.member_id, 'blocked', 'tmux-identity-changed')
            const event = f.store.rooms.acceptUnconfirmedTermination('default', f.room.id,
                f.target.member_id, 1, uuid(), 'ACCEPT UNCONFIRMED CLEANUP')
            expect(event.payload.processStopped).toBe(false)
            expect(() => f.store.rooms.reconfirmTerminationTarget('default', f.room.id, f.target.member_id,
                1, event.commandId!, 'RECONFIRM STOP ROOM AGENT', f.target)).toThrow('another action')
            f.store.rooms.finalizeTerminationAfterInventory('default', f.room.id, 1)
            expect(f.store.rooms.getSnapshot('default', f.room.id).room.lifecycleState).toBe('closed')
            const completed = f.store.rooms.listEvents('default', f.room.id, 0, 100).events.find(item => item.kind === 'room_termination_completed')
            expect(completed?.payload).toMatchObject({ unresolvedTargets: 1, allProcessesConfirmedStopped: false })
        } finally { f.store.close(); rmSync(f.dir, { recursive: true, force: true }) }
    })

    it('round-trips an empty legacy v9 to v8 and back, but a job forbids downgrade', () => {
        const f = fixture()
        try {
            f.store.close()
            const db = new Database(f.path)
            db.exec('DROP TABLE room_reach_limit_signals; UPDATE room_schema_meta SET version=9 WHERE singleton=1')
            expect(db.query('SELECT version FROM room_schema_meta').get()).toEqual({ version: 9 })
            expect(db.query('SELECT COUNT(*) count FROM room_termination_jobs').get()).toEqual({ count: 0 })
            downgradeUnusedRoomTermination(db)
            db.close()
            const reopened = new Store(f.path)
            expect(reopened.rooms.getSnapshot('default', f.room.id).room.id).toBe(f.room.id)
            const backups = readdirSync(join(f.dir, 'pre-room-v9-backups'))
            expect(backups.length).toBeGreaterThan(0)
            reopened.rooms.reserveRoomTermination('default', f.room.id, 1, f.input, [f.target])
            reopened.close()
            const after = new Database(f.path)
            expect(after.query('SELECT COUNT(*) count FROM room_termination_jobs').get()).toEqual({ count: 1 })
            // Exercise the reviewed v9 downgrade guard itself, after the new
            // v10 table and schema tag have been removed from this fixture.
            after.exec('DROP TABLE room_reach_limit_signals; UPDATE room_schema_meta SET version=9 WHERE singleton=1')
            expect(() => downgradeUnusedRoomTermination(after)).toThrow('forward repair only')
            after.close()
        } finally { rmSync(f.dir, { recursive: true, force: true }) }
    })

    it('repairs an old Manager origin only when an exact owned-tab record exists', () => {
        const f = fixture()
        try {
            f.store.close()
            const old = new Database(f.path)
            old.exec('DROP TABLE room_reach_limit_signals; UPDATE room_schema_meta SET version=9 WHERE singleton=1')
            old.prepare("UPDATE room_members SET origin='attached' WHERE id=?").run(f.room.managerMemberId)
            downgradeUnusedRoomTermination(old)
            old.close()
            const upgraded = new Store(f.path)
            expect(upgraded.rooms.terminationCandidates('default', f.room.id, 1).map(item => item.memberId))
                .toEqual([f.room.managerMemberId])
            expect(upgraded.rooms.getSnapshot('default', f.room.id).members.find(item => item.id === f.external.id)?.origin)
                .toBe('attached')
            upgraded.close()
        } finally { rmSync(f.dir, { recursive: true, force: true }) }
    })

    it('refuses to close a Room when an owned Manager or worker lacks exact provenance', () => {
        const f = fixture()
        try {
            const db = new Database(f.path)
            db.prepare('DELETE FROM room_owned_tabs WHERE member_id=?').run(f.room.managerMemberId)
            expect(() => f.store.rooms.terminationCandidates('default', f.room.id, 1))
                .toThrow('ownership is incomplete')
            expect(f.store.rooms.getSnapshot('default', f.room.id).room.lifecycleState).toBe('active')
            db.close()
        } finally { f.store.close(); rmSync(f.dir, { recursive: true, force: true }) }
    })

    it('blocks both delete paths while a worker ensure can still return', () => {
        const f = fixture()
        try {
            const worker = f.store.rooms.reserveOwnedWorker('default', f.room.id, 1, {
                commandId: uuid(), displayName: 'Room Worker', role: 'Tester', provider: 'codex',
                permissionMode: 'read-only', trustWorkspace: true
            }, f.dir).worker
            const candidates = f.store.rooms.terminationCandidates('default', f.room.id, 1)
            const targets = candidates.map(row => row.memberId === f.target.member_id ? f.target : ({
                kind: row.kind, room_id: f.room.id, member_id: row.memberId,
                integration_key: row.integrationKey, generation: row.generation,
                control_epoch: row.controlEpoch, instance_id: 'test-instance', state: 'never-created',
                tab_id: null, observer_present: false
            } satisfies RoomTerminationTarget))
            const room = f.store.rooms.getSnapshot('default', f.room.id).room
            const input = { ...f.input, expectedRosterVersion: room.rosterVersion,
                expectedDecisionGeneration: room.decisionGeneration, targetDigest: terminationTargetDigest(targets) }
            expect(() => f.store.rooms.reserveRoomTermination('default', f.room.id, 1, input, targets))
                .toThrow('unresolved')
            expect(f.store.rooms.getSnapshot('default', f.room.id).room.lifecycleState).toBe('active')
            expect(() => f.store.rooms.deleteRoom('default', f.room.id, 1,
                { commandId: uuid(), confirmation: f.room.name })).toThrow('unfinished')
            expect(f.store.rooms.getOwnedWorker('default', f.room.id, worker.member.id)?.cleanupState)
                .toBe('provisioning')
        } finally { f.store.close(); rmSync(f.dir, { recursive: true, force: true }) }
    })

    it('retains worker prepare and launch fences across a Hub restart', () => {
        const f = fixture()
        try {
            const worker = f.store.rooms.reserveOwnedWorker('default', f.room.id, 1, {
                commandId: uuid(), displayName: 'Room Worker', role: 'Tester', provider: 'codex',
                permissionMode: 'read-only', trustWorkspace: true
            }, f.dir).worker
            f.store.close()
            let reopened = new Store(f.path)
            expect(reopened.rooms.getOwnedWorker('default', f.room.id, worker.member.id)?.cleanupState).toBe('provisioning')
            expect(() => reopened.rooms.deleteRoom('default', f.room.id, 1,
                { commandId: uuid(), confirmation: f.room.name })).toThrow('unfinished')
            reopened.rooms.bindOwnedWorkerProvisioningTab('default', f.room.id, worker.member.id, 'tab-aaaaaaaaaaaa')
            reopened.close()
            reopened = new Store(f.path)
            expect(reopened.rooms.getOwnedWorker('default', f.room.id, worker.member.id)?.tabId).toBe('tab-aaaaaaaaaaaa')
            expect(() => reopened.rooms.deleteRoom('default', f.room.id, 1,
                { commandId: uuid(), confirmation: f.room.name })).toThrow('unfinished')
            reopened.rooms.completeOwnedWorkerProvisioning('default', f.room.id, worker.member.id, 'tab-aaaaaaaaaaaa')
            expect(reopened.rooms.getOwnedWorker('default', f.room.id, worker.member.id)?.cleanupState).toBe('active')
            reopened.close()
        } finally { rmSync(f.dir, { recursive: true, force: true }) }
    })

    it('retains a Manager launch reservation and uncertain reply across a Hub restart', () => {
        const f = fixture()
        try {
            const commandId = uuid()
            f.store.rooms.reserveManagerLaunch('default', f.room.id, 1, commandId, 'start')
            f.store.close()
            let reopened = new Store(f.path)
            expect(() => reopened.rooms.deleteRoom('default', f.room.id, 1,
                { commandId: uuid(), confirmation: f.room.name })).toThrow('unresolved')
            reopened.rooms.finishManagerLaunch('default', f.room.id, commandId, 'unknown')
            reopened.close()
            reopened = new Store(f.path)
            expect(() => reopened.rooms.deleteRoom('default', f.room.id, 1,
                { commandId: uuid(), confirmation: f.room.name })).toThrow('unresolved')
            expect(reopened.rooms.getSnapshot('default', f.room.id).room.lifecycleState).toBe('active')
            reopened.close()
        } finally { rmSync(f.dir, { recursive: true, force: true }) }
    })

    it('keeps a multi-target job blocked after another target succeeds', () => {
        const f = fixture()
        try {
            const worker = f.store.rooms.reserveOwnedWorker('default', f.room.id, 1, {
                commandId: uuid(), displayName: 'Room Worker', role: 'Tester', provider: 'codex',
                permissionMode: 'read-only', trustWorkspace: true
            }, f.dir).worker
            f.store.rooms.bindOwnedWorkerProvisioningTab('default', f.room.id, worker.member.id, 'tab-aaaaaaaaaaaa')
            f.store.rooms.completeOwnedWorkerProvisioning('default', f.room.id, worker.member.id, 'tab-aaaaaaaaaaaa')
            const targets = f.store.rooms.terminationCandidates('default', f.room.id, 1).map(row =>
                row.memberId === f.target.member_id ? f.target : ({
                    kind: row.kind, room_id: f.room.id, member_id: row.memberId, integration_key: row.integrationKey,
                    generation: row.generation, control_epoch: row.controlEpoch, instance_id: 'test-instance',
                    state: 'no-session', tab_id: row.tabId, tmux_session: 'wt-owned', observer_present: false
                } satisfies RoomTerminationTarget))
            const room = f.store.rooms.getSnapshot('default', f.room.id).room
            f.store.rooms.reserveRoomTermination('default', f.room.id, 1, {
                ...f.input, expectedRosterVersion: room.rosterVersion,
                expectedDecisionGeneration: room.decisionGeneration, targetDigest: terminationTargetDigest(targets)
            }, targets)
            f.store.rooms.setTerminationTargetState('default', f.room.id, worker.member.id, 'blocked', 'tmux-identity-changed')
            f.store.rooms.setTerminationTargetState('default', f.room.id, f.target.member_id, 'stopped')
            expect(f.store.rooms.getTerminationJob('default', f.room.id, 1)?.state).toBe('blocked')
            expect(f.store.rooms.getSnapshot('default', f.room.id).room.lifecycleState).toBe('deleting')
        } finally { f.store.close(); rmSync(f.dir, { recursive: true, force: true }) }
    })

    it('replays only the same owner reconfirmation command and identity digest', () => {
        const f = fixture()
        try {
            f.store.rooms.reserveRoomTermination('default', f.room.id, 1, f.input, [f.target])
            f.store.rooms.setTerminationTargetState('default', f.room.id, f.target.member_id,
                'reconfirmation-required', 'agent-identity-changed')
            const fresh = { ...f.target, foreground_pid: 1234, foreground_name: 'codex',
                foreground_start: 'new-start' }
            const command = uuid(), digest = terminationTargetDigest([fresh])
            f.store.rooms.reconfirmTerminationTarget('default', f.room.id, f.target.member_id,
                1, command, 'RECONFIRM STOP ROOM AGENT', fresh)
            expect(f.store.rooms.replayedTerminationReconfirmation('default', f.room.id,
                f.target.member_id, 1, command, digest)).toBe(true)
            expect(() => f.store.rooms.replayedTerminationReconfirmation('default', f.room.id,
                f.target.member_id, 1, command, 'changed')).toThrow('another action')
            expect(() => f.store.rooms.replayedTerminationReconfirmation('default', f.room.id,
                f.target.member_id, 2, command, digest)).toThrow()
        } finally { f.store.close(); rmSync(f.dir, { recursive: true, force: true }) }
    })

    it('fails closed if an interrupted v9 downgrade leaves only one termination table', () => {
        const f = fixture()
        try {
            f.store.close()
            const db = new Database(f.path)
            db.exec('DROP TABLE room_reach_limit_signals; UPDATE room_schema_meta SET version=9 WHERE singleton=1')
            downgradeUnusedRoomTermination(db)
            db.exec('DROP TABLE room_termination_targets')
            db.close()
            expect(() => new Store(f.path)).toThrow('schema is incomplete')
            const after = new Database(f.path, { readonly: true })
            expect(after.query('SELECT version FROM room_schema_meta').get()).toEqual({ version: 8 })
            after.close()
        } finally { rmSync(f.dir, { recursive: true, force: true }) }
    })
})
