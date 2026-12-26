import { describe, expect, it } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { RoomStore } from './store'
import { advanceRoomPurge } from './advanceRoomPurge'
import { removeAgentRoomBackups } from './removeAgentRoomBackups'
import { clearAgentRoomLogs } from './clearAgentRoomLogs'

const id = () => crypto.randomUUID()

describe('permanent Room deletion', () => {
    it('explicit owner retention resolves unknown without claiming stopped, survives replay, and cannot cross targets', async () => {
        const db = new Database(':memory:')
        db.exec("CREATE TABLE sessions(id TEXT PRIMARY KEY,namespace TEXT NOT NULL,machine_id TEXT,metadata TEXT);")
        db.exec("CREATE TABLE machines(id TEXT PRIMARY KEY,namespace TEXT NOT NULL,active INTEGER NOT NULL); INSERT INTO machines VALUES ('runner-1','test',1);")
        const rooms = new RoomStore(db)
        const room = rooms.createRoom('test', 1, { commandId: id(), name: 'Retain test', directory: '/tmp', arrangement: '' }).snapshot.room
        const neighbor = rooms.createRoom('test', 1, { commandId: id(), name: 'Keep neighbor', directory: '/tmp', arrangement: '' }).snapshot.room
        db.prepare("UPDATE room_members SET state='removed' WHERE room_id=? AND kind='manager'").run(room.id)
        const reservation = rooms.native.reservePermanentAgent('test', room.id, 1, {
            commandId: id(), role: 'worker', displayName: 'Native worker', provider: 'claude', workspace: '/tmp',
            machineId: 'runner-1', contextPolicy: { mode: 'off' } }).reservation
        rooms.native.markLaunchStarted(room.id, reservation.commandId)
        const nativeSessionKey = id(), fingerprint = 'a'.repeat(64), hapiSessionId = 'retain-session'
        db.prepare('INSERT INTO sessions VALUES (?,?,?,?)').run(hapiSessionId, 'test', 'runner-1', JSON.stringify({
            startedBy: 'runner', machineId: 'runner-1', claudeSessionId: nativeSessionKey, claudeStoreFingerprint: fingerprint, claudeNativeIdentitySource: 'sdk-session-start' }))
        rooms.native.bindTaskSession('test', { roomId: room.id, commandId: reservation.commandId,
            memberId: reservation.memberId, launchNonce: reservation.launchNonce, provider: 'claude', nativeSessionKey,
            providerStoreFingerprint: fingerprint, hapiSessionId, machineId: 'runner-1', runnerGeneration: 'runner-test' })
        const cred = rooms.prepareNativeTaskEnrollment('test', room.id, reservation.commandId)
        const member = rooms.activateNativeTaskEnrollment('test', room.id, reservation.commandId,
            cred.credentialId, cred.token, cred.hapiSessionId, 'runner-test')
        // An earlier Archive lost its stop result. Deletion must adopt that
        // exact operation rather than rejecting it or dispatching another kill.
        const archiveCommand = id()
        rooms.native.reserveMemberStop('test', room.id, 1, member.id,
            { commandId: archiveCommand, expectedControlEpoch: member.controlEpoch, action: 'archive' })
        rooms.native.beginMemberStop(room.id, archiveCommand)
        rooms.native.finishMemberStop(room.id, archiveCommand, 'unknown')
        const job = rooms.purge.request('test', room.id, 1, { commandId: id(), confirmation: room.name, deleteConfirmation: 'DELETE ROOM' }).job
        expect(job.stops[0].commandId).toBe(archiveCommand)
        expect(db.prepare('SELECT count(*) n FROM room_native_member_operations WHERE member_id=?').get(member.id)).toEqual({ n: 1 })
        const stop = job.stops[0]
        rooms.purge.finishStop(room.id, stop.commandId, 'unknown'); rooms.purge.advanceStops(room.id)
        const input = { memberId: member.id, stopCommandId: stop.commandId, hapiSessionId,
            expectedControlEpoch: member.controlEpoch, confirmation: room.name }
        expect(() => rooms.purge.retainSession('test', room.id, 2, input)).toThrow('owner')
        expect(() => rooms.purge.retainSession('other', room.id, 1, input)).toThrow()
        expect(() => rooms.purge.retainSession('test', room.id, 1, { ...input, hapiSessionId: 'neighbor' })).toThrow('identity')
        expect(() => rooms.purge.retainSession('test', room.id, 1, { ...input, expectedControlEpoch: 99 })).toThrow('identity')
        expect(rooms.purge.retainSession('test', room.id, 1, input).state).toBe('monitor_pending')
        expect(rooms.purge.stopRequest('test', room.id, 1, stop).state).toBe('unknown')
        expect(rooms.purge.runnerTargets(room.id)[0].retainedLaunchCommandIds).toEqual([reservation.commandId])
        rooms.purge.monitorCleared(room.id); rooms.purge.runnerCleared(room.id)
        const files = mkdtempSync(join(tmpdir(), 'room-journal-scope-'))
        const journals = join(files, 'native-runner', 'room-operations')
        mkdirSync(join(files, 'state')); mkdirSync(journals, { recursive: true })
        const tokenHash = createHash('sha256').update(cred.token).digest('hex')
        writeFileSync(join(journals, `${hapiSessionId}.json`), 'target cached response')
        writeFileSync(join(journals, `standalone-${tokenHash}.json`), 'target standalone response')
        writeFileSync(join(journals, 'neighbor.json'), 'neighbor result')
        const beforeHome = process.env.HAPI_HOME
        process.env.HAPI_HOME = join(files, 'state')
        try {
            expect(await rooms.purge.clearOperationJournals(room.id)).toBe(2)
            expect(readFileSync(join(journals, 'neighbor.json'), 'utf8')).toBe('neighbor result')
        } finally {
            if (beforeHome === undefined) delete process.env.HAPI_HOME
            else process.env.HAPI_HOME = beforeHome
            rmSync(files, { recursive: true, force: true })
        }
        rooms.purge.deleteRecords(room.id)
        db.prepare("UPDATE room_purge_jobs SET state='logs_pending' WHERE target_room_id=?").run(room.id)
        rooms.purge.complete(room.id)
        expect(rooms.purge.retainSession('test', room.id, 1, input).state).toBe('complete')
        expect(() => rooms.purge.retainSession('test', room.id, 1, { ...input, hapiSessionId: 'changed' })).toThrow('decision changed')
        expect(db.prepare('SELECT id FROM sessions WHERE id=?').get(hapiSessionId)).toBeNull()
        expect(rooms.getSnapshot('test', neighbor.id).room.name).toBe('Keep neighbor')
        expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
        db.close()
    })

    it('truncates Agent Room-owned Hub and Runner logs, and rejects a symlink entry', () => {
        const root = mkdtempSync(join(tmpdir(), 'room-purge-logs-'))
        const state = join(root, 'state'), hubLogs = join(state, 'logs')
        const runnerLogs = join(root, 'native-runner', 'logs'), target = id()
        mkdirSync(hubLogs, { recursive: true }); mkdirSync(runnerLogs, { recursive: true })
        writeFileSync(join(hubLogs, 'hub.log'), `Room ${target} message history`)
        writeFileSync(join(runnerLogs, 'runner.log'), `Room ${target} process history`)
        try {
            expect(clearAgentRoomLogs(target, state)).toBe(2)
            expect(readFileSync(join(hubLogs, 'hub.log')).length).toBe(0)
            expect(readFileSync(join(runnerLogs, 'runner.log')).length).toBe(0)
            const outside = join(root, 'outside.log')
            writeFileSync(outside, 'keep outside')
            symlinkSync(outside, join(hubLogs, 'unsafe.log'))
            expect(() => clearAgentRoomLogs(target, state)).toThrow('regular file')
            expect(readFileSync(outside, 'utf8')).toBe('keep outside')
        } finally { rmSync(root, { recursive: true, force: true }) }
    })

    it('refuses a custom backup path outside the verified Agent Room root before deleting files', () => {
        const root = mkdtempSync(join(tmpdir(), 'room-purge-backup-path-'))
        const state = join(root, 'state'), backups = join(root, 'backups')
        mkdirSync(state); mkdirSync(backups)
        writeFileSync(join(backups, 'retained.db'), 'do not touch')
        const before = process.env.ROOM_BACKUP_DIR
        try {
            process.env.ROOM_BACKUP_DIR = tmpdir()
            expect(() => removeAgentRoomBackups(state)).toThrow('separate erasure verification')
            expect(readFileSync(join(backups, 'retained.db'), 'utf8')).toBe('do not touch')
        } finally {
            if (before === undefined) delete process.env.ROOM_BACKUP_DIR
            else process.env.ROOM_BACKUP_DIR = before
            rmSync(root, { recursive: true, force: true })
        }
    })

    it('reserves an exact native stop for an archived Room without restoring it', () => {
        const db = new Database(':memory:')
        db.exec("CREATE TABLE sessions(id TEXT PRIMARY KEY,namespace TEXT NOT NULL,machine_id TEXT,metadata TEXT);")
        db.exec("CREATE TABLE machines(id TEXT PRIMARY KEY,namespace TEXT NOT NULL,active INTEGER NOT NULL); INSERT INTO machines VALUES ('runner-1','test',1);")
        const rooms = new RoomStore(db)
        try {
            const room = rooms.createRoom('test', 1, { commandId: id(), name: 'Archived target',
                directory: '/tmp', arrangement: '' }).snapshot.room
            db.prepare("UPDATE room_members SET state='removed' WHERE room_id=? AND kind='manager'").run(room.id)
            const reservation = rooms.native.reservePermanentAgent('test', room.id, 1, {
                commandId: id(), role: 'worker', displayName: 'Native worker', provider: 'codex',
                workspace: '/tmp', machineId: 'runner-1', contextPolicy: { mode: 'off' }
            }).reservation
            rooms.native.markLaunchStarted(room.id, reservation.commandId)
            const nativeSessionKey = id(), fingerprint = 'a'.repeat(64)
            const hapiSessionId = 'native-test-session'
            db.prepare('INSERT INTO sessions(id,namespace,machine_id,metadata) VALUES (?,?,?,?)')
                .run(hapiSessionId, 'test', 'runner-1', JSON.stringify({ startedBy: 'runner', machineId: 'runner-1',
                    codexSessionId: nativeSessionKey, codexStoreFingerprint: fingerprint,
                    capabilities: { concurrentClients: true } }))
            rooms.native.bindTaskSession('test', { roomId: room.id, commandId: reservation.commandId,
                memberId: reservation.memberId, launchNonce: reservation.launchNonce, provider: 'codex',
                nativeSessionKey, providerStoreFingerprint: fingerprint, hapiSessionId,
                machineId: 'runner-1', runnerGeneration: 'runner-test' })
            const credential = rooms.prepareNativeTaskEnrollment('test', room.id, reservation.commandId)
            const member = rooms.activateNativeTaskEnrollment('test', room.id, reservation.commandId,
                credential.credentialId, credential.token, credential.hapiSessionId, 'runner-test')
            rooms.deleteRoom('test', room.id, 1, { commandId: id(), confirmation: room.name })
            expect(() => rooms.native.reserveMemberStop('test', room.id, 1, member.id,
                { commandId: id(), expectedControlEpoch: member.controlEpoch, action: 'stop' })).toThrow('not active')
            const reserved = rooms.purge.request('test', room.id, 1,
                { commandId: id(), confirmation: room.name, deleteConfirmation: 'DELETE ROOM' })
            expect(reserved.job).toMatchObject({ state: 'stopping', stops: [{ memberId: member.id, state: 'waiting' }] })
            expect(rooms.getSnapshot('test', room.id).room.lifecycleState).toBe('deleting')
            expect(rooms.purge.requiredRunnerMachineIds('test', room.id, 1)).toEqual(['runner-1'])
        } finally { db.close() }
    })

    it('requires owner and exact confirmations, fences writes, and removes only the target Room', () => {
        const db = new Database(':memory:')
        const rooms = new RoomStore(db)
        const target = rooms.createRoom('test', 1, { commandId: id(), name: 'Delete me', directory: '/tmp', arrangement: '' }).snapshot.room
        const neighbor = rooms.createRoom('test', 1, { commandId: id(), name: 'Keep me', directory: '/tmp', arrangement: '' }).snapshot.room
        rooms.postHumanMessage('test', target.id, 1, { commandId: id(), text: 'private text', recipientIds: [] })
        rooms.postHumanMessage('test', neighbor.id, 1, { commandId: id(), text: 'neighbor text', recipientIds: [] })
        // No process was launched in this fixture; there is no native session to stop.
        db.prepare("UPDATE room_members SET state='removed' WHERE room_id=?").run(target.id)
        const commandId = id()
        const input = { commandId, confirmation: target.name, deleteConfirmation: 'DELETE ROOM' }
        expect(() => rooms.purge.request('test', target.id, 2, input)).toThrow()
        expect(() => rooms.purge.request('test', target.id, 1, { ...input, confirmation: 'other' })).toThrow()
        const reserved = rooms.purge.request('test', target.id, 1, input)
        expect(reserved.job.state).toBe('monitor_pending')
        expect(rooms.purge.request('test', target.id, 1, input).inserted).toBe(false)
        expect(() => rooms.purge.request('test', target.id, 1, { ...input, deleteConfirmation: 'other' })).toThrow()
        expect(() => rooms.postHumanMessage('test', target.id, 1,
            { commandId: id(), text: 'late', recipientIds: [] })).toThrow()
        rooms.purge.monitorCleared(target.id)
        rooms.purge.runnerCleared(target.id)
        const removed = rooms.purge.deleteRecords(target.id)
        expect(removed.removedRows).toBeGreaterThan(1)
        expect(db.prepare('SELECT lifecycle_state FROM room_rooms WHERE id=?').get(target.id)).toEqual({ lifecycle_state: 'deleting' })
        expect(db.prepare('SELECT 1 FROM room_events WHERE room_id=?').get(target.id)).toBeNull()
        expect(rooms.getSnapshot('test', neighbor.id).room.name).toBe('Keep me')
        expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
        const media = mkdtempSync(join(tmpdir(), 'room-purge-media-'))
        try {
            expect(rooms.purge.finishFiles(target.id, media)).toBe('backups_pending')
            rooms.purge.backupsCleared(target.id)
            rooms.purge.complete(target.id)
            expect(db.prepare('SELECT 1 FROM room_rooms WHERE id=?').get(target.id)).toBeNull()
            expect(rooms.purge.get('test', target.id, 1).state).toBe('complete')
        } finally { rmSync(media, { recursive: true, force: true }) }
        db.close()
    })

    it('keeps the Room fenced across Monitor failure, then clears media and shared backups', async () => {
        const root = mkdtempSync(join(tmpdir(), 'room-purge-integration-'))
        const tokenFile = join(root, 'monitor-token')
        writeFileSync(tokenFile, 'test-token', { mode: 0o600 })
        const backups = join(root, 'backups')
        mkdirSync(backups)
        writeFileSync(join(backups, 'historical-hapi.db'), 'old room content')
        const reviewBackups = join(root, 'review-backups')
        mkdirSync(reviewBackups)
        writeFileSync(join(reviewBackups, 'historical-review.db'), 'old reviewed room content')
        const migrationBackup = join(root, 'state', 'pre-room-v12-backups')
        mkdirSync(migrationBackup, { recursive: true })
        writeFileSync(join(migrationBackup, 'hapi.db'), 'old migration copy')
        const migratedHistory = join(root, 'project-archives', 'old-build')
        mkdirSync(migratedHistory, { recursive: true })
        writeFileSync(join(migratedHistory, 'snapshot.tar.gz'), 'migrated room content')
        const media = join(root, 'room-media')
        mkdirSync(media)
        let unavailable = true
        const monitor = Bun.serve({ port: 0, fetch: async request => {
            const input = await request.json() as { room_id: string; command_id: string }
            if (request.headers.get('x-agent-room-monitor-token') !== 'test-token') return new Response(null, { status: 401 })
            if (unavailable) return new Response(null, { status: 503 })
            return Response.json({ ok: true, room_id: input.room_id, command_id: input.command_id,
                current_file_compacted: true })
        } })
        const before = { home: process.env.HAPI_HOME, media: process.env.AGENT_ROOM_MEDIA_ROOT,
            token: process.env.AGENT_ROOM_MONITOR_TOKEN_FILE, url: process.env.AGENT_ROOM_MONITOR_URL }
        process.env.HAPI_HOME = join(root, 'state')
        process.env.AGENT_ROOM_MEDIA_ROOT = media
        process.env.AGENT_ROOM_MONITOR_TOKEN_FILE = tokenFile
        process.env.AGENT_ROOM_MONITOR_URL = `http://127.0.0.1:${monitor.port}`
        const db = new Database(join(root, 'hub.db'))
        const rooms = new RoomStore(db)
        try {
            const room = rooms.createRoom('test', 1, { commandId: id(), name: 'Target', directory: '/tmp', arrangement: '' }).snapshot.room
            const neighbor = rooms.createRoom('test', 1, { commandId: id(), name: 'Neighbor', directory: '/tmp', arrangement: '' }).snapshot.room
            db.prepare("UPDATE room_members SET state='removed' WHERE room_id=?").run(room.id)
            const roomMedia = join(media, room.id)
            mkdirSync(roomMedia)
            writeFileSync(join(roomMedia, 'image.png'), 'room-only image')
            rooms.purge.request('test', room.id, 1, { commandId: id(), confirmation: room.name, deleteConfirmation: 'DELETE ROOM' })
            expect((await advanceRoomPurge(rooms.purge, 'test', room.id, 1, null)).state).toBe('monitor_pending')
            expect(rooms.getSnapshot('test', room.id).room.lifecycleState).toBe('deleting')
            unavailable = false
            const outside = join(root, 'outside.txt')
            writeFileSync(outside, 'keep outside')
            const runtime = join(root, 'releases/current/ops/rooms')
            mkdirSync(runtime, { recursive: true })
            const unsafe = join(runtime, 'runtime.py')
            symlinkSync(outside, unsafe)
            const failed = await advanceRoomPurge(rooms.purge, 'test', room.id, 1, null)
            expect(failed.state).toBe('backups_pending')
            expect(failed.lastError).toContain('unsafe path')
            expect(readFileSync(outside, 'utf8')).toBe('keep outside')
            expect(readFileSync(join(migratedHistory, 'snapshot.tar.gz'), 'utf8')).toBe('migrated room content')
            rmSync(unsafe)
            // A reconstructed store resumes the persisted cleanup phase, not Stop.
            const resumed = new RoomStore(db)
            const deferred = await advanceRoomPurge(resumed.purge, 'test', room.id, 1, null, true)
            expect(deferred.state).toBe('backups_pending')
            expect(readFileSync(join(migratedHistory, 'snapshot.tar.gz'), 'utf8')).toBe('migrated room content')
            const completed = await advanceRoomPurge(resumed.purge, 'test', room.id, 1, null)
            expect(completed.state).toBe('complete')
            expect(rooms.getSnapshot('test', neighbor.id).room.name).toBe('Neighbor')
            expect(() => readFileSync(join(backups, 'historical-hapi.db'))).toThrow()
            expect(() => readFileSync(join(reviewBackups, 'historical-review.db'))).toThrow()
            expect(() => readFileSync(join(migrationBackup, 'hapi.db'))).toThrow()
            expect(() => readFileSync(join(migratedHistory, 'snapshot.tar.gz'))).toThrow()
            expect(() => readFileSync(join(roomMedia, 'image.png'))).toThrow()
            expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
        } finally {
            db.close(); monitor.stop(true)
            for (const [key, value] of Object.entries({ HAPI_HOME: before.home, AGENT_ROOM_MEDIA_ROOT: before.media,
                AGENT_ROOM_MONITOR_TOKEN_FILE: before.token, AGENT_ROOM_MONITOR_URL: before.url })) {
                if (value === undefined) delete process.env[key]
                else process.env[key] = value
            }
            rmSync(root, { recursive: true, force: true })
        }
    })
})
