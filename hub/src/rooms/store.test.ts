import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Database } from 'bun:sqlite'
import { Store } from '../store'
import { RoomConflictError } from './errors'

const dirs: string[] = []
afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** Build a pre-native fixture, not a production rollback. Merely lowering
 * the version on schema13 leaves incompatible archive tables behind. */
function removePostV9FixtureTables(db: Database) {
    const tables = ['room_message_readers', 'room_purge_jobs', 'room_native_inputs', 'room_native_boot_recoveries',
        'room_native_member_operations', 'room_native_task_reservations',
        'room_native_agent_profiles', 'room_native_manager_leases', 'room_native_delegation_policies',
        'room_reach_limit_signals']
    for (const table of tables) {
        expect(db.query(`SELECT count(*) n FROM ${table}`).get()).toEqual({ n: 0 })
        db.exec(`DROP TABLE ${table}`)
    }
}

const commandId = () => crypto.randomUUID()
const capabilities = { message: 'exact', interrupt: 'exact', resume: 'exact', takeover: 'exact' } as const

function createRoom(store: Store, namespace = 'default') {
    return store.rooms.createRoom(namespace, 1, {
        commandId: commandId(), name: 'Research room', directory: '/tmp/shared', arrangement: 'Student drafts; supervisor reviews.'
    })
}

describe('room store', () => {
    it('renames only an active owned room with an idempotent exact command', () => {
        const dir = mkdtempSync(join(tmpdir(), 'agent-room-rename-'))
        dirs.push(dir)
        const store = new Store(join(dir, 'hub.db'))
        const first = createRoom(store)
        const other = createRoom(store)
        const id = commandId()
        const renamed = store.rooms.renameRoom('default', first.snapshot.room.id, 1, { commandId: id, name: 'New room name' })
        expect(renamed.snapshot.room.name).toBe('New room name')
        expect(store.rooms.renameRoom('default', first.snapshot.room.id, 1, { commandId: id, name: 'New room name' }).inserted).toBe(false)
        expect(() => store.rooms.renameRoom('default', first.snapshot.room.id, 1, { commandId: id, name: 'Different name' })).toThrow('already used')
        expect(() => store.rooms.renameRoom('default', first.snapshot.room.id, 2, { commandId: commandId(), name: 'Forbidden' })).toThrow('Only the room owner')
        expect(store.rooms.getSnapshot('default', other.snapshot.room.id).room.name).toBe('Research room')
        store.rooms.deleteRoom('default', first.snapshot.room.id, 1, { commandId: commandId(), confirmation: 'New room name' })
        expect(store.rooms.renameRoom('default', first.snapshot.room.id, 1, { commandId: id, name: 'New room name' }).inserted).toBe(false)
        expect(() => store.rooms.renameRoom('default', first.snapshot.room.id, 1, { commandId: commandId(), name: 'Archived rename' })).toThrow()
        store.close()
    })
    it('backs up v7 before v8 and leaves historical human messages untracked', () => {
        const dir = mkdtempSync(join(tmpdir(), 'agent-room-v8-migration-'))
        dirs.push(dir)
        const path = join(dir, 'hub.db')
        const first = new Store(path)
        const roomId = createRoom(first).snapshot.room.id
        const source = first.rooms.postHumanMessage('default', roomId, 1, { commandId: commandId(), text: 'Historical', recipientIds: [] }).event
        first.close()
        const v7 = new Database(path)
        removePostV9FixtureTables(v7)
        v7.exec('DROP TABLE room_message_processing; UPDATE room_schema_meta SET version=7 WHERE singleton=1')
        v7.prepare('UPDATE room_events SET payload_json=? WHERE id=?').run(JSON.stringify({ text: 'Historical', imageIds: [] }), source.id)
        v7.close()
        const migrated = new Store(path)
        expect(migrated.rooms.listEvents('default', roomId, 0, 100).events.find(event => event.id === source.id)?.payload.processingStatus).toBeUndefined()
        expect(() => migrated.rooms.updateProcessingFromOwner('default', roomId, 1, {
            commandId: commandId(), eventId: source.id, expectedVersion: 1, state: 'queued', reason: 'old'
        })).toThrow('predates processing tracking')
        migrated.close()
        const backupDir = join(dir, 'pre-room-v8-backups', readdirSync(join(dir, 'pre-room-v8-backups'))[0]!)
        const manifest = JSON.parse(readFileSync(join(backupDir, 'manifest.json'), 'utf8')) as { roomSchemaVersion: number; files: Array<{ sha256: string }> }
        const backupPath = join(backupDir, 'hapi.db')
        const backup = new Database(backupPath, { readonly: true })
        expect(backup.query('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' })
        expect(backup.query('SELECT version FROM room_schema_meta').get()).toEqual({ version: 7 })
        expect(manifest.roomSchemaVersion).toBe(7)
        expect(createHash('sha256').update(readFileSync(backupPath)).digest('hex')).toBe(manifest.files[0]?.sha256)
        backup.close()
    })

    it('tracks a human message by UUID with CAS, idempotency, archive freeze and restart persistence', () => {
        const dir = mkdtempSync(join(tmpdir(), 'agent-room-processing-'))
        dirs.push(dir)
        const path = join(dir, 'hub.db')
        const store = new Store(path)
        const roomId = createRoom(store).snapshot.room.id
        const worker = store.rooms.addMember('default', roomId, 1, {
            commandId: commandId(), kind: 'worker', displayName: 'Reader', role: 'Read', provider: 'codex',
            machineId: 'web-terminal:tab-processing', state: 'ready', capabilities
        }).member
        const source = store.rooms.postHumanMessage('default', roomId, 1, {
            commandId: commandId(), text: '@reader inspect the image result', recipientIds: [worker.id]
        })
        expect(source.event.payload).toMatchObject({ processingStatus: 'received', processingVersion: 1 })
        expect(source.deliveries).toHaveLength(1)
        const manager = store.rooms.createManagerCredential('default', roomId)
        const workerToken = store.rooms.createWorkerCredential('default', roomId, worker.id, 1)
        const input = { commandId: commandId(), eventId: source.event.id, expectedVersion: 1, state: 'queued' as const, reason: 'Assigned once' }
        expect(() => store.rooms.updateProcessingFromWorker(workerToken.token, input)).toThrow()
        expect(() => store.rooms.updateProcessingFromOwner('default', roomId, 2, input)).toThrow()
        const queued = store.rooms.updateProcessingFromWorker(manager.token, input)
        expect(queued.inserted).toBe(true)
        expect(queued.event.recipientIds).toEqual([])
        expect(queued.event.causeEventId).toBe(source.event.id)
        expect(store.rooms.updateProcessingFromWorker(manager.token, input).event.id).toBe(queued.event.id)
        expect(() => store.rooms.updateProcessingFromOwner('default', roomId, 1, {
            ...input, commandId: commandId(), state: 'processing'
        })).toThrow('version conflict')
        const done = store.rooms.updateProcessingFromOwner('default', roomId, 1, {
            commandId: commandId(), eventId: source.event.id, expectedVersion: 2, state: 'completed', reason: 'Independently checked'
        })
        expect(done.processing.version).toBe(3)
        expect(store.rooms.updateProcessingFromWorker(manager.token, input).processing.version).toBe(2)
        store.close()
        const reopened = new Store(path)
        const updates = reopened.rooms.listEvents('default', roomId, 0, 100).events.filter(event => event.kind === 'processing_updated')
        expect(updates).toHaveLength(2)
        expect(updates.map(event => event.payload.state)).toEqual(['queued', 'completed'])
        expect(reopened.rooms.listEvents('default', roomId, 0, 100).events.filter(event => event.kind === 'message' && event.actor.kind === 'human')).toHaveLength(1)
        reopened.rooms.deleteRoom('default', roomId, 1, { commandId: commandId(), confirmation: 'Research room' })
        expect(() => reopened.rooms.updateProcessingFromOwner('default', roomId, 1, {
            commandId: commandId(), eventId: source.event.id, expectedVersion: 3, state: 'processing', reason: 'Reopen'
        })).toThrow()
        reopened.rooms.restoreRoom('default', roomId, 1, commandId())
        expect(reopened.rooms.listEvents('default', roomId, 0, 100).events.filter(event => event.kind === 'processing_updated')).toHaveLength(2)
        expect(reopened.rooms.updateProcessingFromOwner('default', roomId, 1, {
            commandId: commandId(), eventId: source.event.id, expectedVersion: 3, state: 'processing', reason: 'New evidence'
        }).processing.version).toBe(4)
        reopened.close()
    })

    it('retains v8 processing rows and audit events through an explicit v7 rollback and re-upgrade', () => {
        const dir = mkdtempSync(join(tmpdir(), 'agent-room-processing-roundtrip-'))
        dirs.push(dir)
        const path = join(dir, 'hub.db')
        const first = new Store(path)
        const roomId = createRoom(first).snapshot.room.id
        const original = first.rooms.postHumanMessage('default', roomId, 1, {
            commandId: commandId(), text: 'After v8 cutover', recipientIds: []
        }).event
        const updateId = commandId()
        const updated = first.rooms.updateProcessingFromOwner('default', roomId, 1, {
            commandId: updateId, eventId: original.id, expectedVersion: 1,
            state: 'processing', reason: 'In progress'
        }).event
        first.close()
        const oldSchema = new Database(path)
        removePostV9FixtureTables(oldSchema)
        oldSchema.exec('UPDATE room_schema_meta SET version=7 WHERE singleton=1')
        oldSchema.close()
        const upgraded = new Store(path)
        const events = upgraded.rooms.listEvents('default', roomId, 0, 100).events
        expect(events.find(event => event.id === original.id)?.payload.processingStatus).toBe('received')
        expect(events.find(event => event.id === updated.id)?.causeEventId).toBe(original.id)
        expect(upgraded.rooms.updateProcessingFromOwner('default', roomId, 1, {
            commandId: updateId, eventId: original.id, expectedVersion: 1,
            state: 'processing', reason: 'In progress'
        }).event.id).toBe(updated.id)
        expect(upgraded.rooms.updateProcessingFromOwner('default', roomId, 1, {
            commandId: commandId(), eventId: original.id, expectedVersion: 2,
            state: 'completed', reason: 'Verified'
        }).processing.version).toBe(3)
        upgraded.close()
    })

    it('rejects a residual processing table with a changed CHECK or index during re-upgrade', () => {
        for (const malformed of ['table', 'index']) {
            const dir = mkdtempSync(join(tmpdir(), 'agent-room-processing-schema-'))
            dirs.push(dir)
            const path = join(dir, 'hub.db')
            const first = new Store(path)
            first.close()
            const old = new Database(path)
            removePostV9FixtureTables(old)
            old.exec('UPDATE room_schema_meta SET version=7 WHERE singleton=1')
            if (malformed === 'table') {
                old.exec(`DROP TABLE room_message_processing;
                    CREATE TABLE room_message_processing (event_id TEXT PRIMARY KEY, room_id TEXT NOT NULL, state TEXT)`)
            } else {
                old.exec(`DROP INDEX idx_room_message_processing_room;
                    CREATE INDEX idx_room_message_processing_room ON room_message_processing(room_id)`)
            }
            old.close()
            expect(() => new Store(path)).toThrow(`Existing room processing ${malformed}`)
            const check = new Database(path, { readonly: true })
            expect(check.query('SELECT version FROM room_schema_meta').get()).toEqual({ version: 7 })
            check.close()
        }
    })

    it('allows exactly one of two connections to claim the same processing version', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'agent-room-processing-race-'))
        dirs.push(dir)
        const path = join(dir, 'hub.db')
        const first = new Store(path), second = new Store(path)
        const roomId = createRoom(first).snapshot.room.id
        const source = first.rooms.postHumanMessage('default', roomId, 1, {
            commandId: commandId(), text: 'Please inspect', recipientIds: []
        }).event
        const input = { eventId: source.id, expectedVersion: 1, state: 'processing' as const, reason: 'Claimed' }
        const results = await Promise.allSettled([
            Promise.resolve().then(() => first.rooms.updateProcessingFromOwner('default', roomId, 1, { ...input, commandId: commandId() })),
            Promise.resolve().then(() => second.rooms.updateProcessingFromOwner('default', roomId, 1, { ...input, commandId: commandId() }))
        ])
        expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1)
        expect(results.filter(result => result.status === 'rejected')).toHaveLength(1)
        expect(first.rooms.listEvents('default', roomId, 0, 100).events.filter(event => event.kind === 'processing_updated')).toHaveLength(1)
        first.close()
        second.close()
    })
    it('backs up a v6-shaped database before v7 native prompts without losing C/D/image tables', () => {
        const dir = mkdtempSync(join(tmpdir(), 'agent-room-v7-migration-'))
        dirs.push(dir)
        const path = join(dir, 'hub.db')
        const first = new Store(path)
        const roomId = createRoom(first).snapshot.room.id
        first.close()
        const old = new Database(path)
        removePostV9FixtureTables(old)
        old.exec(`DROP TABLE room_message_processing; DROP TABLE room_native_prompts;
            DROP TABLE room_codex_questions;
            DROP TABLE room_codex_submissions;
            DROP TABLE room_codex_bindings;
            DROP TABLE room_codex_enrollments;
            UPDATE room_schema_meta SET version=6 WHERE singleton=1;`)
        old.close()
        const migrated = new Store(path)
        expect(migrated.rooms.getSnapshot('default', roomId).room.id).toBe(roomId)
        migrated.close()
        const backupDirs = readdirSync(join(dir, 'pre-room-v7-backups'))
        expect(backupDirs).toHaveLength(1)
        const backupDir = join(dir, 'pre-room-v7-backups', backupDirs[0]!)
        const manifest = JSON.parse(readFileSync(join(backupDir, 'manifest.json'), 'utf8')) as { roomSchemaVersion: number; files: Array<{ sha256: string }> }
        const backup = new Database(join(backupDir, 'hapi.db'), { readonly: true })
        expect(manifest.roomSchemaVersion).toBe(6)
        expect(backup.query('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' })
        expect(backup.query('SELECT version FROM room_schema_meta').get()).toEqual({ version: 6 })
        expect(createHash('sha256').update(readFileSync(join(backupDir, 'hapi.db'))).digest('hex')).toBe(manifest.files[0]?.sha256)
        backup.close()
        const current = new Database(path, { readonly: true })
        expect(current.query('SELECT version FROM room_schema_meta').get()).toEqual({ version: 14 })
        for (const table of ['room_terminal_control_leases', 'room_images', 'room_native_prompts', 'room_codex_questions']) {
            expect(current.query("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(table)).toBeTruthy()
        }
        expect((current.query('PRAGMA table_info(room_codex_questions)').all() as Array<{ name: string }>).map(item => item.name)).toContain('owner_answerable')
        current.close()
    })
    it('archives without removing members, terminals, history or control leases; restores without replaying deliveries', () => {
        const store = new Store(':memory:')
        const room = createRoom(store)
        const roomId = room.snapshot.room.id
        const worker = store.rooms.addMember('default', roomId, 1, {
            commandId: commandId(), kind: 'worker', displayName: 'Reader', role: 'Read', provider: 'codex',
            machineId: 'web-terminal:tab-aaaaaaaaaaaa', state: 'ready', capabilities
        }).member
        const message = store.rooms.postHumanMessage('default', roomId, 1, {
            commandId: commandId(), text: '@reader Please read.', recipientIds: [worker.id]
        })
        const leaseId = commandId()
        expect(store.rooms.reserveTerminalControl({ tabId: 'tab-aaaaaaaaaaaa', roomId, memberId: worker.id,
            epoch: worker.controlEpoch, leaseId, holder: 'Owner', expiresAt: Date.now() + 30_000 })).toBe(true)
        const deleteId = commandId()
        expect(() => store.rooms.deleteRoom('default', roomId, 2, { commandId: deleteId, confirmation: 'Research room' })).toThrow()
        expect(() => store.rooms.deleteRoom('default', roomId, 1, { commandId: deleteId, confirmation: 'Wrong name' })).toThrow()
        const deleted = store.rooms.deleteRoom('default', roomId, 1, { commandId: deleteId, confirmation: 'Research room' })
        expect(deleted.inserted).toBe(true)
        expect(deleted.affectedTabs).toEqual(['tab-aaaaaaaaaaaa'])
        expect(store.rooms.deleteRoom('default', roomId, 1, { commandId: deleteId, confirmation: 'Research room' }).inserted).toBe(false)
        expect(() => store.rooms.deleteRoom('default', roomId, 1, { commandId: commandId(), confirmation: 'Research room' })).toThrow(RoomConflictError)
        expect(store.rooms.listRooms('default')).toHaveLength(0)
        expect(store.rooms.listManagerRooms().some(room => room.roomId === roomId)).toBe(false)
        expect(store.rooms.listDeletedRooms('default', 1)).toHaveLength(1)
        expect(store.rooms.listDeletedRooms('default', 2)).toHaveLength(0)
        expect(store.rooms.getSnapshot('default', roomId).members.some(member => member.id === worker.id)).toBe(true)
        expect(store.rooms.getDeliveryById(message.deliveries[0]!.id)?.state).toBe('canceled')
        expect(store.rooms.listEvents('default', roomId, 0, 100).events.find(event =>
            event.kind === 'delivery_updated' && event.payload.deliveryId === message.deliveries[0]!.id)?.payload.state).toBe('canceled')
        expect(store.rooms.terminalControlRecord('tab-aaaaaaaaaaaa')?.state).toBe('needs_confirmation')
        expect(store.rooms.reserveTerminalControl({ tabId: 'tab-cccccccccccc', roomId, memberId: worker.id,
            epoch: worker.controlEpoch, leaseId: commandId(), holder: 'Other', expiresAt: Date.now() + 30_000 })).toBe(false)
        expect(store.rooms.claimNextDelivery()).toBeNull()
        expect(() => store.rooms.postHumanMessage('default', roomId, 1, { commandId: commandId(), text: 'Blocked', recipientIds: [] })).toThrow(RoomConflictError)
        const restoreId = commandId()
        expect(() => store.rooms.restoreRoom('default', roomId, 2, restoreId)).toThrow()
        expect(store.rooms.restoreRoom('default', roomId, 1, restoreId).inserted).toBe(true)
        expect(store.rooms.restoreRoom('default', roomId, 1, restoreId).inserted).toBe(false)
        expect(store.rooms.listManagerRooms().some(room => room.roomId === roomId)).toBe(true)
        expect(() => store.rooms.restoreRoom('default', roomId, 1, commandId())).toThrow(RoomConflictError)
        expect(store.rooms.claimNextDelivery()).toBeNull()
        expect(store.rooms.listEvents('default', roomId, 0, 100).events.map(event => event.kind)).toContain('room_deleted')
        expect(store.rooms.listEvents('default', roomId, 0, 100).events.map(event => event.kind)).toContain('room_restored')
        store.close()
    })

    it('marks a claimed delivery uncertain when deletion races with native submission', () => {
        const store = new Store(':memory:')
        const roomId = createRoom(store).snapshot.room.id
        const worker = store.rooms.addMember('default', roomId, 1, {
            commandId: commandId(), kind: 'worker', displayName: 'Reader', role: 'Read', provider: 'codex',
            machineId: 'web-terminal:tab-bbbbbbbbbbbb', state: 'ready', capabilities
        }).member
        store.rooms.postHumanMessage('default', roomId, 1, { commandId: commandId(), text: '@reader Work', recipientIds: [worker.id] })
        const claimed = store.rooms.claimNextDelivery()!
        store.rooms.deleteRoom('default', roomId, 1, { commandId: commandId(), confirmation: 'Research room' })
        expect(store.rooms.getDeliveryById(claimed.id)?.state).toBe('unknown')
        expect(store.rooms.listEvents('default', roomId, 0, 100).events.find(event =>
            event.kind === 'delivery_updated' && event.payload.deliveryId === claimed.id)?.payload.state).toBe('unknown')
        expect(() => store.rooms.markDeliveryAccepted(claimed.id, claimed.attemptId!, 'late receipt')).toThrow(RoomConflictError)
        expect(store.rooms.claimNextDelivery()).toBeNull()
        store.close()
    })

    it('creates the room, manager, first revision, and event atomically and idempotently', () => {
        const store = new Store(':memory:')
        const request = { commandId: commandId(), name: 'Research', directory: '/tmp/research', arrangement: 'Draft then review.' }
        const first = store.rooms.createRoom('alpha', 7, request)
        const retry = store.rooms.createRoom('alpha', 7, request)

        expect(first.inserted).toBe(true)
        expect(first.snapshot.room.eventSeq).toBe(1)
        expect(first.snapshot.room.arrangementRevision).toBe(1)
        expect(first.snapshot.members).toHaveLength(1)
        expect(first.snapshot.members[0]?.provider).toBe('system')
        expect(retry.inserted).toBe(false)
        expect(retry.event.id).toBe(first.event.id)
        expect(store.rooms.listEvents('alpha', first.snapshot.room.id, 0, 20).events).toHaveLength(1)
        store.close()
    })

    it('persists direct deliveries only for explicit enrolled recipients and deduplicates retries', () => {
        const store = new Store(':memory:')
        const room = createRoom(store)
        const worker = store.rooms.addMember('default', room.snapshot.room.id, 1, {
            commandId: commandId(), kind: 'worker', displayName: 'Student', role: 'Draft', provider: 'codex',
            sessionId: 'codex-1', machineId: 'mac', state: 'ready', capabilities
        }).member
        const direct = { commandId: commandId(), text: '@student Please draft it.', recipientIds: [worker.id] }
        const first = store.rooms.postHumanMessage('default', room.snapshot.room.id, 1, direct)
        const retry = store.rooms.postHumanMessage('default', room.snapshot.room.id, 1, direct)
        const managerOnly = store.rooms.postHumanMessage('default', room.snapshot.room.id, 1, {
            commandId: commandId(), text: 'Coordinate the next step.', recipientIds: []
        })

        expect(first.deliveries).toHaveLength(1)
        expect(first.deliveries[0]?.state).toBe('pending')
        expect(retry.inserted).toBe(false)
        expect(retry.deliveries[0]?.id).toBe(first.deliveries[0]?.id)
        expect(managerOnly.deliveries).toHaveLength(0)
        store.close()
    })

    it('rejects stale instruction revisions and prevents one native session joining two rooms', () => {
        const store = new Store(':memory:')
        const first = createRoom(store)
        const second = store.rooms.createRoom('default', 1, {
            commandId: commandId(), name: 'Other', directory: '/tmp/shared', arrangement: 'Other work.'
        })
        store.rooms.amendArrangement('default', first.snapshot.room.id, 1, {
            commandId: commandId(), expectedRevision: 1, arrangement: 'Updated.'
        })
        expect(() => store.rooms.amendArrangement('default', first.snapshot.room.id, 1, {
            commandId: commandId(), expectedRevision: 1, arrangement: 'Stale.'
        })).toThrow(RoomConflictError)
        store.rooms.addMember('default', first.snapshot.room.id, 1, {
            commandId: commandId(), kind: 'worker', displayName: 'Student', role: 'Draft', provider: 'claude',
            sessionId: 'native-same', state: 'ready', capabilities
        })
        expect(() => store.rooms.addMember('default', second.snapshot.room.id, 1, {
            commandId: commandId(), kind: 'worker', displayName: 'Duplicate', role: 'Review', provider: 'claude',
            sessionId: 'native-same', state: 'ready', capabilities
        })).toThrow(RoomConflictError)
        store.close()
    })

    it('removes a manually added coworker without deleting its external agent', () => {
        const store = new Store(':memory:')
        const room = createRoom(store)
        const member = store.rooms.addMember('default', room.snapshot.room.id, 1, {
            commandId: commandId(), kind: 'worker', displayName: 'Terminal agent', role: 'Web Terminal', provider: 'codex',
            sessionId: null, machineId: 'web-terminal:tab-one', state: 'ready', capabilities
        }).member
        const removed = store.rooms.removeMember('default', room.snapshot.room.id, member.id, 1, { commandId: commandId() })
        expect(removed.member.state).toBe('removed')
        expect(store.rooms.getSnapshot('default', room.snapshot.room.id).members.map(item => item.id)).not.toContain(member.id)
        store.close()
    })

    it('cleans up a Claude binding left by an older release when reopening the database', () => {
        const dir = mkdtempSync(join(tmpdir(), 'agent-room-stale-claude-'))
        dirs.push(dir)
        const path = join(dir, 'hub.db')
        const first = new Store(path)
        const room = createRoom(first)
        const member = first.rooms.addMember('default', room.snapshot.room.id, 1, {
            commandId: commandId(), kind: 'worker', displayName: 'Claude probe', role: 'Probe', provider: 'claude',
            sessionId: null, machineId: 'web-terminal:probe', state: 'ready', capabilities
        }).member
        first.rooms.bindClaudeSession(room.snapshot.room.id, member.id, {
            sessionId: 'claude-probe', paneId: '%7', socket: 'web-terminal', controlEpoch: member.controlEpoch
        })
        first.close()

        const raw = new Database(path)
        raw.prepare("UPDATE room_members SET state='removed' WHERE id=?").run(member.id)
        raw.close()

        const reopened = new Store(path)
        expect(reopened.rooms.claudeNativeStates(room.snapshot.room.id).has(member.id)).toBe(false)
        reopened.close()
        const verified = new Database(path, { readonly: true })
        expect((verified.prepare('SELECT count(*) AS count FROM room_claude_bindings WHERE member_id=?').get(member.id) as { count: number }).count).toBe(0)
        verified.close()
    })

    it('moves a crash-interrupted sending delivery to unknown without replaying it', () => {
        const dir = mkdtempSync(join(tmpdir(), 'agent-room-store-'))
        dirs.push(dir)
        const path = join(dir, 'hub.db')
        const firstStore = new Store(path)
        const room = createRoom(firstStore)
        const worker = firstStore.rooms.addMember('default', room.snapshot.room.id, 1, {
            commandId: commandId(), kind: 'worker', displayName: 'Student', role: 'Draft', provider: 'codex',
            sessionId: 'codex-crash', state: 'ready', capabilities
        }).member
        firstStore.rooms.postHumanMessage('default', room.snapshot.room.id, 1, {
            commandId: commandId(), text: '@student Start', recipientIds: [worker.id]
        })
        const sending = firstStore.rooms.claimNextDelivery()
        expect(sending?.state).toBe('sending')
        firstStore.close()

        const reopened = new Store(path)
        const snapshot = reopened.rooms.getSnapshot('default', room.snapshot.room.id)
        expect(snapshot.pendingDeliveries).toHaveLength(1)
        expect(snapshot.pendingDeliveries[0]?.state).toBe('unknown')
        expect(reopened.rooms.claimNextDelivery()).toBeNull()
        reopened.close()
    })

    it('human takeover advances the control epoch and cancels unsent work', () => {
        const store = new Store(':memory:')
        const room = createRoom(store)
        const worker = store.rooms.addMember('default', room.snapshot.room.id, 1, {
            commandId: commandId(), kind: 'worker', displayName: 'Reviewer', role: 'Review', provider: 'claude',
            sessionId: 'claude-1', state: 'ready', capabilities
        }).member
        const message = store.rooms.postHumanMessage('default', room.snapshot.room.id, 1, {
            commandId: commandId(), text: '@reviewer Review', recipientIds: [worker.id]
        })
        const control = store.rooms.controlMember('default', room.snapshot.room.id, worker.id, 1, {
            commandId: commandId(), expectedControlEpoch: 0, action: 'takeover'
        })
        expect(control.member.automationHeld).toBe(true)
        expect(control.member.controlEpoch).toBe(1)
        expect(store.rooms.listDeliveriesForEvent(message.event.id)[0]?.state).toBe('canceled')
        expect(store.rooms.claimNextDelivery()).toBeNull()
        store.close()
    })

    it('keeps unread cursors durable while explicit history reads leave them unchanged', () => {
        const dir = mkdtempSync(join(tmpdir(), 'agent-room-unread-'))
        dirs.push(dir)
        const path = join(dir, 'hub.db')
        const store = new Store(path)
        const room = createRoom(store)
        const roomId = room.snapshot.room.id
        const worker = store.rooms.addMember('default', roomId, 1, {
            commandId: commandId(), kind: 'worker', displayName: 'Reader', role: 'Read', provider: 'codex',
            machineId: 'web-terminal:reader', state: 'ready', capabilities
        }).member
        const first = store.rooms.postHumanMessage('default', roomId, 1, { commandId: commandId(), text: 'first', recipientIds: [] })
        const second = store.rooms.postHumanMessage('default', roomId, 1, { commandId: commandId(), text: 'second', recipientIds: [] })
        expect(store.rooms.readUnreadForLocalWorker(roomId, worker.id, 1).events.map(event => event.id)).toEqual([first.event.id])
        expect(store.rooms.readForLocalWorker(roomId, worker.id, 0, 100).events.map(event => event.id)).toContain(room.event.id)
        store.close()

        const reopened = new Store(path)
        expect(reopened.rooms.readUnreadForLocalWorker(roomId, worker.id, 100).events.map(event => event.id)).toEqual([second.event.id])
        expect(reopened.rooms.readUnreadForLocalWorker(roomId, worker.id, 100).events).toEqual([])
        reopened.close()
    })

    it('skips accepted delivery receipts before applying the unread page limit', () => {
        const store = new Store(':memory:')
        const room = createRoom(store)
        const roomId = room.snapshot.room.id
        const worker = store.rooms.addMember('default', roomId, 1, {
            commandId: commandId(), kind: 'worker', displayName: 'Reader', role: 'Read', provider: 'codex',
            machineId: 'web-terminal:reader', state: 'ready', capabilities
        }).member
        const first = store.rooms.postHumanMessage('default', roomId, 1, { commandId: commandId(), text: '@reader First', recipientIds: [worker.id] })
        const sending = store.rooms.claimNextDelivery()!
        store.rooms.markDeliveryAccepted(sending.id, sending.attemptId!, 'ok')
        const second = store.rooms.postHumanMessage('default', roomId, 1, { commandId: commandId(), text: '@reader Second', recipientIds: [worker.id] })
        expect(store.rooms.readUnreadForLocalWorker(roomId, worker.id, 1).events.map(event => event.id)).toEqual([first.event.id])
        expect(store.rooms.readUnreadForLocalWorker(roomId, worker.id, 1).events.map(event => event.id)).toEqual([second.event.id])
        expect(store.rooms.readUnreadForLocalWorker(roomId, worker.id, 1).events).toEqual([])
        store.close()
    })

    it('migrates a v1 room database without replaying pre-upgrade history as unread', () => {
        const dir = mkdtempSync(join(tmpdir(), 'agent-room-migration-'))
        dirs.push(dir)
        const path = join(dir, 'Application Support', 'hub.db')
        const initial = new Store(path)
        const room = createRoom(initial)
        const roomId = room.snapshot.room.id
        const worker = initial.rooms.addMember('default', roomId, 1, {
            commandId: commandId(), kind: 'worker', displayName: 'Reader', role: 'Read', provider: 'codex',
            machineId: 'web-terminal:reader', state: 'ready', capabilities
        }).member
        initial.close()
        const old = new Database(path)
        removePostV9FixtureTables(old)
        old.exec(`DROP TABLE room_message_processing; DROP TABLE room_images; DROP TABLE room_terminal_control_leases; DROP TABLE room_owned_tabs; DROP INDEX idx_room_members_active_machine;
            DROP INDEX idx_room_rooms_lifecycle; ALTER TABLE room_rooms DROP COLUMN deleted_at;
            ALTER TABLE room_members DROP COLUMN origin; ALTER TABLE room_rooms DROP COLUMN lifecycle_state;
            DROP TABLE room_member_read_state; ALTER TABLE room_rooms DROP COLUMN roster_version;
            UPDATE room_schema_meta SET version=1 WHERE singleton=1;`)
        old.close()
        const migrated = new Store(path)
        const backupDirs = readdirSync(join(dir, 'Application Support', 'pre-room-v2-backups'))
        expect(backupDirs).toHaveLength(1)
        const backupDir = join(dir, 'Application Support', 'pre-room-v2-backups', backupDirs[0]!)
        const manifest = JSON.parse(readFileSync(join(backupDir, 'manifest.json'), 'utf8')) as { files: { sha256: string }[]; roomSchemaVersion: number }
        const backupBytes = readFileSync(join(backupDir, 'hapi.db'))
        expect(manifest.roomSchemaVersion).toBe(1)
        expect(createHash('sha256').update(backupBytes).digest('hex')).toBe(manifest.files[0]?.sha256)
        const backup = new Database(join(backupDir, 'hapi.db'), { readonly: true })
        expect(backup.query('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' })
        expect(backup.query('SELECT version FROM room_schema_meta').get()).toEqual({ version: 1 })
        backup.close()
        expect(migrated.rooms.getSnapshot('default', roomId).room.rosterVersion).toBe(1)
        expect(migrated.rooms.readUnreadForLocalWorker(roomId, worker.id, 100).events).toEqual([])
        expect(migrated.rooms.readForLocalWorker(roomId, worker.id, 0, 100).events).toHaveLength(2)
        migrated.close()
    })

    it('backs up v3 before adding durable terminal control and verifies the pre-migration copy', () => {
        const dir = mkdtempSync(join(tmpdir(), 'agent-room-control-migration-'))
        dirs.push(dir)
        const path = join(dir, 'Application Support', 'hub.db')
        const initial = new Store(path)
        const room = createRoom(initial)
        initial.close()
        const old = new Database(path)
        removePostV9FixtureTables(old)
        old.exec('DROP TABLE room_message_processing; DROP TABLE room_images; DROP INDEX idx_room_rooms_lifecycle; ALTER TABLE room_rooms DROP COLUMN deleted_at; ALTER TABLE room_owned_tabs DROP COLUMN restart_command_id; ALTER TABLE room_owned_tabs DROP COLUMN restart_previous_state; DROP TABLE room_terminal_control_leases; UPDATE room_schema_meta SET version=3 WHERE singleton=1;')
        old.close()
        const migrated = new Store(path)
        expect(migrated.rooms.getSnapshot('default', room.snapshot.room.id).room.id).toBe(room.snapshot.room.id)
        const backupDirs = readdirSync(join(dir, 'Application Support', 'pre-room-v4-backups'))
        expect(backupDirs).toHaveLength(1)
        const backupDir = join(dir, 'Application Support', 'pre-room-v4-backups', backupDirs[0]!)
        const manifest = JSON.parse(readFileSync(join(backupDir, 'manifest.json'), 'utf8')) as { files: { sha256: string }[]; roomSchemaVersion: number }
        expect(manifest.roomSchemaVersion).toBe(3)
        const bytes = readFileSync(join(backupDir, 'hapi.db'))
        expect(createHash('sha256').update(bytes).digest('hex')).toBe(manifest.files[0]?.sha256)
        const backup = new Database(join(backupDir, 'hapi.db'), { readonly: true })
        expect(backup.query('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' })
        expect(backup.query('SELECT version FROM room_schema_meta').get()).toEqual({ version: 3 })
        backup.close()
        const upgraded = new Database(path, { readonly: true })
        expect(upgraded.query('SELECT version FROM room_schema_meta').get()).toEqual({ version: 14 })
        upgraded.close()
        migrated.close()
    })

    it('backs up v4 before adding soft deletion and fails closed on a future room schema', () => {
        const dir = mkdtempSync(join(tmpdir(), 'agent-room-deletion-migration-'))
        dirs.push(dir)
        const path = join(dir, 'Application Support', 'hub.db')
        const first = new Store(path)
        const roomId = createRoom(first).snapshot.room.id
        first.close()
        const old = new Database(path)
        removePostV9FixtureTables(old)
        old.exec('DROP TABLE room_message_processing; DROP TABLE room_images; DROP INDEX idx_room_rooms_lifecycle; ALTER TABLE room_rooms DROP COLUMN deleted_at; ALTER TABLE room_owned_tabs DROP COLUMN restart_command_id; ALTER TABLE room_owned_tabs DROP COLUMN restart_previous_state; UPDATE room_schema_meta SET version=4 WHERE singleton=1;')
        old.close()
        const upgraded = new Store(path)
        expect(upgraded.rooms.getSnapshot('default', roomId).room.lifecycleState).toBe('active')
        upgraded.close()
        const backups = readdirSync(join(dir, 'Application Support', 'pre-room-v5-backups'))
        expect(backups).toHaveLength(1)
        const backupPath = join(dir, 'Application Support', 'pre-room-v5-backups', backups[0]!, 'hapi.db')
        const backup = new Database(backupPath, { readonly: true })
        expect(backup.query('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' })
        expect(backup.query('SELECT version FROM room_schema_meta').get()).toEqual({ version: 4 })
        backup.close()
        const future = new Database(path)
        future.exec('UPDATE room_schema_meta SET version=99 WHERE singleton=1')
        future.close()
        expect(() => new Store(path)).toThrow('Unsupported room schema version 99')
    })

    it('checks current handles, routes one public event, and rejects stale or foreign references', () => {
        const store = new Store(':memory:')
        const room = createRoom(store)
        const roomId = room.snapshot.room.id
        const create = (name: string, tab: string) => store.rooms.addMember('default', roomId, 1, {
            commandId: commandId(), kind: 'worker', displayName: name, role: 'Work', provider: 'codex',
            machineId: `web-terminal:${tab}`, state: 'ready', capabilities
        }).member
        const sender = create('Sender', 'sender')
        const target = create('Target', 'target')
        const message = { commandId: commandId(), text: '@target please review', recipientIds: [] }
        const first = store.rooms.postLocalWorkerMessage(roomId, sender.id, message)
        const retry = store.rooms.postLocalWorkerMessage(roomId, sender.id, message)
        expect(first.event.recipientIds).toEqual([target.id])
        expect(first.deliveries).toHaveLength(1)
        expect(retry.inserted).toBe(false)
        expect(retry.event.id).toBe(first.event.id)
        const reply = store.rooms.postLocalWorkerMessage(roomId, target.id, {
            commandId: commandId(), text: '@sender reviewed', recipientIds: [], replyToEventId: first.event.id
        })
        expect(reply.event.causeEventId).toBe(first.event.id)
        expect(reply.event.recipientIds).toEqual([sender.id])
        const managerPost = store.rooms.postManagerMessage('default', roomId, {
            commandId: commandId(), text: '@target review the handoff', recipientIds: []
        })
        expect(managerPost.event.recipientIds).toEqual([target.id])
        expect(managerPost.deliveries).toHaveLength(1)
        const technical = store.rooms.postLocalWorkerMessage(roomId, sender.id, {
            commandId: commandId(), text: 'see npm @scope/pkg, @xterm/xterm, @Override, @Component, @github-user and @2x', recipientIds: []
        })
        expect(technical.event.recipientIds).toEqual([])
        expect(technical.deliveries).toEqual([])
        expect(technical.warnings).toHaveLength(4)
        const chinese = store.rooms.postLocalWorkerMessage(roomId, sender.id, {
            commandId: commandId(), text: '@target.请看 @manager请看一下', recipientIds: []
        })
        expect(chinese.event.recipientIds).toEqual([room.snapshot.room.managerMemberId, target.id])
        expect(chinese.warnings).toEqual([])
        expect(() => store.rooms.postLocalWorkerMessage(roomId, sender.id, {
            commandId: commandId(), text: '@targt please review', recipientIds: []
        })).toThrow('Unknown room member @targt')
        expect(() => store.rooms.postLocalWorkerMessage(roomId, sender.id, {
            commandId: commandId(), text: 'bad reference', recipientIds: [], replyToEventId: crypto.randomUUID()
        })).toThrow('Referenced event')
        const renamed = store.rooms.renameMember('default', roomId, target.id, 1, { commandId: commandId(), displayName: 'New Target' })
        expect(renamed.member.displayName).toBe('New Target')
        expect(() => store.rooms.postLocalWorkerMessage(roomId, sender.id, {
            commandId: commandId(), text: '@target old handle', recipientIds: []
        })).toThrow('Unknown room member @target')
        expect(() => store.rooms.postLocalWorkerMessage(roomId, sender.id, {
            commandId: commandId(), text: '@target请看 old handle', recipientIds: []
        })).toThrow('Unknown room member @target')
        const refreshed = store.rooms.postLocalWorkerMessage(roomId, sender.id, {
            commandId: commandId(), text: '@new-target current handle', recipientIds: []
        })
        expect(refreshed.event.recipientIds).toEqual([target.id])
        store.rooms.removeMember('default', roomId, target.id, 1, { commandId: commandId() })
        expect(() => store.rooms.postLocalWorkerMessage(roomId, sender.id, {
            commandId: commandId(), text: '@target please continue', recipientIds: []
        })).toThrow('Unknown room member @target')
        expect(store.rooms.getSnapshot('default', roomId).room.rosterVersion).toBe(5)
        store.close()
    })

    it('sends the current roster once per accepted version', () => {
        const store = new Store(':memory:')
        const room = createRoom(store)
        const roomId = room.snapshot.room.id
        const target = store.rooms.addMember('default', roomId, 1, {
            commandId: commandId(), kind: 'worker', displayName: 'Target', role: 'Work', provider: 'codex',
            machineId: 'web-terminal:target', state: 'ready', capabilities
        }).member
        const send = () => store.rooms.postHumanMessage('default', roomId, 1, {
            commandId: commandId(), text: '@target hello', recipientIds: [target.id]
        })
        const first = send().deliveries[0]!
        expect(store.rooms.getDeliveryEnvelope(first.id).text).toContain('Current members (roster v2)')
        expect(store.rooms.getDeliveryEnvelope(first.id).text).toContain('Native Room delivery does not use a terminal')
        expect(store.rooms.getDeliveryEnvelope(first.id).text).not.toContain('room-agent post')
        const claimed = store.rooms.claimNextDelivery()!
        store.rooms.markDeliveryAccepted(claimed.id, claimed.attemptId!, 'ok', 2)
        const second = send().deliveries[0]!
        expect(store.rooms.getDeliveryEnvelope(second.id).text).not.toContain('Current members')
        store.rooms.addMember('default', roomId, 1, {
            commandId: commandId(), kind: 'worker', displayName: 'New Worker', role: 'Work', provider: 'claude',
            machineId: 'web-terminal:new', state: 'ready', capabilities
        })
        expect(store.rooms.getDeliveryEnvelope(second.id).text).toContain('@new-worker')
        store.close()
    })

    it('binds explicit UUID or sequence replies to the chosen message despite newer deliveries', () => {
        const store = new Store(':memory:')
        const firstRoom = createRoom(store)
        const roomId = firstRoom.snapshot.room.id
        const otherRoom = createRoom(store, 'other').snapshot.room.id
        const worker = store.rooms.addMember('default', roomId, 1, {
            commandId: commandId(), kind: 'worker', displayName: 'Worker', role: 'Work', provider: 'codex',
            machineId: 'web-terminal:reply-worker', state: 'ready', capabilities
        }).member
        const first = store.rooms.postHumanMessage('default', roomId, 1, {
            commandId: commandId(), text: '@worker first task', recipientIds: [worker.id]
        })
        const firstDelivery = store.rooms.claimNextDelivery()!
        store.rooms.markDeliveryAccepted(firstDelivery.id, firstDelivery.attemptId!, 'submitted')
        const newer = store.rooms.postHumanMessage('default', roomId, 1, {
            commandId: commandId(), text: '@worker unrelated task', recipientIds: [worker.id]
        })
        const newerDelivery = store.rooms.claimNextDelivery()!
        store.rooms.markDeliveryAccepted(newerDelivery.id, newerDelivery.attemptId!, 'submitted')
        const reply = (reference: string) => store.rooms.postLocalWorkerMessage(roomId, worker.id, {
            commandId: commandId(), text: 'Finished the first task', recipientIds: [], replyToEventId: reference
        })
        for (const reference of [first.event.id, `#${first.event.seq}`, String(first.event.seq)]) {
            const event = reply(reference).event
            expect(event.causeEventId).toBe(first.event.id)
            expect(event.payload.replyToEventId).toBe(first.event.id)
            expect(event.causeEventId).not.toBe(newer.event.id)
        }
        const manager = store.rooms.postManagerMessage('default', roomId, {
            commandId: commandId(), text: 'Manager cited the first task', recipientIds: [], replyToEventId: first.event.id
        })
        expect(manager.event.causeEventId).toBe(first.event.id)
        const human = store.rooms.postHumanMessage('default', roomId, 1, {
            commandId: commandId(), text: 'Owner cited the first task', recipientIds: [], replyToEventId: first.event.id
        })
        expect(human.event.causeEventId).toBe(first.event.id)
        const attention = store.rooms.reportManagerOffline('default', roomId).event!
        const reminder = store.rooms.receiveReminder(store.rooms.createReminderCredential('default', roomId, 1).token, {
            commandId: commandId(), provider: 'monitor', reminderId: 'task-1', cycleId: 'cycle-1',
            text: 'Check the current result'
        }).event
        const membership = store.rooms.listEvents('default', roomId, 0, 100).events
            .find(event => event.kind === 'member_added' && event.payload.memberId === worker.id)!
        for (const source of [attention, reminder, membership]) {
            expect(reply(source.id).event.causeEventId).toBe(source.id)
        }
        const receipt = store.rooms.listEvents('default', roomId, 0, 100).events.find(event => event.kind === 'delivery_updated')!
        const crossRoom = store.rooms.postHumanMessage('other', otherRoom, 1, {
            commandId: commandId(), text: 'Other room source', recipientIds: []
        }).event
        const before = store.rooms.getSnapshot('default', roomId).room.eventSeq
        for (const reference of [firstRoom.event.id, receipt.id, crossRoom.id, `#${before + 100}`, crypto.randomUUID()]) {
            expect(() => reply(reference)).toThrow('Referenced event is invalid or unavailable')
        }
        expect(store.rooms.getSnapshot('default', roomId).room.eventSeq).toBe(before)
        expect(() => store.rooms.getRoomEvent('default', roomId, crossRoom.id)).toThrow('Room event not found')
        expect(store.rooms.getRoomEvent('default', roomId, first.event.id).seq).toBe(first.event.seq)
        store.rooms.deleteRoom('default', roomId, 1, { commandId: commandId(), confirmation: firstRoom.snapshot.room.name })
        const archivedCount = store.rooms.getSnapshot('default', roomId).room.eventSeq
        expect(() => reply(first.event.id)).toThrow(RoomConflictError)
        expect(store.rooms.getSnapshot('default', roomId).room.eventSeq).toBe(archivedCount)
        store.close()
    })

    it('does not offer retired terminal instructions to a retained legacy Manager', () => {
        const store = new Store(':memory:')
        const roomId = createRoom(store).snapshot.room.id
        const manager = store.rooms.attachManagerTerminal('default', roomId, 'web-terminal:manager-reply')
        const message = store.rooms.postHumanMessage('default', roomId, 1, {
            commandId: commandId(), text: '@manager please review', recipientIds: [manager.id]
        })
        const envelope = store.rooms.getDeliveryEnvelope(message.deliveries[0]!.id).text
        expect(envelope).toContain('@manager please review')
        expect(envelope).toContain('Native Room delivery does not use a terminal')
        expect(envelope).not.toContain('room-agent post')
        store.close()
    })
})
