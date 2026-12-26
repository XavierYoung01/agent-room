import { describe, expect, it } from 'bun:test'
import { realpathSync } from 'node:fs'
import { Hono } from 'hono'
import { createRoomToolRoutes } from '../web/routes/roomTools'
import { NativeRoomCredentialMissingError } from '../sync/rpcGateway'
import { Database } from 'bun:sqlite'
import { RoomStore } from './store'
import { NATIVE_LIFECYCLE_SCHEMA_SQL } from './nativeLifecycle'
import { HapiRoomDeliveryAdapter } from './hapiDeliveryAdapter'
import { launchReservedNativeTask, launchReservedNativeTaskThroughRpc,
    inspectReservedNativeTaskThroughRpc, enrollReservedNativeTaskThroughRpc,
    rotateReservedNativeTaskEnrollmentThroughRpc } from './nativeTaskLaunch'
import type { RoomTaskDelegationPolicy, RoomNativeEnrollmentRequest } from '@hapi/protocol/roomAgentPolicy'

const STORE_FINGERPRINT = 'a'.repeat(64)

function fixture(native = false) {
    const db = new Database(':memory:')
    db.exec('PRAGMA foreign_keys=ON')
    db.exec(`CREATE TABLE sessions(id TEXT PRIMARY KEY,namespace TEXT NOT NULL,machine_id TEXT,metadata TEXT)`)
    db.exec(`CREATE TABLE machines(id TEXT PRIMARY KEY,namespace TEXT NOT NULL,active INTEGER NOT NULL);
        INSERT INTO machines VALUES ('machine-1','test',1);
        INSERT INTO machines VALUES ('foreign-machine','other',1);
        INSERT INTO machines VALUES ('offline-machine','test',0);`)
    const store = new RoomStore(db)
    const room = store.createRoom('test', 1, { commandId: crypto.randomUUID(), name: 'Native',
        directory: '/tmp', arrangement: 'Work', native }).snapshot.room
    const manager = room.managerMemberId
    const assignmentId = crypto.randomUUID()
    db.prepare(`INSERT INTO room_assignments(id,room_id,owner_member_id,instruction_revision,status,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?)`).run(assignmentId, room.id, manager, 1, 'created', 1, 1)
    return { db, store, room, manager, assignmentId }
}

function seedHapiSession(f: ReturnType<typeof fixture>, receipt: {
    hapiSessionId: string; nativeSessionKey: string; machineId: string
}) {
    f.db.prepare('INSERT INTO sessions(id,namespace,machine_id,metadata) VALUES (?,?,?,?)')
        .run(receipt.hapiSessionId, 'test', receipt.machineId,
            JSON.stringify({ startedBy: 'runner', machineId: receipt.machineId,
                codexSessionId: receipt.nativeSessionKey, codexStoreFingerprint: STORE_FINGERPRINT,
                capabilities: { concurrentClients: true } }))
}

const policy: RoomTaskDelegationPolicy = { managerMayCreateTaskAgents: true,
    allowedProviders: ['codex'], allowedWorkspaceRoots: ['/tmp'], maxConcurrent: 1,
    maxPerAssignment: 1, maxTotal: 2, maxTokensPerTask: 10_000 }

function admit(f: ReturnType<typeof fixture>, commandId: string = crypto.randomUUID()) {
    return f.store.native.reserveTaskAgent('test', f.room.id, 'credential-a', {
        commandId, assignmentId: f.assignmentId, provider: 'codex', workspace: '/tmp',
        objective: 'Investigate a bounded task', expectedOutput: 'One report', maxTokens: 5_000
    }, 'available')
}

function nativeLease(f: ReturnType<typeof fixture>) {
    f.db.prepare("UPDATE room_members SET state='ready' WHERE id=?").run(f.manager)
    f.db.prepare(`INSERT INTO room_worker_credentials(id,room_id,member_id,token_hash,created_at)
        VALUES (?,?,?,?,?)`).run('credential-a', f.room.id, f.manager, 'hash-a', 1)
    f.db.prepare(`INSERT INTO room_native_manager_leases
        (room_id,member_id,credential_id,generation,control_epoch,policy_revision,state,updated_at)
        VALUES (?,?,?,?,?,?,?,?)`).run(f.room.id, f.manager, 'credential-a', 1, 0, 1, 'active', 1)
}

function pin(f: ReturnType<typeof fixture>, commandId: string) {
    return f.store.native.selectLaunchMachine('test', f.room.id, commandId, 'machine-1')
}

describe('native Room lifecycle v11 admission ledger', () => {
    it('keeps an owner-controlled Manager enrolled for tools and delegation, while delivery remains paused', () => {
        const f = fixture(true)
        try {
            const r = f.store.native.reservePermanentAgent('test', f.room.id, 1, {
                commandId:crypto.randomUUID(),role:'manager',displayName:'Manager',provider:'codex',workspace:'/tmp',machineId:'machine-1',contextPolicy:{mode:'off'}
            }).reservation
            f.store.native.markLaunchStarted(f.room.id,r.commandId)
            const receipt = {roomId:f.room.id,commandId:r.commandId,memberId:r.memberId,launchNonce:r.launchNonce,
                provider:'codex' as const,nativeSessionKey:crypto.randomUUID(),providerStoreFingerprint:STORE_FINGERPRINT,hapiSessionId:'controlled-manager',machineId:'machine-1',runnerGeneration:'runner-1'}
            seedHapiSession(f,receipt); f.store.native.bindTaskSession('test',receipt)
            const issued=f.store.prepareNativeTaskEnrollment('test',f.room.id,r.commandId)
            f.store.activateNativeTaskEnrollment('test',f.room.id,r.commandId,issued.credentialId,issued.token,issued.hapiSessionId,'runner-1')
            f.store.native.setDelegationPolicy('test',f.room.id,1,0,policy)
            expect(f.store.readForWorker(issued.token,0,100).events.length).toBeGreaterThan(0)
            f.store.setNativeOwnerControl('test',f.room.id,1,r.memberId,0,true)
            expect(f.store.readForWorker(issued.token,0,100).events.length).toBeGreaterThan(0)
            expect(f.store.nativeManagerContext(issued.token).memberId).toBe(r.memberId)
            const task=f.store.createNativeAssignment(issued.token,{commandId:crypto.randomUUID(),objective:'List a directory',specPath:'docs/task/spec.md',acceptance:'Listing only'})
            const command=crypto.randomUUID()
            const child=f.store.native.reserveTaskAgent('test',f.room.id,issued.credentialId,{commandId:command,assignmentId:task.assignmentId!,provider:'codex',workspace:'/tmp',objective:'List only',expectedOutput:'Listing',maxTokens:100},'available')
            expect(child.inserted).toBe(true)
            f.store.native.selectLaunchMachine('test',f.room.id,command,'machine-1')
            f.store.native.markLaunchStarted(f.room.id,command)
            const childReceipt={...receipt,commandId:command,memberId:child.reservation.memberId,launchNonce:child.reservation.launchNonce,hapiSessionId:'controlled-child',nativeSessionKey:crypto.randomUUID()}
            seedHapiSession(f,childReceipt)
            expect(f.store.native.bindTaskSession('test',childReceipt).state).toBe('active')
            expect(f.store.native.assertActiveTaskAdmission('test',f.room.id,command).memberId).toBe(child.reservation.memberId)
            const childIssue=f.store.prepareNativeTaskEnrollment('test',f.room.id,command)
            f.store.activateNativeTaskEnrollment('test',f.room.id,command,childIssue.credentialId,childIssue.token,childIssue.hapiSessionId,'runner-1')
            const report=f.store.postWorkerMessage(childIssue.token,{commandId:crypto.randomUUID(),text:'@manager Report while you are in private chat [仅通知]',recipientIds:[r.memberId]})
            expect(report.deliveries[0]?.state).toBe('pending')
            expect(f.store.nativeDeliveryBindingValid(report.deliveries[0]!)).toBe(false)
            expect(f.store.readForWorker(issued.token,0,100).events.some(event=>event.id===report.event.id)).toBe(true)

            const msg=f.store.postHumanMessage('test',f.room.id,1,{commandId:crypto.randomUUID(),text:'@manager pending while under owner control',recipientIds:[r.memberId]})
            expect(msg.deliveries[0].state).toBe('pending')
            expect(f.store.nativeDeliveryBindingValid(msg.deliveries[0])).toBe(false)
            f.store.native.reserveMemberStop('test',f.room.id,1,r.memberId,{commandId:crypto.randomUUID(),expectedControlEpoch:0,action:'stop'})
            expect(()=>f.store.readForWorker(issued.token,0,100)).toThrow('control changed')
            expect(()=>f.store.nativeManagerContext(issued.token)).toThrow()
            expect(()=>f.store.native.assertActiveTaskAdmission('test',f.room.id,command)).toThrow('lease')
            expect(f.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
        } finally {f.db.close()}
    })

    it('enrolls a delegated task under the untouched revision-zero default policy', () => {
        const f = fixture(true)
        try {
            nativeLease(f)
            f.db.prepare('UPDATE room_native_manager_leases SET policy_revision=0 WHERE room_id=?').run(f.room.id)
            expect(f.db.prepare('SELECT * FROM room_native_delegation_policies').all()).toEqual([])
            const reserved=admit(f).reservation
            pin(f,reserved.commandId);f.store.native.markLaunchStarted(f.room.id,reserved.commandId)
            const receipt={roomId:f.room.id,commandId:reserved.commandId,memberId:reserved.memberId,
                launchNonce:reserved.launchNonce,provider:'codex' as const,providerStoreFingerprint:STORE_FINGERPRINT,
                nativeSessionKey:crypto.randomUUID(),hapiSessionId:'default-policy-child',machineId:'machine-1',runnerGeneration:'runner-1'}
            seedHapiSession(f,receipt);f.store.native.bindTaskSession('test',receipt)
            const issued=f.store.prepareNativeTaskEnrollment('test',f.room.id,reserved.commandId)
            const member=f.store.activateNativeTaskEnrollment('test',f.room.id,reserved.commandId,
                issued.credentialId,issued.token,issued.hapiSessionId,'runner-1')
            expect(member).toMatchObject({state:'ready',sessionId:receipt.hapiSessionId})
            expect(f.store.native.assertActiveTaskAdmission('test',f.room.id,reserved.commandId).memberId).toBe(member.id)
            f.store.native.setDelegationPolicy('test',f.room.id,1,0,{...policy,managerMayCreateTaskAgents:false})
            expect(()=>f.store.native.assertActiveTaskAdmission('test',f.room.id,reserved.commandId)).toThrow('admission')
            expect(f.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
        } finally {f.db.close()}
    })

    it('migrates without classifying legacy members or starting a process', () => {
        const f = fixture()
        expect((f.db.prepare('SELECT version FROM room_schema_meta').get() as { version: number }).version).toBe(18)
        expect((f.db.prepare('SELECT COUNT(*) count FROM room_native_task_reservations').get() as { count: number }).count).toBe(0)
        expect(f.db.prepare('SELECT * FROM room_native_agent_profiles').all()).toEqual([])
        expect(f.db.prepare('SELECT * FROM room_native_manager_leases').all()).toEqual([])
        expect(f.store.getSnapshot('test', f.room.id).members.length).toBe(1)
        expect(f.store.getSnapshot('test', f.room.id).members[0]?.executionBackend).toBe('legacy-wt')
    })

    it('keeps execution backend separate from ownership and blocks an unimplemented native stop', () => {
        const f = fixture()
        const capabilities = { message: 'exact' as const, interrupt: 'unavailable' as const,
            resume: 'unavailable' as const, takeover: 'unavailable' as const }
        const wt = f.store.addMember('test', f.room.id, 1, { commandId: crypto.randomUUID(),
            kind: 'worker', displayName: 'WT attached', role: 'Legacy', provider: 'codex',
            machineId: 'web-terminal:tab-1', sessionId: null, state: 'ready', capabilities }).member
        const external = f.store.addMember('test', f.room.id, 1, { commandId: crypto.randomUUID(),
            kind: 'worker', displayName: 'HAPI attached', role: 'External', provider: 'codex',
            machineId: 'machine-1', sessionId: 'hapi-external', state: 'ready', capabilities }).member
        expect(wt).toMatchObject({ origin: 'attached', executionBackend: 'legacy-wt' })
        expect(external).toMatchObject({ origin: 'attached', executionBackend: 'external-hapi' })
        f.db.prepare("UPDATE room_members SET origin='owned',execution_backend='native-hapi' WHERE id=?")
            .run(external.id)
        const before = f.store.getSnapshot('test', f.room.id).room.eventSeq
        expect(() => f.store.removeMember('test', f.room.id, external.id, 1,
            { commandId: crypto.randomUUID() })).toThrow('exact backend stop transaction')
        expect(f.store.getSnapshot('test', f.room.id).room.eventSeq).toBe(before)
        expect(f.store.getSnapshot('test', f.room.id).members.find(m => m.id === external.id)?.state)
            .toBe('ready')
    })

    it('lets only the owner reserve and enroll a permanent decision agent idempotently', () => {
        const f = fixture()
        const input = { commandId: crypto.randomUUID(), role: 'decision' as const,
            contextPolicy: { mode: 'off' as const }, displayName: 'Architect', provider: 'codex' as const, workspace: '/tmp', machineId: 'machine-1' }
        expect(() => f.store.native.reservePermanentAgent('test', f.room.id, 2, input)).toThrow('Only the Room owner')
        expect(() => f.store.native.reservePermanentAgent('other', f.room.id, 1, input)).toThrow('not found')
        expect(() => f.store.native.reservePermanentAgent('test', f.room.id, 1, { ...input, machineId: 'foreign-machine' })).toThrow('same-namespace')
        const r = f.store.native.reservePermanentAgent('test', f.room.id, 1, input).reservation
        expect(r).toMatchObject({ lifecycle: 'permanent', agentRole: 'decision', displayName: 'Architect', ownerUserId: 1 })
        expect(f.store.native.reservePermanentAgent('test', f.room.id, 1, input).inserted).toBe(false)
        expect(() => f.store.native.reservePermanentAgent('test', f.room.id, 1, { ...input, displayName: 'Other' })).toThrow('different content')
        f.store.native.markLaunchStarted(f.room.id, r.commandId)
        const receipt = { roomId: f.room.id, commandId: r.commandId, memberId: r.memberId, launchNonce: r.launchNonce,
            provider: 'codex' as const, nativeSessionKey: crypto.randomUUID(), providerStoreFingerprint: STORE_FINGERPRINT,
            hapiSessionId: 'permanent-session', machineId: 'machine-1', runnerGeneration: 'runner-1' }
        seedHapiSession(f, receipt)
        expect(f.store.native.bindTaskSession('test', receipt).state).toBe('active')
        const issued = f.store.prepareNativeTaskEnrollment('test', f.room.id, r.commandId)
        expect(f.store.activateNativeTaskEnrollment('test', f.room.id, r.commandId, issued.credentialId,
            issued.token, issued.hapiSessionId, 'runner-1')).toMatchObject({ displayName: 'Architect', role: 'decision', state: 'ready' })
        expect(f.store.native.getAgentProfile('test', f.room.id, r.memberId)?.lifecycle).toBe('permanent')
    })

    it('fences native stop behind sending, preserves unknown deliveries, and commits exact removal idempotently', () => {
        const f=fixture()
        const r=f.store.native.reservePermanentAgent('test',f.room.id,1,{commandId:crypto.randomUUID(),role:'worker',displayName:'One',provider:'codex',workspace:'/tmp',machineId:'machine-1',contextPolicy:{mode:'off'}}).reservation
        f.store.native.markLaunchStarted(f.room.id,r.commandId)
        const receipt={roomId:f.room.id,commandId:r.commandId,memberId:r.memberId,launchNonce:r.launchNonce,provider:'codex' as const,nativeSessionKey:crypto.randomUUID(),providerStoreFingerprint:STORE_FINGERPRINT,hapiSessionId:'stop-target',machineId:'machine-1',runnerGeneration:'runner-1'}
        seedHapiSession(f,receipt);f.store.native.bindTaskSession('test',receipt)
        const issued=f.store.prepareNativeTaskEnrollment('test',f.room.id,r.commandId)
        const member=f.store.activateNativeTaskEnrollment('test',f.room.id,r.commandId,issued.credentialId,issued.token,issued.hapiSessionId,'runner-1')
        const posted=f.store.postHumanMessage('test',f.room.id,1,{commandId:crypto.randomUUID(),text:'@one task',recipientIds:[member.id]})
        const delivery=posted.deliveries[0]!
        f.db.prepare("UPDATE room_deliveries SET state='sending' WHERE id=?").run(delivery.id)
        const input={commandId:crypto.randomUUID(),expectedControlEpoch:member.controlEpoch,action:'remove' as const}
        const op=f.store.native.reserveMemberStop('test',f.room.id,1,member.id,input)
        expect(op.state).toBe('waiting')
        expect(f.store.native.beginMemberStop(f.room.id,input.commandId)).toBe(false)
        expect(()=>f.store.readForWorker(issued.token,0,1)).toThrow('control changed')
        expect(()=>f.store.native.reserveMemberStop('test',f.room.id,1,member.id,{...input,action:'stop'})).toThrow('different target or action')
        f.db.prepare("UPDATE room_deliveries SET state='unknown' WHERE id=?").run(delivery.id)
        expect(f.store.native.beginMemberStop(f.room.id,input.commandId)).toBe(true)
        f.store.native.finishMemberStop(f.room.id,input.commandId,'unknown')
        expect(f.store.native.listMemberOperations('test',f.room.id)[0]).toMatchObject({state:'unknown'})
        f.store.native.finishMemberStop(f.room.id,input.commandId,'stopped')
        f.store.native.finishMemberStop(f.room.id,input.commandId,'stopped')
        expect(f.store.getSnapshot('test',f.room.id).members.some(m=>m.id===member.id)).toBe(false)
        expect(f.db.prepare('SELECT state FROM room_deliveries WHERE id=?').get(delivery.id)).toEqual({state:'unknown'})
        expect(f.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
        expect(f.store.getSnapshot('test',f.room.id).members[0]?.id).toBe(f.manager)
    })

    it('archives only an exact stopped Agent, retains history, fences input, and restores without relaunch', () => {
        const f=fixture()
        const r=f.store.native.reservePermanentAgent('test',f.room.id,1,{commandId:crypto.randomUUID(),role:'worker',displayName:'Archive target',provider:'codex',workspace:'/tmp',machineId:'machine-1',contextPolicy:{mode:'off'}}).reservation
        f.store.native.markLaunchStarted(f.room.id,r.commandId)
        const receipt={roomId:f.room.id,commandId:r.commandId,memberId:r.memberId,launchNonce:r.launchNonce,provider:'codex' as const,nativeSessionKey:crypto.randomUUID(),providerStoreFingerprint:STORE_FINGERPRINT,hapiSessionId:'archive-target',machineId:'machine-1',runnerGeneration:'runner-1'}
        seedHapiSession(f,receipt);f.store.native.bindTaskSession('test',receipt)
        const issued=f.store.prepareNativeTaskEnrollment('test',f.room.id,r.commandId)
        const member=f.store.activateNativeTaskEnrollment('test',f.room.id,r.commandId,issued.credentialId,issued.token,issued.hapiSessionId,'runner-1')
        const delivery=f.store.postHumanMessage('test',f.room.id,1,{commandId:crypto.randomUUID(),text:'@archive-target Keep this history',recipientIds:[member.id]}).deliveries[0]!
        const commandId=crypto.randomUUID(),input={commandId,expectedControlEpoch:member.controlEpoch,action:'archive' as const}
        expect(()=>f.store.native.reserveMemberStop('test',f.room.id,2,member.id,input)).toThrow('Room owner required')
        expect(()=>f.store.native.reserveMemberStop('other',f.room.id,1,member.id,input)).toThrow('Room not found')
        expect(f.store.native.reserveMemberStop('test',f.room.id,1,member.id,input).state).toBe('waiting')
        expect(()=>f.store.readForWorker(issued.token,0,1)).toThrow('control changed')
        expect(f.store.native.beginMemberStop(f.room.id,commandId)).toBe(true)
        f.store.native.finishMemberStop(f.room.id,commandId,'unknown')
        expect(f.store.native.getAgentProfile('test',f.room.id,member.id)?.archivedAt).toBeNull()
        expect(f.store.native.listMemberOperations('test',f.room.id)[0]).toMatchObject({state:'unknown'})
        f.store.native.finishMemberStop(f.room.id,commandId,'stopped')
        expect(f.store.native.reserveMemberStop('test',f.room.id,1,member.id,input).state).toBe('stopped')
        const stopped=f.store.getSnapshot('test',f.room.id).members.find(m=>m.id===member.id)!
        expect(stopped).toMatchObject({state:'offline',automationHeld:true,controlEpoch:member.controlEpoch+1})
        expect(f.store.native.getAgentProfile('test',f.room.id,member.id)?.archivedAt).toBeNumber()
        expect(f.db.prepare('SELECT state FROM room_deliveries WHERE id=?').get(delivery.id)).toEqual({state:'canceled'})
        const eventsBefore=(f.db.prepare('SELECT COUNT(*) n FROM room_events WHERE room_id=?').get(f.room.id) as {n:number}).n
        expect(()=>f.store.postHumanMessage('test',f.room.id,1,{commandId:crypto.randomUUID(),text:'@archive-target Do more work',recipientIds:[member.id]}))
            .toThrow('Archived Agent cannot receive work')
        expect((f.db.prepare('SELECT COUNT(*) n FROM room_events WHERE room_id=?').get(f.room.id) as {n:number}).n).toBe(eventsBefore)
        expect(f.db.prepare('SELECT COUNT(*) count FROM room_events WHERE room_id=?').get(f.room.id)).toMatchObject({count:expect.any(Number)})
        const restarted=new RoomStore(f.db)
        expect(restarted.native.getAgentProfile('test',f.room.id,member.id)?.archivedAt).toBeNumber()
        expect(()=>restarted.native.reserveBootRecovery('test',f.room.id,member.id,member.controlEpoch+1,'new-boot')).toThrow()
        expect(()=>f.store.native.reservePermanentResume('test',f.room.id,1,member.id,crypto.randomUUID(),stopped.controlEpoch)).toThrow('Restore the archived')
        const restoreId=crypto.randomUUID()
        expect(()=>f.store.native.restoreArchivedAgent('test',f.room.id,2,member.id,restoreId,stopped.controlEpoch)).toThrow('Room owner required')
        expect(f.store.native.restoreArchivedAgent('test',f.room.id,1,member.id,restoreId,stopped.controlEpoch)).toMatchObject({restored:true})
        expect(f.store.native.restoreArchivedAgent('test',f.room.id,1,member.id,restoreId,stopped.controlEpoch)).toMatchObject({restored:false})
        expect(()=>f.store.native.restoreArchivedAgent('test',f.room.id,1,member.id,crypto.randomUUID(),stopped.controlEpoch)).toThrow('identity or epoch changed')
        expect(f.store.native.getAgentProfile('test',f.room.id,member.id)?.archivedAt).toBeNull()
        expect(f.store.getSnapshot('test',f.room.id).members.find(m=>m.id===member.id)).toMatchObject({state:'offline',automationHeld:true})
        const stoppedArchiveId=crypto.randomUUID()
        expect(f.store.native.archiveStoppedAgent('test',f.room.id,1,member.id,stoppedArchiveId,stopped.controlEpoch))
            .toMatchObject({archived:true,controlEpoch:stopped.controlEpoch})
        expect(f.store.native.archiveStoppedAgent('test',f.room.id,1,member.id,stoppedArchiveId,stopped.controlEpoch))
            .toMatchObject({archived:false})
        expect(f.store.native.archiveStoppedAgent('test',f.room.id,1,member.id,crypto.randomUUID(),stopped.controlEpoch))
            .toMatchObject({archived:false,controlEpoch:stopped.controlEpoch})
        const removeId=crypto.randomUUID()
        expect(f.store.native.removeStoppedAgent('test',f.room.id,1,member.id,removeId,stopped.controlEpoch)).toEqual({removed:true})
        expect(f.store.native.removeStoppedAgent('test',f.room.id,1,member.id,removeId,stopped.controlEpoch)).toEqual({removed:false})
        expect(f.store.getSnapshot('test',f.room.id).members.map(m=>m.id)).toEqual([f.manager])
        expect((f.db.prepare('SELECT COUNT(*) n FROM room_events WHERE room_id=?').get(f.room.id) as {n:number}).n).toBe(eventsBefore+2)
        expect(f.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    })

    it('resumes a stopped permanent member with the same native identity and a new credential generation', async () => {
        const f=fixture()
        const r=f.store.native.reservePermanentAgent('test',f.room.id,1,{commandId:crypto.randomUUID(),role:'manager',displayName:'Manager',provider:'codex',workspace:'/tmp',machineId:'machine-1',contextPolicy:{mode:'off'}}).reservation
        f.store.native.markLaunchStarted(f.room.id,r.commandId)
        const receipt={roomId:f.room.id,commandId:r.commandId,memberId:r.memberId,launchNonce:r.launchNonce,provider:'codex' as const,nativeSessionKey:crypto.randomUUID(),providerStoreFingerprint:STORE_FINGERPRINT,hapiSessionId:'first-manager',machineId:'machine-1',runnerGeneration:'runner-1'}
        seedHapiSession(f,receipt);f.store.native.bindTaskSession('test',receipt)
        const issued=f.store.prepareNativeTaskEnrollment('test',f.room.id,r.commandId)
        const member=f.store.activateNativeTaskEnrollment('test',f.room.id,r.commandId,issued.credentialId,issued.token,issued.hapiSessionId,'runner-1')
        expect(()=>f.store.native.reservePermanentResume('test',f.room.id,1,member.id,crypto.randomUUID(),member.controlEpoch)).toThrow('precisely stopped')
        const stop={commandId:crypto.randomUUID(),expectedControlEpoch:member.controlEpoch,action:'stop' as const}
        f.store.native.reserveMemberStop('test',f.room.id,1,member.id,stop)
        f.store.native.beginMemberStop(f.room.id,stop.commandId);f.store.native.finishMemberStop(f.room.id,stop.commandId,'stopped')
        const next=f.store.native.reservePermanentResume('test',f.room.id,1,member.id,crypto.randomUUID(),member.controlEpoch+1).reservation
        expect(next.resume?.nativeSessionId).toBe(receipt.nativeSessionKey)
        f.store.native.markLaunchStarted(f.room.id,next.commandId)
        f.store.native.markLaunchUnknown(f.room.id,next.commandId)
        const proof={...receipt,commandId:next.commandId,launchNonce:next.launchNonce,runnerGeneration:'runner-2',reason:'verified_exit' as const}
        expect(()=>f.store.native.settleExitedResume('other',proof)).toThrow()
        expect(()=>f.store.native.settleExitedResume('test',{...proof,hapiSessionId:'neighbor'})).toThrow('identity')
        expect(()=>f.store.native.settleExitedResume('test',{...proof,nativeSessionKey:crypto.randomUUID()})).toThrow('identity')
        f.db.prepare("UPDATE room_members SET state='ready' WHERE id=?").run(member.id)
        expect(()=>f.store.native.settleExitedResume('test',proof)).toThrow('identity')
        f.db.prepare("UPDATE room_members SET state='offline' WHERE id=?").run(member.id)
        expect((await inspectReservedNativeTaskThroughRpc(f.store.native,'test',f.room.id,next.commandId,{
            launchNativeRoomTask:async()=>{throw Error('inspection must not launch')},
            inspectNativeRoomTask:async()=>({state:'failed',proof})})).state).toBe('failed')
        expect(()=>f.store.native.settleExitedResume('test',proof)).toThrow()
        const retry=f.store.native.reservePermanentResume('test',f.room.id,1,member.id,crypto.randomUUID(),member.controlEpoch+1).reservation
        f.store.native.markLaunchStarted(f.room.id,retry.commandId)
        const resumed={...receipt,commandId:retry.commandId,launchNonce:retry.launchNonce,hapiSessionId:receipt.hapiSessionId,runnerGeneration:'runner-2'}
        expect(()=>f.store.native.bindTaskSession('test',{...resumed,hapiSessionId:'wrong-new-hapi'})).toThrow('changed the HAPI identity')
        f.store.native.bindTaskSession('test',resumed)
        const fresh=f.store.prepareNativeTaskEnrollment('test',f.room.id,retry.commandId)
        expect(f.store.activateNativeTaskEnrollment('test',f.room.id,retry.commandId,fresh.credentialId,fresh.token,fresh.hapiSessionId,'runner-2')).toMatchObject({id:member.id,controlEpoch:member.controlEpoch+1,state:'ready'})
        expect(()=>f.store.readForWorker(issued.token,0,1)).toThrow('Invalid or revoked')
        expect(f.db.prepare('SELECT generation FROM room_native_manager_leases WHERE room_id=?').get(f.room.id)).toEqual({generation:2})
        expect(f.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    })

    it.each([false,true])('enrolls an empty Manager placeholder once and never replaces a bound Manager (native=%s)', (native) => {
        const f = fixture(native)
        const input = { commandId: crypto.randomUUID(), role: 'manager' as const,
            contextPolicy: { mode: 'off' as const }, displayName: 'Manager', provider: 'codex' as const, workspace: '/tmp', machineId: 'machine-1' }
        const r = f.store.native.reservePermanentAgent('test', f.room.id, 1, input).reservation
        expect(r.memberId).toBe(f.manager)
        f.store.native.markLaunchStarted(f.room.id, r.commandId)
        const receipt = { roomId: f.room.id, commandId: r.commandId, memberId: r.memberId, launchNonce: r.launchNonce,
            provider: 'codex' as const, nativeSessionKey: crypto.randomUUID(), providerStoreFingerprint: STORE_FINGERPRINT,
            hapiSessionId: 'manager-session', machineId: 'machine-1', runnerGeneration: 'runner-1' }
        seedHapiSession(f, receipt)
        f.store.native.bindTaskSession('test', receipt)
        const issued = f.store.prepareNativeTaskEnrollment('test', f.room.id, r.commandId)
        f.store.activateNativeTaskEnrollment('test', f.room.id, r.commandId, issued.credentialId, issued.token, issued.hapiSessionId, 'runner-1')
        expect(f.db.prepare('SELECT state,member_id,credential_id FROM room_native_manager_leases WHERE room_id=?').get(f.room.id))
            .toEqual({ state: 'active', member_id: f.manager, credential_id: issued.credentialId })
        expect(() => f.store.native.reservePermanentAgent('test', f.room.id, 1, { ...input, commandId: crypto.randomUUID() })).toThrow('verified handoff')
    })

    it('recovers only a permanent desired-running identity after an exact new kernel boot', () => {
        const f=fixture(true)
        const beforeBoot='darwin:11111111-1111-4111-8111-111111111111'
        const nextBoot='darwin:22222222-2222-4222-8222-222222222222'
        const otherBoot='darwin:33333333-3333-4333-8333-333333333333'
        f.db.exec('ALTER TABLE machines ADD COLUMN metadata TEXT')
        const r=f.store.native.reservePermanentAgent('test',f.room.id,1,{commandId:crypto.randomUUID(),role:'manager',displayName:'Manager',provider:'codex',workspace:'/tmp',machineId:'machine-1',contextPolicy:{mode:'off'}}).reservation
        f.store.native.markLaunchStarted(f.room.id,r.commandId)
        const receipt={roomId:f.room.id,commandId:r.commandId,memberId:r.memberId,launchNonce:r.launchNonce,provider:'codex' as const,nativeSessionKey:crypto.randomUUID(),providerStoreFingerprint:STORE_FINGERPRINT,hapiSessionId:'reboot-manager',machineId:'machine-1',runnerGeneration:'runner-1'}
        seedHapiSession(f,receipt);f.store.native.bindTaskSession('test',receipt)
        const issued=f.store.prepareNativeTaskEnrollment('test',f.room.id,r.commandId)
        f.store.activateNativeTaskEnrollment('test',f.room.id,r.commandId,issued.credentialId,issued.token,issued.hapiSessionId,'runner-1')
        const metadata=JSON.parse((f.db.prepare('SELECT metadata FROM sessions WHERE id=?').get(receipt.hapiSessionId) as {metadata:string}).metadata)
        const set=(extra:Record<string,unknown>)=>f.db.prepare('UPDATE sessions SET metadata=? WHERE id=?').run(JSON.stringify({...metadata,...extra}),receipt.hapiSessionId)
        // A 52 ms wall-clock boottime adjustment and format migrations do not prove a reboot.
        for(const [oldBoot,currentBoot] of [
            ['darwin:1793485700:100001','darwin:1793485700:152001'],
            ['darwin:1793485700:100001',nextBoot],
            [beforeBoot,'darwin:1793485700:152001'],
            [beforeBoot,'linux:22222222-2222-4222-8222-222222222222'],
            ['linux:11111111-1111-4111-8111-111111111111',nextBoot],
            ['linux:'+ 'a'.repeat(36),'linux:'+ 'b'.repeat(36)],
        ]) {
            f.db.prepare('UPDATE machines SET metadata=? WHERE id=?').run(JSON.stringify({nativeBootId:currentBoot}),'machine-1')
            set({nativeBootId:oldBoot,lifecycleState:'running'})
            expect(()=>f.store.native.reserveBootRecovery('test',f.room.id,r.memberId,0,currentBoot)).toThrow('kernel boot proof')
            expect(f.db.prepare('SELECT COUNT(*) AS count FROM room_native_boot_recoveries').get()).toEqual({count:0})
            expect(f.db.prepare('SELECT control_epoch,state FROM room_members WHERE id=?').get(r.memberId)).toEqual({control_epoch:0,state:'ready'})
        }
        f.db.prepare('UPDATE machines SET metadata=? WHERE id=?').run(JSON.stringify({nativeBootId:nextBoot}),'machine-1')
        set({nativeBootId:nextBoot,lifecycleState:'running'})
        expect(()=>f.store.native.reserveBootRecovery('test',f.room.id,r.memberId,0,nextBoot)).toThrow('kernel boot proof')
        set({nativeBootId:beforeBoot,lifecycleState:'archived',archiveReason:'User terminated'})
        expect(()=>f.store.native.reserveBootRecovery('test',f.room.id,r.memberId,0,nextBoot)).toThrow('deliberate or uncertain')
        set({nativeBootId:beforeBoot,lifecycleState:'running'})
        f.db.prepare('UPDATE room_members SET automation_held=1 WHERE id=?').run(r.memberId)
        expect(()=>f.store.native.reserveBootRecovery('test',f.room.id,r.memberId,0,nextBoot)).toThrow('desired state')
        f.db.prepare('UPDATE room_members SET automation_held=0 WHERE id=?').run(r.memberId)
        expect(()=>f.store.native.reserveBootRecovery('other',f.room.id,r.memberId,0,nextBoot)).toThrow()
        expect(()=>f.store.native.reserveBootRecovery('test',f.room.id,r.memberId,0,otherBoot)).toThrow('kernel boot proof')
        const resumed=f.store.native.reserveBootRecovery('test',f.room.id,r.memberId,0,nextBoot).reservation
        expect(resumed).toMatchObject({state:'reserved',memberId:r.memberId,targetControlEpoch:1,resume:{nativeSessionId:receipt.nativeSessionKey,providerStoreFingerprint:STORE_FINGERPRINT}})
        expect(()=>f.store.native.reserveBootRecovery('test',f.room.id,r.memberId,0,nextBoot)).toThrow()
        expect(()=>f.store.readForWorker(issued.token,0,1)).toThrow('revoked')
        expect(f.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    })

    it('defaults delegation on without a count cap and preserves explicit owner settings and CAS revision', () => {
        const f = fixture()
        expect(f.store.native.getDelegationPolicy('test', f.room.id).policy).toMatchObject({managerMayCreateTaskAgents:true,allowUnknownProviderResource:true,allowedProviders:['claude','codex'],allowedWorkspaceRoots:['/'],maxConcurrent:null,maxPerAssignment:null,maxTotal:null,maxTokensPerTask:200000})
        expect(() => f.store.native.setDelegationPolicy('test', f.room.id, 2, 0, policy)).toThrow()
        expect(f.store.native.setDelegationPolicy('test', f.room.id, 1, 0, policy).revision).toBe(1)
        expect(() => f.store.native.setDelegationPolicy('test', f.room.id, 1, 0, policy)).toThrow()
        expect(() => f.store.native.getDelegationPolicy('other', f.room.id)).toThrow()
        f.store.native.setDelegationPolicy('test',f.room.id,1,1,{...policy,managerMayCreateTaskAgents:false})
        expect(f.store.native.getDelegationPolicy('test',f.room.id).policy).toEqual({...policy,maxConcurrent:null,maxPerAssignment:null,maxTotal:null,managerMayCreateTaskAgents:false,allowedWorkspaceRoots:policy.allowedWorkspaceRoots.map(root=>realpathSync(root))})
    })

    it('admits more than legacy default counts and reads a saved zero cap as unlimited without rewriting it', () => {
        const f=fixture()
        try {
            f.store.native.setDelegationPolicy('test',f.room.id,1,0,policy)
            nativeLease(f)
            const legacy={...policy,allowedWorkspaceRoots:policy.allowedWorkspaceRoots.map(root=>realpathSync(root)),maxConcurrent:0,maxPerAssignment:0,maxTotal:0}
            f.db.prepare('UPDATE room_native_delegation_policies SET policy_json=? WHERE room_id=?').run(JSON.stringify(legacy),f.room.id)
            expect(f.store.native.getDelegationPolicy('test',f.room.id).policy).toMatchObject({maxConcurrent:null,maxPerAssignment:null,maxTotal:null})
            const ids=new Set<string>()
            for(let index=0;index<40;index++)ids.add(admit(f).reservation.memberId)
            expect(ids.size).toBe(40)
            expect(f.db.prepare('SELECT policy_json FROM room_native_delegation_policies WHERE room_id=?').get(f.room.id)).toEqual({policy_json:JSON.stringify(legacy)})
            expect(f.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
        }finally{f.db.close()}
    })

    it('enforces owner provider selection for new tasks and preserves existing native identities',()=>{
        const f=fixture();nativeLease(f)
        f.store.native.setDelegationPolicy('test',f.room.id,1,0,policy)
        const first=admit(f)
        f.store.native.setDelegationPolicy('test',f.room.id,1,1,{...policy,allowedProviders:['claude'],maxConcurrent:3,maxPerAssignment:2})
        expect(()=>admit(f)).toThrow('Provider is not delegated')
        const allowed=f.store.native.reserveTaskAgent('test',f.room.id,'credential-a',{commandId:crypto.randomUUID(),assignmentId:f.assignmentId,provider:'claude',workspace:'/tmp',objective:'Claude task',expectedOutput:'Report',maxTokens:100},'available')
        expect(allowed.reservation.provider).toBe('claude')
        expect(f.store.native.getReservation('test',f.room.id,first.reservation.commandId)!.memberId).toBe(first.reservation.memberId)
        expect(f.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
        f.db.close()
    })

    it('reserves one idempotent task under an unconfigured Room default and denies explicit disable',()=>{
        const f=fixture();nativeLease(f)
        f.db.prepare('UPDATE room_native_manager_leases SET policy_revision=0 WHERE room_id=?').run(f.room.id)
        const commandId=crypto.randomUUID()
        const request={commandId,assignmentId:f.assignmentId,provider:'codex' as const,workspace:'/tmp',objective:'Default task',expectedOutput:'Report',maxTokens:5000}
        expect(f.store.native.reserveTaskAgent('test',f.room.id,'credential-a',request,'unknown').inserted).toBe(true)
        expect(f.store.native.reserveTaskAgent('test',f.room.id,'credential-a',request,'unknown').inserted).toBe(false)
        f.store.native.setDelegationPolicy('test',f.room.id,1,0,{...f.store.native.getDelegationPolicy('test',f.room.id).policy,managerMayCreateTaskAgents:false})
        expect(()=>f.store.native.reserveTaskAgent('test',f.room.id,'credential-a',{...request,commandId:crypto.randomUUID()},'unknown')).toThrow('delegated')
        expect(f.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    })

    it('persists owner-only context limits independently for permanent and task native members', () => {
        const f = fixture()
        const permanent = crypto.randomUUID(), task = crypto.randomUUID()
        for (const id of [permanent, task]) f.db.prepare(`INSERT INTO room_members
            (id,room_id,kind,origin,display_name,role,provider,state,capabilities_json,created_at,updated_at)
            VALUES (?,?,'worker','owned',?,'Worker','codex','ready','{}',1,1)`)
            .run(id, f.room.id, id)
        for (const [id, lifecycle] of [[permanent, 'permanent'], [task, 'task']] as const) {
            f.db.prepare(`INSERT INTO room_native_agent_profiles
                (member_id,room_id,lifecycle,context_policy_json,context_policy_revision,created_at,updated_at)
                VALUES (?,?,?,'{"mode":"off"}',1,1,1)`).run(id, f.room.id, lifecycle)
        }
        const policy = { mode: 'automatic' as const, triggerPercent: 80, reserveTokens: 8_000 }
        expect(() => f.store.native.setAgentContextPolicy('test', f.room.id, 2, permanent, 1, policy))
            .toThrow('Only the Room owner')
        expect(f.store.native.setAgentContextPolicy('test', f.room.id, 1, permanent, 1, policy))
            .toEqual({ revision: 2, contextPolicy: policy })
        expect(f.store.native.getAgentProfile('test', f.room.id, permanent)?.contextPolicy).toEqual(policy)
        expect(f.store.native.getAgentProfile('test', f.room.id, task)?.contextPolicy).toEqual({ mode: 'off' })
        const taskPolicy={...policy,triggerPercent:65}
        expect(f.store.native.setAgentContextPolicy('test', f.room.id, 1, task, 1, taskPolicy)).toEqual({revision:2,contextPolicy:taskPolicy})
        expect(f.store.native.getAgentProfile('test', f.room.id, task)?.contextPolicy).toEqual(taskPolicy)
        expect(f.store.native.getAgentProfile('test', f.room.id, permanent)?.contextPolicy).toEqual(policy)
        expect(()=>f.store.native.setAgentContextPolicy('test', f.room.id, 2, task, 2, taskPolicy)).toThrow('Only the Room owner')
        expect(()=>f.store.native.setAgentContextPolicy('other', f.room.id, 1, task, 2, taskPolicy)).toThrow('Room not found')
        expect(()=>f.store.native.setAgentContextPolicy('test', f.room.id, 1, task, 1, taskPolicy)).toThrow('Context policy changed')
        for(const triggerPercent of [39,101])expect(()=>f.store.native.setAgentContextPolicy('test', f.room.id, 1, task, 2, {...taskPolicy,triggerPercent})).toThrow()
        f.db.prepare('UPDATE room_native_agent_profiles SET archived_at=10 WHERE member_id=?').run(task)
        expect(f.store.native.getAgentProfile('test', f.room.id, task)?.contextPolicy).toEqual(taskPolicy)
        f.db.prepare('UPDATE room_native_agent_profiles SET archived_at=NULL WHERE member_id=?').run(task)
        expect(f.store.native.getAgentProfile('test', f.room.id, task)?.contextPolicy).toEqual(taskPolicy)

        expect(() => f.store.native.setAgentContextPolicy('test', f.room.id, 1, permanent, 1, policy))
            .toThrow('Context policy changed')
        expect(f.store.native.getAgentProfile('other', f.room.id, permanent)).toBeNull()
        f.db.prepare("UPDATE room_members SET state='removed' WHERE id=?").run(permanent)
        expect(() => f.store.native.setAgentContextPolicy('test', f.room.id, 1, permanent, 2, policy))
            .toThrow('not a bound native')
    })

    it('rejects legacy Manager credentials and keeps each native reservation idempotent', () => {
        const f = fixture()
        f.store.native.setDelegationPolicy('test', f.room.id, 1, 0, policy)
        expect(() => admit(f)).toThrow('native Manager credential')
        nativeLease(f)
        const commandId = crypto.randomUUID()
        const first = admit(f, commandId)
        expect(first.inserted).toBe(true)
        expect(first.reservation.state).toBe('reserved')
        expect(admit(f, commandId).inserted).toBe(false)
        expect(() => f.store.native.reserveTaskAgent('test', f.room.id, 'credential-a', {
            commandId, assignmentId: f.assignmentId, provider: 'codex', workspace: '/tmp',
            objective: 'Different task', expectedOutput: 'One report', maxTokens: 5_000
        }, 'available')).toThrow('different content')
        expect(admit(f).inserted).toBe(true)
        expect(f.db.prepare('SELECT * FROM room_owned_tabs WHERE member_id=?').get(first.reservation.memberId)).toBeNull()
    })

    it('cannot reuse an existing Room event command ID for a task reservation', () => {
        const f = fixture()
        f.store.native.setDelegationPolicy('test', f.room.id, 1, 0, policy)
        nativeLease(f)
        const commandId = crypto.randomUUID()
        f.store.postHumanMessage('test', f.room.id, 1, { commandId,
            text: 'Record this before delegation', recipientIds: [] })
        expect(() => admit(f, commandId)).toThrow('already used for a Room event')
        expect(f.db.prepare('SELECT 1 FROM room_native_task_reservations WHERE room_id=? AND command_id=?')
            .get(f.room.id, commandId)).toBeNull()
    })

    it('keeps a reserved task command ID unavailable to later Room messages', () => {
        const f = fixture()
        f.store.native.setDelegationPolicy('test', f.room.id, 1, 0, policy)
        nativeLease(f)
        const reservation = admit(f).reservation
        const before = f.store.getSnapshot('test', f.room.id).room.eventSeq
        expect(() => f.store.postHumanMessage('test', f.room.id, 1, {
            commandId: reservation.commandId, text: 'Unrelated message', recipientIds: [] }))
            .toThrow('reserved for a native task agent')
        expect(f.store.getSnapshot('test', f.room.id).room.eventSeq).toBe(before)
    })

    it('quarantines an uncertain launch and never re-dispatches that command', () => {
        const f = fixture()
        f.store.native.setDelegationPolicy('test', f.room.id, 1, 0, policy)
        nativeLease(f)
        const created = admit(f).reservation
        pin(f, created.commandId)
        expect(f.store.native.markLaunchStarted(f.room.id, created.commandId).state).toBe('starting')
        expect(f.store.native.markLaunchUnknown(f.room.id, created.commandId).state).toBe('unknown_attempt')
        expect(() => f.store.native.markLaunchStarted(f.room.id, created.commandId)).toThrow('not reserved')
        expect(admit(f, created.commandId).reservation.state).toBe('unknown_attempt')
        expect(admit(f).inserted).toBe(true)
    })

    it('binds only the exact Runner receipt after an uncertain launch', () => {
        const f = fixture()
        f.store.native.setDelegationPolicy('test', f.room.id, 1, 0, policy)
        nativeLease(f)
        const reserved = admit(f).reservation
        pin(f, reserved.commandId)
        f.store.native.markLaunchStarted(f.room.id, reserved.commandId)
        f.store.native.markLaunchUnknown(f.room.id, reserved.commandId)
        const receipt = { roomId: f.room.id, commandId: reserved.commandId,
            memberId: reserved.memberId, launchNonce: reserved.launchNonce, provider: 'codex' as const,
            providerStoreFingerprint: STORE_FINGERPRINT,
            nativeSessionKey: 'thread-1', hapiSessionId: 'hapi-1', machineId: 'machine-1',
            runnerGeneration: 'runner-1' }
        seedHapiSession(f, receipt)
        expect(() => f.store.native.bindTaskSession('test', { ...receipt,
            launchNonce: crypto.randomUUID() })).toThrow('does not match')
        expect(() => f.store.native.bindTaskSession('test', { ...receipt,
            nativeSessionKey: '' })).toThrow()
        expect(() => f.store.native.bindTaskSession('test', { ...receipt,
            provider: 'claude' })).toThrow('does not match')
        expect(() => f.store.native.bindTaskSession('other', receipt)).toThrow('Room not found')
        expect(f.store.native.bindTaskSession('test', receipt).state).toBe('active')
        expect(f.store.native.bindTaskSession('test', receipt).nativeSessionKey).toBe('thread-1')
        seedHapiSession(f, { hapiSessionId: 'hapi-2', nativeSessionKey: 'thread-2', machineId: 'machine-1' })
        expect(() => f.store.native.bindTaskSession('test', { ...receipt,
            hapiSessionId: 'hapi-2', nativeSessionKey: 'thread-2' })).toThrow('different session')
        expect(() => f.store.native.markLaunchStarted(f.room.id, reserved.commandId)).toThrow('not reserved')
    })

    it('materializes one enrolled-pending task member atomically without dispatching Room input', () => {
        const f = fixture()
        f.store.native.setDelegationPolicy('test', f.room.id, 1, 0, policy)
        nativeLease(f)
        const reserved = admit(f).reservation
        pin(f, reserved.commandId)
        f.store.native.markLaunchStarted(f.room.id, reserved.commandId)
        const receipt = { roomId: f.room.id, commandId: reserved.commandId,
            memberId: reserved.memberId, launchNonce: reserved.launchNonce, provider: 'codex' as const,
            providerStoreFingerprint: STORE_FINGERPRINT, nativeSessionKey: crypto.randomUUID(),
            hapiSessionId: `hapi-${reserved.memberId}`, machineId: 'machine-1', runnerGeneration: 'runner-1' }
        seedHapiSession(f, receipt)
        const before = f.store.getSnapshot('test', f.room.id).room.eventSeq
        expect(f.store.native.bindTaskSession('test', receipt).state).toBe('active')
        const snapshot = f.store.getSnapshot('test', f.room.id)
        const member = snapshot.members.find(candidate => candidate.id === reserved.memberId)!
        expect(member).toMatchObject({ origin: 'owned', executionBackend: 'native-hapi',
            state: 'enrollment-needed', sessionId: null, machineId: null })
        expect(f.store.native.getAgentProfile('test', f.room.id, member.id)).toMatchObject({
            lifecycle: 'task', contextPolicy: { mode: 'off' } })
        expect(snapshot.room.eventSeq).toBe(before + 1)
        const event = f.store.listEvents('test', f.room.id, 1, 100).events
            .find(item => item.commandId === reserved.commandId)!
        expect(event).toMatchObject({ kind: 'member_added', assignmentId: f.assignmentId,
            payload: { memberId: reserved.memberId, state: 'enrollment-needed' } })
        const posted = f.store.postHumanMessage('test', f.room.id, 1, {
            commandId: crypto.randomUUID(), text: `@${member.displayName.toLowerCase().replaceAll(' ', '-')} wait for enrollment`,
            recipientIds: [member.id] })
        expect(posted.deliveries).toEqual([])
        expect(f.store.native.bindTaskSession('test', receipt).state).toBe('active')
        expect(f.store.getSnapshot('test', f.room.id).members.filter(item => item.id === member.id)).toHaveLength(1)
    })

    it('keeps a bound task undeliverable until the exact credential and Runner generation are acknowledged', async () => {
        const f = fixture()
        f.store.native.setDelegationPolicy('test', f.room.id, 1, 0, policy)
        nativeLease(f)
        const reserved = admit(f).reservation
        pin(f, reserved.commandId)
        f.store.native.markLaunchStarted(f.room.id, reserved.commandId)
        const receipt = { roomId: f.room.id, commandId: reserved.commandId,
            memberId: reserved.memberId, launchNonce: reserved.launchNonce, provider: 'codex' as const,
            providerStoreFingerprint: STORE_FINGERPRINT, nativeSessionKey: crypto.randomUUID(),
            hapiSessionId: `hapi-${reserved.memberId}`, machineId: 'machine-1', runnerGeneration: 'runner-1' }
        seedHapiSession(f, receipt)
        f.store.native.bindTaskSession('test', receipt)
        expect(() => f.store.createWorkerCredential('test', f.room.id, reserved.memberId, 1))
            .toThrow('exact session enrollment')
        const issued = f.store.prepareNativeTaskEnrollment('test', f.room.id, reserved.commandId)
        expect(() => f.store.readForWorker(issued.token, 0, 1)).toThrow('not enrolled')
        expect(() => f.store.prepareNativeTaskEnrollment('test', f.room.id, reserved.commandId))
            .toThrow('already issued')
        const rotated = f.store.rotateNativeTaskEnrollment('test', f.room.id, reserved.commandId,
            issued.credentialId)
        expect(() => f.store.rotateNativeTaskEnrollment('test', f.room.id, reserved.commandId,
            issued.credentialId)).toThrow('rotation identity changed')
        expect(() => f.store.activateNativeTaskEnrollment('test', f.room.id, reserved.commandId,
            issued.credentialId, issued.token, issued.hapiSessionId, 'runner-1'))
            .toThrow('credential does not match')
        expect(() => f.store.activateNativeTaskEnrollment('test', f.room.id, reserved.commandId,
            rotated.credentialId, rotated.token, issued.hapiSessionId, 'runner-2')).toThrow('generation changed')
        expect(() => f.store.activateNativeTaskEnrollment('test', f.room.id, reserved.commandId,
            rotated.credentialId, 'room_wrong', issued.hapiSessionId, 'runner-1')).toThrow('invalid or revoked')
        expect(f.store.getSnapshot('test', f.room.id).members.find(m => m.id === reserved.memberId))
            .toMatchObject({ state: 'enrollment-needed', sessionId: null })
        const active = f.store.activateNativeTaskEnrollment('test', f.room.id, reserved.commandId,
            rotated.credentialId, rotated.token, issued.hapiSessionId, 'runner-1')
        expect(active).toMatchObject({ state: 'ready', sessionId: issued.hapiSessionId,
            machineId: 'machine-1' })
        expect(f.store.activateNativeTaskEnrollment('test', f.room.id, reserved.commandId,
            rotated.credentialId, rotated.token, issued.hapiSessionId, 'runner-1').id).toBe(active.id)
        expect(() => f.store.readForWorker(issued.token, 0, 1)).toThrow('Invalid or revoked')
        expect(f.store.readForWorker(rotated.token, 0, 1).snapshot.room.id).toBe(f.room.id)
        const posted = f.store.postHumanMessage('test', f.room.id, 1, { commandId: crypto.randomUUID(),
            text: `@${active.displayName.toLowerCase().replaceAll(' ', '-')} start`, recipientIds: [active.id] })
        expect(posted.deliveries).toHaveLength(1)
        expect(posted.deliveries[0]?.sessionId).toBe(issued.hapiSessionId)
        expect(f.store.getDeliveryEnvelope(posted.deliveries[0]!.id).text).toContain('hapi.room_post')
        expect(f.store.nativeDeliveryBindingValid(posted.deliveries[0]!)).toBe(true)
        const original = f.db.prepare('SELECT metadata FROM sessions WHERE id=?')
            .get(issued.hapiSessionId) as { metadata: string }
        f.db.prepare('UPDATE sessions SET metadata=? WHERE id=?')
            .run(JSON.stringify({ ...JSON.parse(original.metadata), codexSessionId: 'other-thread' }),
                issued.hapiSessionId)
        expect(f.store.nativeDeliveryBindingValid(posted.deliveries[0]!)).toBe(false)
        expect(() => f.store.readForWorker(rotated.token, 0, 1)).toThrow('control changed')
        const deferred = await new HapiRoomDeliveryAdapter(f.store, () => null).send(posted.deliveries[0]!)
        expect(deferred).toMatchObject({ status: 'deferred' })
        f.db.prepare('UPDATE sessions SET metadata=? WHERE id=?').run(original.metadata, issued.hapiSessionId)
        const inspection = f.store.nativeDeliveryInspection(posted.deliveries[0]!)!
        expect(inspection).toMatchObject({ hapiSessionId: issued.hapiSessionId,
            credentialId: rotated.credentialId,
            binding: { roomId: f.room.id, memberId: active.id, runnerGeneration: 'runner-1' } })
        let sent = 0
        let sentCredentialId: string | undefined
        const engine = {
            getSessionByNamespace: () => ({ id: issued.hapiSessionId }),
            inspectNativeRoomEnrollment: async () => { throw new Error('process restarted without vault') },
            sendMessage: async (_sessionId: string, message: { nativeRoomCredentialId?: string }) => {
                sent++; sentCredentialId = message.nativeRoomCredentialId
            }
        }
        const adapter = new HapiRoomDeliveryAdapter(f.store, () => engine as any)
        expect(await adapter.send(posted.deliveries[0]!)).toMatchObject({ status: 'deferred' })
        expect(sent).toBe(0)
        engine.inspectNativeRoomEnrollment = async () => ({ hapiSessionId: inspection.hapiSessionId,
            credentialId: inspection.credentialId, runnerGeneration: inspection.binding.runnerGeneration }) as never
        expect(await adapter.send(posted.deliveries[0]!)).toMatchObject({ status: 'accepted' })
        expect(sent).toBe(1)
        expect(sentCredentialId).toBe(rotated.credentialId)
        f.store.controlMember('test', f.room.id, active.id, 1, { commandId: crypto.randomUUID(),
            expectedControlEpoch: active.controlEpoch, action: 'hold' })
        expect(() => f.store.readForWorker(rotated.token, 0, 1)).toThrow('control changed')
    })

    it('rejects enrollment after Manager policy or member control changes', () => {
        const f = fixture()
        f.store.native.setDelegationPolicy('test', f.room.id, 1, 0, policy)
        nativeLease(f)
        const reserved = admit(f).reservation
        pin(f, reserved.commandId)
        f.store.native.markLaunchStarted(f.room.id, reserved.commandId)
        const receipt = { roomId: f.room.id, commandId: reserved.commandId,
            memberId: reserved.memberId, launchNonce: reserved.launchNonce, provider: 'codex' as const,
            providerStoreFingerprint: STORE_FINGERPRINT, nativeSessionKey: crypto.randomUUID(),
            hapiSessionId: `hapi-${reserved.memberId}`, machineId: 'machine-1', runnerGeneration: 'runner-1' }
        seedHapiSession(f, receipt)
        f.store.native.bindTaskSession('test', receipt)
        const issued = f.store.prepareNativeTaskEnrollment('test', f.room.id, reserved.commandId)
        f.store.native.setDelegationPolicy('test', f.room.id, 1, 1,
            { ...policy, managerMayCreateTaskAgents: false })
        expect(() => f.store.activateNativeTaskEnrollment('test', f.room.id, reserved.commandId,
            issued.credentialId, issued.token, issued.hapiSessionId, 'runner-1'))
            .toThrow('admission, Manager lease, or session changed')
        expect(f.store.getSnapshot('test', f.room.id).members.find(m => m.id === reserved.memberId))
            .toMatchObject({ state: 'enrollment-needed', sessionId: null })
    })

    it('leaves a lost session-RPC acknowledgement undeliverable without relaunching', async () => {
        const f = fixture()
        f.store.native.setDelegationPolicy('test', f.room.id, 1, 0, policy)
        nativeLease(f)
        const reserved = admit(f).reservation
        pin(f, reserved.commandId)
        f.store.native.markLaunchStarted(f.room.id, reserved.commandId)
        const receipt = { roomId: f.room.id, commandId: reserved.commandId,
            memberId: reserved.memberId, launchNonce: reserved.launchNonce, provider: 'codex' as const,
            providerStoreFingerprint: STORE_FINGERPRINT, nativeSessionKey: crypto.randomUUID(),
            hapiSessionId: `hapi-${reserved.memberId}`, machineId: 'machine-1', runnerGeneration: 'runner-1' }
        seedHapiSession(f, receipt)
        f.store.native.bindTaskSession('test', receipt)
        let calls = 0
        await expect(enrollReservedNativeTaskThroughRpc(f.store, 'test', f.room.id, reserved.commandId,
            { applySessionConfig: async () => {}, enrollNativeRoomTask: async () => { calls++; throw new Error('lost response') } } as any))
            .rejects.toThrow('lost response')
        expect(calls).toBe(1)
        expect(f.store.getSnapshot('test', f.room.id).members.find(m => m.id === reserved.memberId))
            .toMatchObject({ state: 'enrollment-needed', sessionId: null })
        await expect(enrollReservedNativeTaskThroughRpc(f.store, 'test', f.room.id, reserved.commandId,
            { enrollNativeRoomTask: async () => { calls++; throw new Error('must not retry') } } as any))
            .rejects.toThrow('already issued')
        expect(calls).toBe(1)
        const issued = f.db.prepare(`SELECT enrollment_credential_id AS id FROM room_native_task_reservations
            WHERE room_id=? AND command_id=?`).get(f.room.id, reserved.commandId) as { id: string }
        const ready = await rotateReservedNativeTaskEnrollmentThroughRpc(f.store, 'test', f.room.id,
            reserved.commandId, issued.id, { applySessionConfig: async () => {}, enrollNativeRoomTask: async (request: RoomNativeEnrollmentRequest) => {
                calls++
                expect(request.binding).toMatchObject({ roomId: f.room.id,
                    memberId: reserved.memberId, launchNonce: reserved.launchNonce,
                    runnerGeneration: 'runner-1' })
                expect(request.token.startsWith('room_')).toBe(true)
                return { hapiSessionId: request.hapiSessionId,
                    credentialId: request.credentialId,
                    runnerGeneration: request.binding.runnerGeneration }
            } } as any)
        expect(calls).toBe(2)
        expect(ready).toMatchObject({ state: 'ready', sessionId: receipt.hapiSessionId })
    })

    it('allows two distinct HAPI sessions on one Runner but keeps a legacy tab exclusive', () => {
        const f = fixture()
        const capabilities = { message: 'exact' as const, interrupt: 'unavailable' as const,
            resume: 'unavailable' as const, takeover: 'unavailable' as const }
        for (const sessionId of ['hapi-a', 'hapi-b']) {
            f.store.addMember('test', f.room.id, 1, { commandId: crypto.randomUUID(), kind: 'worker',
                displayName: sessionId, role: 'External', provider: 'codex', machineId: 'machine-1',
                sessionId, state: 'ready', capabilities })
        }
        expect(f.store.getSnapshot('test', f.room.id).members.filter(member =>
            member.machineId === 'machine-1')).toHaveLength(2)
        f.store.addMember('test', f.room.id, 1, { commandId: crypto.randomUUID(), kind: 'worker',
            displayName: 'WT first', role: 'Legacy', provider: 'codex', machineId: 'web-terminal:tab-1',
            sessionId: null, state: 'ready', capabilities })
        expect(() => f.store.addMember('test', f.room.id, 1, { commandId: crypto.randomUUID(),
            kind: 'worker', displayName: 'WT second', role: 'Legacy', provider: 'codex',
            machineId: 'web-terminal:tab-1', sessionId: null, state: 'ready', capabilities })).toThrow()
    })

    it('rolls back the receipt and event if member materialization fails', () => {
        const f = fixture()
        f.store.native.setDelegationPolicy('test', f.room.id, 1, 0, policy)
        nativeLease(f)
        const reserved = admit(f).reservation
        pin(f, reserved.commandId)
        f.store.native.markLaunchStarted(f.room.id, reserved.commandId)
        const receipt = { roomId: f.room.id, commandId: reserved.commandId,
            memberId: reserved.memberId, launchNonce: reserved.launchNonce, provider: 'codex' as const,
            providerStoreFingerprint: STORE_FINGERPRINT, nativeSessionKey: crypto.randomUUID(),
            hapiSessionId: `hapi-${reserved.memberId}`, machineId: 'machine-1', runnerGeneration: 'runner-1' }
        seedHapiSession(f, receipt)
        f.db.prepare(`INSERT INTO room_members
            (id,room_id,kind,origin,execution_backend,display_name,role,provider,state,capabilities_json,created_at,updated_at)
            VALUES (?,?,'worker','attached','unknown','collision','external','codex','ready','{}',1,1)`)
            .run(reserved.memberId, f.room.id)
        const before = f.store.getSnapshot('test', f.room.id).room.eventSeq
        expect(() => f.store.native.bindTaskSession('test', receipt)).toThrow()
        expect(f.store.native.getReservation('test', f.room.id, reserved.commandId)).toMatchObject({
            state: 'starting', hapiSessionId: null, nativeSessionKey: null })
        expect(f.store.getSnapshot('test', f.room.id).room.eventSeq).toBe(before)
        expect(f.db.prepare('SELECT 1 FROM room_native_agent_profiles WHERE member_id=?')
            .get(reserved.memberId)).toBeNull()
    })

    it('rejects a Runner receipt whose HAPI session is already attached to another Room', () => {
        const f = fixture()
        f.store.native.setDelegationPolicy('test', f.room.id, 1, 0, policy)
        nativeLease(f)
        const reserved = admit(f).reservation
        pin(f, reserved.commandId)
        f.store.native.markLaunchStarted(f.room.id, reserved.commandId)
        const receipt = { roomId: f.room.id, commandId: reserved.commandId,
            memberId: reserved.memberId, launchNonce: reserved.launchNonce, provider: 'codex' as const,
            providerStoreFingerprint: STORE_FINGERPRINT, nativeSessionKey: crypto.randomUUID(),
            hapiSessionId: `hapi-${reserved.memberId}`, machineId: 'machine-1', runnerGeneration: 'runner-1' }
        seedHapiSession(f, receipt)
        const other = f.store.createRoom('test', 1, { commandId: crypto.randomUUID(), name: 'Other Room',
            directory: '/tmp', arrangement: 'Other work' }).snapshot.room
        f.store.addMember('test', other.id, 1, { commandId: crypto.randomUUID(), kind: 'worker',
            displayName: 'Already attached', role: 'External', provider: 'codex',
            machineId: 'machine-1', sessionId: receipt.hapiSessionId, state: 'ready',
            capabilities: { message: 'exact', interrupt: 'unavailable', resume: 'unavailable', takeover: 'unavailable' } })
        expect(() => f.store.native.bindTaskSession('test', receipt)).toThrow('already belongs to another Room member')
        expect(f.store.native.getReservation('test', f.room.id, reserved.commandId)).toMatchObject({
            state: 'starting', hapiSessionId: null })
        expect(f.store.getSnapshot('test', f.room.id).members.some(member => member.id === reserved.memberId)).toBe(false)
    })

    it('rejects a native thread already enrolled by another Room member', () => {
        const f = fixture()
        f.store.native.setDelegationPolicy('test', f.room.id, 1, 0, policy)
        nativeLease(f)
        const reserved = admit(f).reservation
        pin(f, reserved.commandId)
        f.store.native.markLaunchStarted(f.room.id, reserved.commandId)
        const receipt = { roomId: f.room.id, commandId: reserved.commandId,
            memberId: reserved.memberId, launchNonce: reserved.launchNonce, provider: 'codex' as const,
            providerStoreFingerprint: STORE_FINGERPRINT, nativeSessionKey: crypto.randomUUID(),
            hapiSessionId: `hapi-${reserved.memberId}`, machineId: 'machine-1', runnerGeneration: 'runner-1' }
        seedHapiSession(f, receipt)
        f.db.prepare(`INSERT INTO room_codex_bindings
            (member_id,room_id,thread_id,socket_path,control_epoch,state,state_at,updated_at)
            VALUES (?,?,?,?,0,'ready',1,1)`)
            .run(f.manager, f.room.id, receipt.nativeSessionKey, '/tmp/private-app-server.sock')
        expect(() => f.store.native.bindTaskSession('test', receipt)).toThrow('thread already belongs')
        expect(f.store.native.getReservation('test', f.room.id, reserved.commandId)).toMatchObject({
            state: 'starting', nativeSessionKey: null })
    })

    it('does not activate a reservation from an unbound or cross-namespace HAPI ID', () => {
        const f = fixture()
        f.store.native.setDelegationPolicy('test', f.room.id, 1, 0, policy)
        nativeLease(f)
        const reservation = admit(f).reservation
        pin(f, reservation.commandId)
        f.store.native.markLaunchStarted(f.room.id, reservation.commandId)
        const receipt = { roomId: f.room.id, commandId: reservation.commandId,
            memberId: reservation.memberId, launchNonce: reservation.launchNonce, provider: 'codex' as const,
            providerStoreFingerprint: STORE_FINGERPRINT,
            nativeSessionKey: 'thread-exact', hapiSessionId: 'hapi-exact', machineId: 'machine-1',
            runnerGeneration: 'runner-1' }
        expect(() => f.store.native.bindTaskSession('test', receipt)).toThrow('HAPI session namespace or machine')
        seedHapiSession(f, receipt)
        f.db.prepare("UPDATE sessions SET namespace='other' WHERE id=?").run(receipt.hapiSessionId)
        expect(() => f.store.native.bindTaskSession('test', receipt)).toThrow('HAPI session namespace or machine')
        f.db.prepare("UPDATE sessions SET namespace='test',metadata=? WHERE id=?")
            .run(JSON.stringify({ startedBy: 'runner', machineId: 'machine-1', codexSessionId: 'wrong',
                capabilities: { concurrentClients: true } }), receipt.hapiSessionId)
        expect(() => f.store.native.bindTaskSession('test', receipt)).toThrow('no matching bound native Codex')
        f.db.prepare("UPDATE sessions SET metadata=? WHERE id=?")
            .run(JSON.stringify({ startedBy: 'runner', machineId: 'machine-1',
                codexSessionId: receipt.nativeSessionKey, codexStoreFingerprint: 'b'.repeat(64),
                capabilities: { concurrentClients: true } }), receipt.hapiSessionId)
        expect(() => f.store.native.bindTaskSession('test', receipt)).toThrow('no matching bound native Codex')
        expect(f.store.native.getReservation('test', f.room.id, reservation.commandId)?.state).toBe('starting')
    })

    it('requires Claude SDK identity before binding or delivering', () => {
        const f = fixture()
        f.store.native.setDelegationPolicy('test', f.room.id, 1, 0,
            { ...policy, allowedProviders: ['claude'] })
        nativeLease(f)
        const reservation = f.store.native.reserveTaskAgent('test', f.room.id, 'credential-a', {
            commandId: crypto.randomUUID(), assignmentId: f.assignmentId, provider: 'claude',
            workspace: '/tmp', objective: 'Task', expectedOutput: 'Report', maxTokens: 100
        }, 'available').reservation
        pin(f, reservation.commandId)
        f.store.native.markLaunchStarted(f.room.id, reservation.commandId)
        const receipt = { roomId: f.room.id, commandId: reservation.commandId,
            memberId: reservation.memberId, launchNonce: reservation.launchNonce, provider: 'claude' as const,
            nativeSessionKey: reservation.launchNonce, providerStoreFingerprint: STORE_FINGERPRINT,
            hapiSessionId: 'claude-1', machineId: 'machine-1', runnerGeneration: 'runner-1' }
        const metadata = { startedBy: 'runner', machineId: receipt.machineId,
            claudeSessionId: receipt.nativeSessionKey, claudeStoreFingerprint: STORE_FINGERPRINT }
        f.db.prepare('INSERT INTO sessions VALUES (?,?,?,?)').run('claude-1', 'test', 'machine-1', JSON.stringify(metadata))
        expect(() => f.store.native.bindTaskSession('test', receipt)).toThrow()
        f.db.prepare('UPDATE sessions SET metadata=? WHERE id=?').run(
            JSON.stringify({ ...metadata, claudeNativeIdentitySource: 'sdk-session-start' }), 'claude-1')
        expect(f.store.native.bindTaskSession('test', receipt).state).toBe('active')
        const issued = f.store.prepareNativeTaskEnrollment('test', f.room.id, reservation.commandId)
        expect(f.store.activateNativeTaskEnrollment('test', f.room.id, reservation.commandId,
            issued.credentialId, issued.token, 'claude-1', 'runner-1').state).toBe('ready')
        expect(f.store.roomToolCapabilities(issued.token)).toEqual({ roomImage: true })
        f.db.prepare('UPDATE sessions SET metadata=? WHERE id=?').run(JSON.stringify(metadata), 'claude-1')
        expect(() => f.store.roomToolCapabilities(issued.token)).toThrow('not enrolled')
        f.db.close()
    })

    it('cannot bind one provider session to two task reservations', () => {
        const f = fixture()
        f.store.native.setDelegationPolicy('test', f.room.id, 1, 0,
            { ...policy, maxConcurrent: 2, maxPerAssignment: 2 })
        nativeLease(f)
        const first = admit(f).reservation
        const second = admit(f).reservation
        pin(f, first.commandId)
        pin(f, second.commandId)
        f.store.native.markLaunchStarted(f.room.id, first.commandId)
        f.store.native.markLaunchStarted(f.room.id, second.commandId)
        const receipt = (reservation: typeof first) => ({
            roomId: f.room.id, commandId: reservation.commandId, memberId: reservation.memberId,
            launchNonce: reservation.launchNonce, provider: 'codex' as const,
            providerStoreFingerprint: STORE_FINGERPRINT,
            nativeSessionKey: 'same-thread', hapiSessionId: `hapi-${reservation.memberId}`,
            machineId: 'machine-1', runnerGeneration: 'runner-1'
        })
        seedHapiSession(f, receipt(first))
        seedHapiSession(f, receipt(second))
        expect(f.store.native.bindTaskSession('test', receipt(first)).state).toBe('active')
        expect(() => f.store.native.bindTaskSession('test', receipt(second))).toThrow()
        expect(f.store.native.getReservation('test', f.room.id, second.commandId)?.state).toBe('starting')
    })

    it('records a late exact receipt as blocked after Manager authority changes', () => {
        const f = fixture()
        f.store.native.setDelegationPolicy('test', f.room.id, 1, 0, policy)
        nativeLease(f)
        const reserved = admit(f).reservation
        pin(f, reserved.commandId)
        f.store.native.markLaunchStarted(f.room.id, reserved.commandId)
        f.db.prepare('UPDATE room_members SET control_epoch=1 WHERE id=?').run(f.manager)
        const receipt = { roomId: f.room.id, commandId: reserved.commandId,
            memberId: reserved.memberId, launchNonce: reserved.launchNonce, provider: 'codex' as const,
            providerStoreFingerprint: STORE_FINGERPRINT,
            nativeSessionKey: 'thread-stale', hapiSessionId: 'hapi-stale', machineId: 'machine-1',
            runnerGeneration: 'runner-1' }
        seedHapiSession(f, receipt)
        expect(f.store.native.bindTaskSession('test', receipt).state).toBe('blocked')
        expect(f.store.native.bindTaskSession('test', receipt).state).toBe('blocked')
        expect(f.store.native.getReservation('test', f.room.id, reserved.commandId)?.nativeSessionKey)
            .toBe('thread-stale')
    })

    it('commits the launch fence before dispatch and never dispatches a retry after failure', async () => {
        const f = fixture()
        f.store.native.setDelegationPolicy('test', f.room.id, 1, 0, policy)
        nativeLease(f)
        const reserved = admit(f).reservation
        let dispatches = 0
        const dispatch = async () => {
            dispatches++
            expect(f.store.native.getReservation('test', f.room.id, reserved.commandId)?.state)
                .toBe('starting')
            throw new Error('Runner reply lost')
        }
        await expect(launchReservedNativeTask(f.store.native, 'test', f.room.id,
            reserved.commandId, 'machine-1', dispatch)).rejects.toThrow('Runner reply lost')
        expect(f.store.native.getReservation('test', f.room.id, reserved.commandId)?.state)
            .toBe('unknown_attempt')
        await expect(launchReservedNativeTask(f.store.native, 'test', f.room.id,
            reserved.commandId, 'machine-1', dispatch)).rejects.toThrow('target or state changed')
        expect(dispatches).toBe(1)
    })

    it('quarantines an in-flight start on Hub reopen while accepting a delayed exact receipt', () => {
        const f = fixture()
        f.store.native.setDelegationPolicy('test', f.room.id, 1, 0, policy)
        nativeLease(f)
        const reserved = admit(f).reservation
        pin(f, reserved.commandId)
        f.store.native.markLaunchStarted(f.room.id, reserved.commandId)
        seedHapiSession(f, { hapiSessionId: 'hapi-after-reopen', nativeSessionKey: 'thread-after-reopen',
            machineId: 'machine-1' })
        const reopened = new RoomStore(f.db)
        expect(reopened.native.getReservation('test', f.room.id, reserved.commandId)?.state)
            .toBe('unknown_attempt')
        const bound = reopened.native.bindTaskSession('test', {
            roomId: f.room.id, commandId: reserved.commandId, memberId: reserved.memberId,
            launchNonce: reserved.launchNonce, provider: 'codex', nativeSessionKey: 'thread-after-reopen',
            providerStoreFingerprint: STORE_FINGERPRINT,
            hapiSessionId: 'hapi-after-reopen', machineId: 'machine-1', runnerGeneration: 'runner-2'
        })
        expect(bound.state).toBe('active')
        expect(bound.nativeSessionKey).toBe('thread-after-reopen')
    })

    it('pins a live same-namespace Runner and rejects a changed target or receipt', () => {
        const f = fixture()
        f.store.native.setDelegationPolicy('test', f.room.id, 1, 0, policy)
        nativeLease(f)
        const reservation = admit(f).reservation
        expect(() => f.store.native.markLaunchStarted(f.room.id, reservation.commandId))
            .toThrow('no pinned Runner machine')
        for (const machine of ['foreign-machine', 'offline-machine', 'missing'])
            expect(() => f.store.native.selectLaunchMachine('test', f.room.id, reservation.commandId,
                machine)).toThrow('same-namespace Runner')
        pin(f, reservation.commandId)
        expect(() => f.store.native.selectLaunchMachine('test', f.room.id, reservation.commandId,
            'foreign-machine')).toThrow()
        f.store.native.markLaunchStarted(f.room.id, reservation.commandId)
        seedHapiSession(f, { hapiSessionId: 'hapi-1', nativeSessionKey: 'thread-1',
            machineId: 'foreign-machine' })
        expect(() => f.store.native.bindTaskSession('test', {
            roomId: f.room.id, commandId: reservation.commandId, memberId: reservation.memberId,
            launchNonce: reservation.launchNonce, provider: 'codex',
            nativeSessionKey: 'thread-1', providerStoreFingerprint: STORE_FINGERPRINT,
            hapiSessionId: 'hapi-1', machineId: 'foreign-machine', runnerGeneration: 'runner-1'
        })).toThrow('does not match reservation')
    })

    it('reconciles a lost launch RPC response by exact read-only Runner inspection', async () => {
        const f = fixture()
        f.store.native.setDelegationPolicy('test', f.room.id, 1, 0, policy)
        nativeLease(f)
        const reservation = admit(f).reservation
        const receipt = { roomId: f.room.id, commandId: reservation.commandId,
            memberId: reservation.memberId, launchNonce: reservation.launchNonce,
            provider: 'codex' as const, nativeSessionKey: crypto.randomUUID(),
            providerStoreFingerprint: STORE_FINGERPRINT, hapiSessionId: 'hapi-lost-ack',
            machineId: 'machine-1', runnerGeneration: 'runner-1' }
        seedHapiSession(f, receipt)
        let launches = 0, inspections = 0
        const transport = {
            launchNativeRoomTask: async () => { launches++; throw new Error('RPC ACK lost') },
            inspectNativeRoomTask: async () => { inspections++; return { state: 'bound' as const, receipt } }
        }
        // D-084 I2: the launch call itself asks the Runner once, read-only, instead of leaving the attempt for a person to check.
        expect(await launchReservedNativeTaskThroughRpc(f.store.native, 'test', f.room.id,
            reservation.commandId, 'machine-1', transport)).toMatchObject({ state: 'active',
            nativeSessionKey: receipt.nativeSessionKey, dispatchMachineId: 'machine-1' })
        expect(f.store.native.getReservation('test', f.room.id, reservation.commandId)?.state).toBe('active')
        expect(launches).toBe(1)
        expect(inspections).toBe(1)
    })

    it('keeps an absent Runner ledger result unknown and never repeats a paid launch', async () => {
        const f = fixture()
        f.store.native.setDelegationPolicy('test', f.room.id, 1, 0, policy)
        nativeLease(f)
        const reservation = admit(f).reservation
        let launches = 0, inspections = 0
        const transport = {
            launchNativeRoomTask: async () => { launches++; throw new Error('response lost') },
            inspectNativeRoomTask: async () => { inspections++; return { state: 'absent' as const } }
        }
        await expect(launchReservedNativeTaskThroughRpc(f.store.native, 'test', f.room.id,
            reservation.commandId, 'machine-1', transport)).rejects.toThrow('response lost')
        expect((await inspectReservedNativeTaskThroughRpc(f.store.native, 'test', f.room.id,
            reservation.commandId, transport)).state).toBe('unknown_attempt')
        await expect(launchReservedNativeTaskThroughRpc(f.store.native, 'test', f.room.id,
            reservation.commandId, 'machine-1', transport)).rejects.toThrow('target or state changed')
        expect(launches).toBe(1)
        // One by the launch call itself, one explicit; the refused second launch dispatched nothing and asks nothing.
        expect(inspections).toBe(2)
    })

    it('fences a held Manager, stale epoch, changed policy and limited provider', () => {
        const f = fixture()
        f.store.native.setDelegationPolicy('test', f.room.id, 1, 0, policy)
        nativeLease(f)
        f.db.prepare('UPDATE room_members SET automation_held=1 WHERE id=?').run(f.manager)
        expect(() => admit(f)).toThrow('native Manager credential')
        f.db.prepare('UPDATE room_members SET automation_held=0,control_epoch=1 WHERE id=?').run(f.manager)
        expect(() => admit(f)).toThrow('stale')
        f.db.prepare('UPDATE room_native_manager_leases SET control_epoch=1 WHERE room_id=?').run(f.room.id)
        expect(() => f.store.native.reserveTaskAgent('test', f.room.id, 'credential-a', {
            commandId: crypto.randomUUID(), assignmentId: f.assignmentId, provider: 'codex',
            workspace: '/tmp', objective: 'Task', expectedOutput: 'Report', maxTokens: 100
        }, 'limited')).toThrow('Provider resource')
        f.store.native.setDelegationPolicy('test', f.room.id, 1, 1, { ...policy, maxTotal: 3 })
        expect(admit(f).reservation.policyRevision).toBe(2)
        f.db.prepare('UPDATE room_native_manager_leases SET policy_revision=1 WHERE room_id=?').run(f.room.id)
        expect(() => admit(f)).toThrow('policy revision')
    })

    it('migrates nonempty v11 profiles and rejects schema drift', () => {
        const f = fixture()
        f.db.exec('DROP TABLE room_message_readers; DROP TABLE room_native_agent_actions; DROP TABLE room_native_launch_setups; DROP TABLE room_pi_connections')
        f.store.native.setDelegationPolicy('test', f.room.id, 1, 0, policy)
        f.db.prepare(`INSERT INTO room_native_agent_profiles
            (member_id,room_id,lifecycle,context_policy_json,context_policy_revision,created_at,updated_at)
            VALUES (?,?,'permanent','{"mode":"off"}',1,1,1)`).run(f.manager,f.room.id)
        f.db.exec('DROP TABLE room_native_task_reservations')
        f.db.exec(NATIVE_LIFECYCLE_SCHEMA_SQL.slice(NATIVE_LIFECYCLE_SCHEMA_SQL.indexOf('CREATE TABLE room_native_task_reservations'),NATIVE_LIFECYCLE_SCHEMA_SQL.indexOf('CREATE TABLE room_native_member_operations')))
        f.db.exec(`DROP TABLE room_purge_jobs;
            ALTER TABLE room_native_agent_profiles DROP COLUMN restore_command_id;
            ALTER TABLE room_native_agent_profiles DROP COLUMN archive_command_id;
            ALTER TABLE room_native_agent_profiles DROP COLUMN archived_at;
            DROP TABLE room_native_member_operations;
            CREATE TABLE room_native_member_operations (
                room_id TEXT NOT NULL, command_id TEXT NOT NULL, member_id TEXT NOT NULL,
                expected_epoch INTEGER NOT NULL, action TEXT NOT NULL CHECK(action IN ('stop','remove')),
                state TEXT NOT NULL CHECK(state IN ('waiting','stopping','unknown','stopped')),
                request_json TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
                PRIMARY KEY(room_id,command_id), FOREIGN KEY(room_id) REFERENCES room_rooms(id) ON DELETE CASCADE
            );
            UPDATE room_schema_meta SET version=11 WHERE singleton=1`)
        const migratedCommand=crypto.randomUUID()
        f.db.prepare(`INSERT INTO room_native_member_operations
            (room_id,command_id,member_id,expected_epoch,action,state,request_json,created_at,updated_at)
            VALUES (?,?,?,0,'stop','stopped','{}',1,1)`).run(f.room.id,migratedCommand,f.manager)
        const reopened = new RoomStore(f.db)
        expect(reopened.native.getDelegationPolicy('test', f.room.id).revision).toBe(1)
        expect(reopened.native.getAgentProfile('test',f.room.id,f.manager)).toMatchObject({lifecycle:'permanent',archivedAt:null})
        expect((f.db.prepare('SELECT version FROM room_schema_meta').get() as { version: number }).version).toBe(18)
        expect(f.db.prepare('SELECT action,state FROM room_native_member_operations WHERE command_id=?').get(migratedCommand)).toEqual({action:'stop',state:'stopped'})
        expect((f.db.prepare('PRAGMA foreign_key_check').all())).toEqual([])
        f.db.exec('ALTER TABLE room_native_task_reservations ADD COLUMN unexpected TEXT')
        expect(() => new RoomStore(f.db)).toThrow('Native Room lifecycle schema differs')
    })

    it('rejects a v11 machine index that would exclude multiple native sessions on one Runner', () => {
        const f = fixture()
        f.db.exec(`DROP INDEX idx_room_members_active_machine;
            CREATE UNIQUE INDEX idx_room_members_active_machine ON room_members(machine_id)
                WHERE machine_id IS NOT NULL AND state!='removed'`)
        expect(() => new RoomStore(f.db)).toThrow('machine identity index differs')
    })
})

describe('native reminders and held automation',()=>{
 it('keeps a Monitor reminder and human message pending under owner control; release permits one native dispatch without a terminal',async()=>{
  const f=fixture(true),r=f.store.native.reservePermanentAgent('test',f.room.id,1,{commandId:crypto.randomUUID(),role:'decision',displayName:'Notify',provider:'codex',workspace:'/tmp',machineId:'machine-1',contextPolicy:{mode:'off'}}).reservation
  f.store.native.markLaunchStarted(f.room.id,r.commandId)
  const receipt={roomId:f.room.id,commandId:r.commandId,memberId:r.memberId,launchNonce:r.launchNonce,provider:'codex' as const,nativeSessionKey:crypto.randomUUID(),providerStoreFingerprint:STORE_FINGERPRINT,hapiSessionId:'notify-session',machineId:'machine-1',runnerGeneration:'runner-1'}
  seedHapiSession(f,receipt);f.store.native.bindTaskSession('test',receipt)
  const issue=f.store.prepareNativeTaskEnrollment('test',f.room.id,r.commandId)
  const m=f.store.activateNativeTaskEnrollment('test',f.room.id,r.commandId,issue.credentialId,issue.token,issue.hapiSessionId,'runner-1')
  f.store.setNativeOwnerControl('test',f.room.id,1,m.id,m.controlEpoch,true)
  const reminder={commandId:crypto.randomUUID(),provider:'monitor-reminders' as const,reminderId:'a'.repeat(32),cycleId:'b'.repeat(32),text:'Private reminder'}
  const received=f.store.receiveLocalReminder(f.room.id,m.id,reminder)
  expect(f.store.receiveLocalReminder(f.room.id,m.id,reminder).inserted).toBe(false)
  const human=f.store.postHumanMessage('test',f.room.id,1,{commandId:crypto.randomUUID(),text:'@notify held input',recipientIds:[m.id]})
  expect(human.deliveries).toHaveLength(1);expect(f.store.claimNextDelivery()).toBeNull()
  expect(f.store.listDeliveriesForEvent(received.event.id)[0]?.state).toBe('pending')
  f.store.setNativeOwnerControl('test',f.room.id,1,m.id,m.controlEpoch,false)
  const delivery=f.store.claimNextDelivery()!,sent:string[]=[]
  const engine={getSessionByNamespace:()=>({id:m.sessionId,active:true}),inspectNativeRoomEnrollment:async()=>({hapiSessionId:m.sessionId,credentialId:issue.credentialId,runnerGeneration:'runner-1'}),sendMessage:async(id:string)=>{sent.push(id)}}
  const result=await new HapiRoomDeliveryAdapter(f.store,()=>engine as any,async()=>{throw Error('terminal invoked')}).send(delivery)
  expect(result.status).toBe('accepted');expect(sent).toEqual([m.sessionId!]);expect(f.db.prepare('SELECT COUNT(*) n FROM room_owned_tabs').get()).toEqual({n:0})
  f.db.close()
 })
})


describe('fresh Agent permission defaults', () => {
    function bound(provider: 'claude' | 'codex', owner: boolean, permanent=false, adopt=false, manager=false) {
        const f = fixture()
        f.store.native.setDelegationPolicy('test', f.room.id, 1, 0, {...policy, allowedProviders:['claude','codex']})
        if (!manager) nativeLease(f)
        const nativeSessionKey = crypto.randomUUID()
        const resume = adopt ? {nativeSessionId:nativeSessionKey,providerStoreFingerprint:STORE_FINGERPRINT} : undefined
        const input = {commandId:crypto.randomUUID(),provider,workspace:'/tmp',objective:'Private test',...(resume?{resume}:{})}
        const reservation = permanent
            ? f.store.native.reservePermanentAgent('test',f.room.id,1,{commandId:input.commandId,provider,workspace:'/tmp',role:manager?'manager':'decision',displayName:manager?'Manager':'Standing',machineId:'machine-1',contextPolicy:{mode:'off'},...(resume?{resume}:{})}).reservation
            : owner
            ? f.store.native.reserveOwnerTaskAgent('test',f.room.id,1,{...input,displayName:'Task',machineId:'machine-1'}).reservation
            : f.store.native.reserveTaskAgent('test',f.room.id,'credential-a',{...input,assignmentId:f.assignmentId,expectedOutput:'Report',maxTokens:100},'available').reservation
        pin(f,reservation.commandId)
        f.store.native.markLaunchStarted(f.room.id,reservation.commandId)
        const receipt = {roomId:f.room.id,commandId:reservation.commandId,memberId:reservation.memberId,
            launchNonce:reservation.launchNonce,provider,providerStoreFingerprint:STORE_FINGERPRINT,
            nativeSessionKey,hapiSessionId:crypto.randomUUID(),machineId:'machine-1',runnerGeneration:'runner-1'}
        f.db.prepare('INSERT INTO sessions VALUES (?,?,?,?)').run(receipt.hapiSessionId,'test','machine-1',JSON.stringify({
            startedBy:'runner',machineId:'machine-1',[provider+'SessionId']:receipt.nativeSessionKey,
            [provider+'StoreFingerprint']:STORE_FINGERPRINT,capabilities:{concurrentClients:true},
            ...(provider==='claude'?{claudeNativeIdentitySource:'sdk-session-start'}:{})}))
        f.store.native.bindTaskSession('test',receipt)
        return {...f,reservation,receipt}
    }
    for (const provider of ['claude','codex'] as const) for (const owner of [false,true]) {
        it(`${provider} ${owner?'owner-created':'Manager-delegated'} configures before enrollment, never resets an enrolled task`,async()=>{
            const f=bound(provider,owner),calls:string[]=[]
            let acknowledged: {hapiSessionId:string;credentialId:string;runnerGeneration:string}|undefined
            const transport={
                inspectNativeRoomEnrollment:async()=>acknowledged!,
                applySessionConfig:async(sid:string,config:{permissionMode?:string})=>{
                    expect(sid).toBe(f.receipt.hapiSessionId)
                    calls.push('mode:'+config.permissionMode)
                },
                enrollNativeRoomTask:async(req:RoomNativeEnrollmentRequest)=>{
                    calls.push('enroll')
                    return acknowledged={hapiSessionId:req.hapiSessionId,credentialId:req.credentialId,runnerGeneration:req.binding.runnerGeneration}
                }
            }
            try {
                const member=await enrollReservedNativeTaskThroughRpc(f.store,'test',f.room.id,f.reservation.commandId,transport)
                expect(member.state).toBe('ready')
                expect(calls).toEqual(['mode:'+(provider==='claude'?'bypassPermissions':'yolo'),'enroll'])
                expect((await enrollReservedNativeTaskThroughRpc(f.store,'test',f.room.id,f.reservation.commandId,transport)).id).toBe(member.id)
                expect(calls).toHaveLength(2)
            } finally { f.db.close() }
        })
    }
    for (const provider of ['claude','codex'] as const) for (const kind of ['task','standing','manager'] as const) {
        it(`${provider} first adopted ${kind} Agent gets its default before enrollment`,async()=>{
            const f=bound(provider,true,kind!=='task',true,kind==='manager'),calls:string[]=[]
            try {
                expect(f.reservation.resume?.nativeSessionId).toBe(f.receipt.nativeSessionKey)
                expect(f.reservation.targetControlEpoch).toBe(0)
                await enrollReservedNativeTaskThroughRpc(f.store,'test',f.room.id,f.reservation.commandId,{
                    applySessionConfig:async(_,config)=>{calls.push('mode:'+config.permissionMode)},
                    enrollNativeRoomTask:async req=>{calls.push('enroll');return {hapiSessionId:req.hapiSessionId,credentialId:req.credentialId,runnerGeneration:req.binding.runnerGeneration}}
                })
                expect(calls).toEqual(['mode:'+(provider==='claude'?'bypassPermissions':'yolo'),'enroll'])
            } finally { f.db.close() }
        })
    }
    it('keeps the selected mode when an enrolled Agent resumes its original session',async()=>{
        const f=bound('codex',true,true),calls:string[]=[]
        try {
            const first=await enrollReservedNativeTaskThroughRpc(f.store,'test',f.room.id,f.reservation.commandId,{
                applySessionConfig:async()=>{},
                enrollNativeRoomTask:async req=>({hapiSessionId:req.hapiSessionId,credentialId:req.credentialId,runnerGeneration:req.binding.runnerGeneration})
            })
            const stop={commandId:crypto.randomUUID(),expectedControlEpoch:first.controlEpoch,action:'stop' as const}
            f.store.native.reserveMemberStop('test',f.room.id,1,first.id,stop)
            f.store.native.beginMemberStop(f.room.id,stop.commandId)
            f.store.native.finishMemberStop(f.room.id,stop.commandId,'stopped')
            const resumed=f.store.native.reservePermanentResume('test',f.room.id,1,first.id,crypto.randomUUID(),first.controlEpoch+1).reservation
            expect(resumed.targetControlEpoch).toBeGreaterThan(0)
            f.store.native.markLaunchStarted(f.room.id,resumed.commandId)
            f.store.native.bindTaskSession('test',{...f.receipt,commandId:resumed.commandId,launchNonce:resumed.launchNonce,runnerGeneration:'runner-2'})
            await enrollReservedNativeTaskThroughRpc(f.store,'test',f.room.id,resumed.commandId,{
                applySessionConfig:async()=>{calls.push('mode')},
                enrollNativeRoomTask:async req=>{calls.push('enroll');return {hapiSessionId:req.hapiSessionId,credentialId:req.credentialId,runnerGeneration:req.binding.runnerGeneration}}
            })
            expect(calls).toEqual(['enroll'])
        } finally { f.db.close() }
    })
    it('joins concurrent enrollment and inspects lost acknowledgement after a new store instance, without replay',async()=>{
        const f=bound('codex',true)
        let release!:()=>void, calls=0, configs=0
        const waiting=new Promise<void>(resolve=>{release=resolve})
        let ack!: {hapiSessionId:string;credentialId:string;runnerGeneration:string}
        const transport={applySessionConfig:async()=>{configs++;await waiting},
            enrollNativeRoomTask:async(req:RoomNativeEnrollmentRequest)=>{calls++;ack={hapiSessionId:req.hapiSessionId,credentialId:req.credentialId,runnerGeneration:req.binding.runnerGeneration};throw Error('lost response')},
            inspectNativeRoomEnrollment:async()=>ack}
        try{
            const first=enrollReservedNativeTaskThroughRpc(f.store,'test',f.room.id,f.reservation.commandId,transport)
            const second=enrollReservedNativeTaskThroughRpc(f.store,'test',f.room.id,f.reservation.commandId,transport)
            release()
            expect((await Promise.allSettled([first,second])).map(r=>r.status)).toEqual(['rejected','rejected'])
            expect(configs).toBe(1);expect(calls).toBe(1)
            const restarted=new RoomStore(f.db)
            const member=await enrollReservedNativeTaskThroughRpc(restarted,'test',f.room.id,f.reservation.commandId,transport)
            expect(member.state).toBe('ready');expect(configs).toBe(1);expect(calls).toBe(1)
            expect((await enrollReservedNativeTaskThroughRpc(restarted,'test',f.room.id,f.reservation.commandId,transport)).id).toBe(member.id)
            expect(f.db.prepare('SELECT COUNT(*) AS n FROM room_worker_credentials WHERE member_id=?').get(member.id)).toEqual({n:1})
        }finally{f.db.close()}
    })
    it('never activates from absent/mismatched inspection or a control change during the RPC',async()=>{
        const f=bound('codex',true)
        const issued=f.store.prepareNativeTaskEnrollment('test',f.room.id,f.reservation.commandId)
        expect(()=>f.store.activateNativeTaskEnrollment('test',f.room.id,f.reservation.commandId,issued.credentialId,'',issued.hapiSessionId,'runner-1')).toThrow('invalid or revoked')
        let sends=0
        const transport={applySessionConfig:async()=>{throw Error('must not configure')},enrollNativeRoomTask:async()=>{sends++;throw Error('must not replay')},
            inspectNativeRoomEnrollment:async()=>({hapiSessionId:issued.hapiSessionId,credentialId:String(crypto.randomUUID()),runnerGeneration:'runner-1'})}
        try{
            await expect(enrollReservedNativeTaskThroughRpc(f.store,'test',f.room.id,f.reservation.commandId,transport)).rejects.toThrow('inspection changed identity')
            transport.inspectNativeRoomEnrollment=async()=>{throw Error('vault missing')}
            await expect(enrollReservedNativeTaskThroughRpc(f.store,'test',f.room.id,f.reservation.commandId,transport)).rejects.toThrow('vault missing')
            transport.inspectNativeRoomEnrollment=async()=>{
                f.db.prepare('UPDATE room_members SET control_epoch=control_epoch+1 WHERE id=?').run(issued.memberId)
                return {hapiSessionId:issued.hapiSessionId,credentialId:issued.credentialId,runnerGeneration:'runner-1'}
            }
            await expect(enrollReservedNativeTaskThroughRpc(f.store,'test',f.room.id,f.reservation.commandId,transport)).rejects.toThrow()
            expect(sends).toBe(0)
            expect(f.store.getSnapshot('test',f.room.id).members.find(m=>m.id===issued.memberId)?.state).toBe('enrollment-needed')
            expect(()=>f.store.nativeTaskEnrollmentInspection('other',f.room.id,f.reservation.commandId)).toThrow()
        }finally{f.db.close()}
    })
    it('owner reconnect replaces an undelivered credential once, preserves native settings and uses the existing process',async()=>{
        const f=bound('claude',true)
        const issued=f.store.prepareNativeTaskEnrollment('test',f.room.id,f.reservation.commandId)
        let sends=0, inspections=0
        const gate=new Promise<void>(resolve=>setTimeout(resolve,1))
        let ack!: {hapiSessionId:string;credentialId:string;runnerGeneration:string}
        const transport={applySessionConfig:async()=>{throw Error('must preserve mode')},
            inspectNativeRoomEnrollment:async()=>{inspections++;if(!ack)throw new NativeRoomCredentialMissingError();return ack},
            enrollNativeRoomTask:async(req:RoomNativeEnrollmentRequest)=>{
                sends++;await gate;expect(req.credentialId).not.toBe(issued.credentialId)
                return ack={hapiSessionId:req.hapiSessionId,credentialId:req.credentialId,runnerGeneration:req.binding.runnerGeneration}
            }}
        try{
            await expect(enrollReservedNativeTaskThroughRpc(f.store,'test',f.room.id,f.reservation.commandId,transport)).rejects.toBeInstanceOf(NativeRoomCredentialMissingError)
            const owner=()=>enrollReservedNativeTaskThroughRpc(f.store,'test',f.room.id,f.reservation.commandId,transport,{recoverMissingCredential:true})
            const [a,b]=await Promise.all([owner(),owner()]);expect(a.id).toBe(b.id);expect(a.state).toBe('ready');expect(sends).toBe(1)
            expect(a.sessionId).toBe(issued.hapiSessionId)
            expect((await owner()).id).toBe(a.id);expect(sends).toBe(1)
            expect(f.db.prepare('SELECT revoked_at FROM room_worker_credentials WHERE id=?').get(issued.credentialId)).not.toEqual({revoked_at:null})
            expect(f.db.prepare('SELECT COUNT(*) n FROM room_native_task_reservations WHERE member_id=?').get(a.id)).toEqual({n:1})
            expect(inspections).toBe(3)
        }finally{f.db.close()}
    })
    it('owner reconnect never rotates on timeout, malformed acknowledgement, identity error or a revoked credential',async()=>{
        for(const reason of ['timeout','malformed response','Native Room provider binding is not exact']){
            const f=bound('codex',true),issued=f.store.prepareNativeTaskEnrollment('test',f.room.id,f.reservation.commandId)
            try{
                await expect(enrollReservedNativeTaskThroughRpc(f.store,'test',f.room.id,f.reservation.commandId,{
                    applySessionConfig:async()=>{throw Error('no mode change')},enrollNativeRoomTask:async()=>{throw Error('no replay')},
                    inspectNativeRoomEnrollment:async()=>{throw Error(reason)}
                },{recoverMissingCredential:true})).rejects.toThrow(reason)
                expect(f.db.prepare('SELECT COUNT(*) n FROM room_worker_credentials WHERE member_id=?').get(issued.memberId)).toEqual({n:1})
                f.db.prepare('UPDATE room_worker_credentials SET revoked_at=1 WHERE id=?').run(issued.credentialId)
                await expect(enrollReservedNativeTaskThroughRpc(f.store,'test',f.room.id,f.reservation.commandId,{
                    applySessionConfig:async()=>{},enrollNativeRoomTask:async()=>{throw Error('no replay')},
                    inspectNativeRoomEnrollment:async()=>{throw new NativeRoomCredentialMissingError()}
                },{recoverMissingCredential:true})).rejects.toThrow('credential changed')
            }finally{f.db.close()}
        }
    })
    it('fresh Claude naming failure cannot prevent credential enrollment or addressability',async()=>{
        const f=bound('claude',true);const calls:string[]=[]
        try{
            const member=await enrollReservedNativeTaskThroughRpc(f.store,'test',f.room.id,f.reservation.commandId,{
                getSession:()=>({metadata:{nativeSessionRenameVersion:1}}) as any,
                applySessionConfig:async()=>{calls.push('mode')},
                enrollNativeRoomTask:async req=>{calls.push('enroll');return {hapiSessionId:req.hapiSessionId,credentialId:req.credentialId,runnerGeneration:req.binding.runnerGeneration}},
                renameNativeSession:async()=>{calls.push('name');expect(f.store.getSnapshot('test',f.room.id).members.find(m=>m.id===f.reservation.memberId)?.state).toBe('ready');throw Error('Session not found before first transcript')}
            })
            expect(member.state).toBe('ready');expect(calls).toEqual(['mode','enroll','name'])
        }finally{f.db.close()}
    })
    for (const provider of ['claude','codex'] as const) it(`${provider} standing Agent receives its default before enrollment`,async()=>{
        const f=bound(provider,true,true),calls:string[]=[]
        try {
            await enrollReservedNativeTaskThroughRpc(f.store,'test',f.room.id,f.reservation.commandId,{
                applySessionConfig:async(_,config)=>{calls.push('mode:'+config.permissionMode)},
                enrollNativeRoomTask:async req=>{calls.push('enroll');return {hapiSessionId:req.hapiSessionId,credentialId:req.credentialId,runnerGeneration:req.binding.runnerGeneration}}
            })
            expect(calls).toEqual(['mode:'+(provider==='claude'?'bypassPermissions':'yolo'),'enroll'])
        } finally {f.db.close()}
    })
    it('rejects owner changes during mode RPC before handing out the credential',async()=>{
        const f=bound('codex',true);let enrolled=0
        try {
            await expect(enrollReservedNativeTaskThroughRpc(f.store,'test',f.room.id,f.reservation.commandId,{
                applySessionConfig:async()=>{f.db.prepare('UPDATE room_rooms SET owner_user_id=2 WHERE id=?').run(f.room.id)},
                enrollNativeRoomTask:async()=>{enrolled++;throw Error('must not enroll')}
            })).rejects.toThrow('admission')
            expect(enrolled).toBe(0)
        } finally { f.db.close() }
    })
    it('keeps failed mode configuration undeliverable and recovers only by exact credential rotation',async()=>{
        const f=bound('codex',true);let enrolled=0
        try {
            await expect(enrollReservedNativeTaskThroughRpc(f.store,'test',f.room.id,f.reservation.commandId,{
                applySessionConfig:async()=>{throw Error('config unavailable')},
                enrollNativeRoomTask:async()=>{enrolled++;throw Error('must not enroll')}
            })).rejects.toThrow('config unavailable')
            expect(enrolled).toBe(0)
            expect(f.store.getSnapshot('test',f.room.id).members.find(m=>m.id===f.reservation.memberId)?.state).toBe('enrollment-needed')
            const issued=f.db.prepare('SELECT enrollment_credential_id AS id FROM room_native_task_reservations WHERE room_id=? AND command_id=?').get(f.room.id,f.reservation.commandId) as {id:string}
            const calls:string[]=[]
            const ready=await rotateReservedNativeTaskEnrollmentThroughRpc(f.store,'test',f.room.id,f.reservation.commandId,issued.id,{
                applySessionConfig:async(_,config)=>{calls.push('mode:'+config.permissionMode)},
                enrollNativeRoomTask:async(req)=>{calls.push('enroll');return {hapiSessionId:req.hapiSessionId,credentialId:req.credentialId,runnerGeneration:req.binding.runnerGeneration}}
            })
            expect(ready.sessionId).toBe(f.receipt.hapiSessionId)
            expect(calls).toEqual(['mode:yolo','enroll'])
        } finally { f.db.close() }
    })
})

describe('reversible Task Agent archival', () => {
    function enrolled(f:ReturnType<typeof fixture>,manager=false) {
        const commandId=crypto.randomUUID()
        const r=(manager?f.store.native.reservePermanentAgent('test',f.room.id,1,{commandId,role:'manager',displayName:'Manager',provider:'codex',workspace:'/tmp',machineId:'machine-1',contextPolicy:{mode:'off'}}):f.store.native.reserveOwnerTaskAgent('test',f.room.id,1,{commandId,displayName:'Reusable task',provider:'codex',workspace:'/tmp',machineId:'machine-1',objective:'One task'})).reservation
        f.store.native.markLaunchStarted(f.room.id,commandId)
        const receipt={roomId:f.room.id,commandId,memberId:r.memberId,launchNonce:r.launchNonce,provider:'codex' as const,nativeSessionKey:crypto.randomUUID(),providerStoreFingerprint:STORE_FINGERPRINT,hapiSessionId:crypto.randomUUID(),machineId:'machine-1',runnerGeneration:'runner-1'}
        seedHapiSession(f,receipt);f.store.native.bindTaskSession('test',receipt)
        const issue=f.store.prepareNativeTaskEnrollment('test',f.room.id,commandId)
        const member=f.store.activateNativeTaskEnrollment('test',f.room.id,commandId,issue.credentialId,issue.token,issue.hapiSessionId,'runner-1')
        f.db.prepare('UPDATE room_native_task_reservations SET assignment_id=? WHERE room_id=? AND command_id=?').run(f.assignmentId,f.room.id,commandId)
        return {r:{...r,assignmentId:f.assignmentId},receipt,issue,member}
    }
    it('archives without stopping, retains owner access, fences Room writes/reminders, and restores without replay',()=>{
        const f=fixture(true)
        try {
            const a=enrolled(f),m=a.member
            const messages=['pending','unknown','accepted'].map(text=>f.store.postHumanMessage('test',f.room.id,1,{commandId:crypto.randomUUID(),text:'@reusable-task '+text,recipientIds:[m.id]}).deliveries[0]!)
            f.db.prepare("UPDATE room_deliveries SET state='unknown' WHERE id=?").run(messages[1]!.id)
            f.db.prepare("UPDATE room_deliveries SET state='accepted' WHERE id=?").run(messages[2]!.id)
            const archive=crypto.randomUUID()
            expect(()=>f.store.native.archiveTaskAgent('other',f.room.id,1,m.id,archive,0)).toThrow('Room not found')
            expect(()=>f.store.native.archiveTaskAgent('test',f.room.id,2,m.id,archive,0)).toThrow('Room owner required')
            expect(()=>f.store.native.archiveTaskAgent('test',f.room.id,1,m.id,archive,1)).toThrow('epoch')
            expect(f.store.native.archiveTaskAgent('test',f.room.id,1,m.id,archive,0).archived).toBe(true)
            expect(f.store.native.archiveTaskAgent('test',f.room.id,1,m.id,archive,0).archived).toBe(false)
            expect(f.store.getSnapshot('test',f.room.id).members.find(x=>x.id===m.id)).toMatchObject({state:m.state,automationHeld:m.automationHeld,controlEpoch:0,sessionId:m.sessionId,archivedAt:expect.any(Number)})
            expect(f.store.native.listMemberOperations('test',f.room.id)).toEqual([])
            expect(f.db.prepare('SELECT state FROM room_deliveries WHERE id=?').get(messages[0]!.id)).toEqual({state:'canceled'})
            expect(f.db.prepare('SELECT state FROM room_deliveries WHERE id=?').get(messages[1]!.id)).toEqual({state:'unknown'})
            expect(f.db.prepare('SELECT state FROM room_deliveries WHERE id=?').get(messages[2]!.id)).toEqual({state:'accepted'})
            expect(f.store.nativeDeliveryBindingValid(messages[0]!)).toBe(false)
            expect(f.store.nativeOwnerSession('test',f.room.id,1,m.id,0).member.sessionId).toBe(m.sessionId)
            f.store.setNativeOwnerControl('test',f.room.id,1,m.id,0,true)
            f.store.setNativeOwnerControl('test',f.room.id,1,m.id,0,false)
            expect(f.store.nativeDeliveryBindingValid(messages[0]!)).toBe(false)
            expect(f.store.readForWorker(a.issue.token,0,10).events.length).toBeGreaterThan(0)
            expect(()=>f.store.postWorkerMessage(a.issue.token,{commandId:crypto.randomUUID(),text:'No collaboration [仅通知]',recipientIds:[]})).toThrow('archived')
            expect(()=>f.store.submitArtifactRecord(a.issue.token,{commandId:crypto.randomUUID(),contentHash:'a'.repeat(64),displayPath:'a.md',originalPath:'/tmp/a.md',snapshotPath:'/tmp/snapshot',mimeType:'text/plain',size:0})).toThrow('archived')
            expect(()=>f.store.postHumanMessage('test',f.room.id,1,{commandId:crypto.randomUUID(),text:'@reusable-task New work',recipientIds:[m.id]})).toThrow('Archived Agent')
            expect(()=>f.store.receiveLocalReminder(f.room.id,m.id,{commandId:crypto.randomUUID(),provider:'monitor-reminder',reminderId:crypto.randomUUID(),cycleId:'1',text:'Do not wake'})).toThrow('Archived Agent')
            const at=f.store.native.getAgentProfile('test',f.room.id,m.id)!.archivedAt!
            expect(()=>f.store.native.restoreArchivedAgent('test',f.room.id,1,m.id,crypto.randomUUID(),0,at+1)).toThrow('changed')
            const restore=crypto.randomUUID()
            expect(f.store.native.restoreArchivedAgent('test',f.room.id,1,m.id,restore,0,at).restored).toBe(true)
            expect(f.store.native.restoreArchivedAgent('test',f.room.id,1,m.id,restore,0,at).restored).toBe(false)
            expect(f.store.nativeDeliveryBindingValid(messages[0]!)).toBe(true)
            expect(f.db.prepare('SELECT state FROM room_deliveries WHERE id=?').get(messages[0]!.id)).toEqual({state:'canceled'})
            expect(()=>f.store.native.archiveTaskAgent('test',f.room.id,1,m.id,archive,0)).toThrow('already restored')
            f.store.native.archiveTaskAgent('test',f.room.id,1,m.id,crypto.randomUUID(),0)
            expect(()=>f.store.native.restoreArchivedAgent('test',f.room.id,1,m.id,restore,0,at)).toThrow('changed')
            expect(new RoomStore(f.db).native.getAgentProfile('test',f.room.id,m.id)?.archivedAt).toBeGreaterThan(at)
            expect(f.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
        } finally {f.db.close()}
    })
    it('unknown native stop cannot be bypassed by archiving or restoring',()=>{
        const f=fixture(true)
        try {
            const a=enrolled(f),commandId=crypto.randomUUID()
            f.store.native.reserveMemberStop('test',f.room.id,1,a.member.id,{commandId,expectedControlEpoch:0,action:'stop'})
            f.store.native.beginMemberStop(f.room.id,commandId);f.store.native.finishMemberStop(f.room.id,commandId,'unknown')
            expect(()=>f.store.native.archiveTaskAgent('test',f.room.id,1,a.member.id,crypto.randomUUID(),0)).toThrow('unsettled stop')
            expect(f.store.native.getAgentProfile('test',f.room.id,a.member.id)?.archivedAt).toBeNull()
            expect(f.store.native.listMemberOperations('test',f.room.id)).toHaveLength(1)
        }finally{f.db.close()}
    })
    it('derives completion turn only from an active same-binding Codex turn, never supplied IDs',()=>{
        const f=fixture(true)
        try {
            const a=enrolled(f)
            const report=(nativeTurnId:string)=>f.store.completeWorkerAssignment(a.issue.token,{commandId:crypto.randomUUID(),assignmentId:a.r.assignmentId!,nativeTurnId,status:'completed',outcome:'Done; see report',artifactIds:[]}).event
            const stored=()=>f.db.prepare('SELECT native_turn_id FROM room_assignments WHERE id=?').get(a.r.assignmentId)
            report('delivery-id'); expect(stored()).toEqual({native_turn_id:null})
            f.db.prepare(`INSERT INTO room_codex_bindings(member_id,room_id,thread_id,socket_path,control_epoch,state,state_at,updated_at,server_generation) VALUES (?,?,?,'private',0,'running',1,1,'generation')`).run(a.member.id,f.room.id,a.receipt.nativeSessionKey)
            const turn='01940000-0000-7000-8000-000000000001'
            expect(f.store.beginCodexReachTurn(a.receipt.nativeSessionKey,'generation',turn)).toBe(true)
            report('wrong-event-id');expect(stored()).toEqual({native_turn_id:turn})
            f.db.prepare("UPDATE room_reach_limit_signals SET native_session_id='different'").run()
            report(turn);expect(stored()).toEqual({native_turn_id:null})
            f.db.prepare('UPDATE room_reach_limit_signals SET native_session_id=?,control_epoch=99').run(a.receipt.nativeSessionKey)
            report(turn);expect(stored()).toEqual({native_turn_id:null})
            f.db.prepare("UPDATE room_reach_limit_signals SET control_epoch=0,turn_state='succeeded'").run()
            report(turn);expect(stored()).toEqual({native_turn_id:null})
            expect(f.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
        } finally {f.db.close()}
    })
    it('worker reporting does not archive; Manager close atomically archives and idempotent retries do not rearchive restored Agents',()=>{
        const f=fixture(true)
        try {
            const manager=enrolled(f,true),a=enrolled(f)
            f.store.completeWorkerAssignment(a.issue.token,{commandId:crypto.randomUUID(),assignmentId:a.r.assignmentId!,status:'completed',outcome:'Done',artifactIds:[]})
            expect(f.store.native.getAgentProfile('test',f.room.id,a.member.id)?.archivedAt).toBeNull()
            const pending=f.store.postHumanMessage('test',f.room.id,1,{commandId:crypto.randomUUID(),text:'@reusable-task queued',recipientIds:[a.member.id]}).deliveries[0]!
            f.db.prepare("UPDATE room_deliveries SET state='sending' WHERE id=?").run(pending.id)
            const input={commandId:crypto.randomUUID(),assignmentId:a.r.assignmentId!,outcome:'Accepted'}
            expect(()=>f.store.finishNativeTaskClose(manager.issue.token,input)).toThrow('still being delivered')
            expect(f.db.prepare('SELECT status FROM room_assignments WHERE id=?').get(a.r.assignmentId)).toEqual({status:'reported'})
            expect(f.db.prepare('SELECT 1 FROM room_events WHERE command_id=?').get(input.commandId)).toBeNull()
            f.db.prepare("UPDATE room_deliveries SET state='pending' WHERE id=?").run(pending.id)
            expect(f.store.finishNativeTaskClose(manager.issue.token,input)).toEqual({state:'closed',pendingMembers:[]})
            const at=f.store.native.getAgentProfile('test',f.room.id,a.member.id)!.archivedAt!
            f.store.native.restoreArchivedAgent('test',f.room.id,1,a.member.id,crypto.randomUUID(),0,at)
            expect(f.store.finishNativeTaskClose(manager.issue.token,input).state).toBe('closed')
            expect(f.store.native.getAgentProfile('test',f.room.id,a.member.id)?.archivedAt).toBeNull()
            expect(()=>f.store.completeWorkerAssignment(a.issue.token,{commandId:crypto.randomUUID(),assignmentId:a.r.assignmentId!,status:'completed',outcome:'Again',artifactIds:[]})).toThrow('closed')
            expect(()=>f.store.native.archiveTaskAgent('test',f.room.id,1,manager.member.id,crypto.randomUUID(),0)).toThrow('task Agent')
            expect(f.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
        } finally {f.db.close()}
    })
    it.each(['reserved', 'starting', 'unknown_attempt'] as const)('rejects another resume command while the original is %s without inserting or replaying', state => {
        const f = fixture(true)
        try {
            const a = enrolled(f), stopId = crypto.randomUUID()
            f.store.native.reserveMemberStop('test', f.room.id, 1, a.member.id,
                { commandId: stopId, expectedControlEpoch: 0, action: 'stop' })
            f.store.native.beginMemberStop(f.room.id, stopId)
            f.store.native.finishMemberStop(f.room.id, stopId, 'stopped')
            const original = f.store.native.reservePermanentResume('test', f.room.id, 1,
                a.member.id, crypto.randomUUID(), 1).reservation
            if (state !== 'reserved') f.store.native.markLaunchStarted(f.room.id, original.commandId)
            if (state === 'unknown_attempt') f.store.native.markLaunchUnknown(f.room.id, original.commandId)
            const count = f.db.prepare('SELECT count(*) AS n FROM room_native_task_reservations').get()
            expect(() => f.store.native.reservePermanentResume('test', f.room.id, 1,
                a.member.id, crypto.randomUUID(), 1)).toThrow('An earlier resume is unfinished')
            expect(f.db.prepare('SELECT count(*) AS n FROM room_native_task_reservations').get()).toEqual(count)
            expect(f.store.native.reservePermanentResume('test', f.room.id, 1,
                a.member.id, original.commandId, 1)).toMatchObject({ inserted: false, reservation: { state } })
            expect(f.store.getSnapshot('test', f.room.id).members.find(m => m.id === a.member.id))
                .toMatchObject({ sessionId: a.receipt.hapiSessionId, state: 'offline', controlEpoch: 1 })
            expect(f.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
        } finally { f.db.close() }
    })
    it('keeps removed identities out of roster but available for historical avatars; resumes a verified stopped Task with unchanged IDs',()=>{
        const f=fixture(true)
        try {
            const a=enrolled(f),commandId=crypto.randomUUID()
            f.store.native.reserveMemberStop('test',f.room.id,1,a.member.id,{commandId,expectedControlEpoch:0,action:'stop'})
            f.store.native.beginMemberStop(f.room.id,commandId);f.store.native.finishMemberStop(f.room.id,commandId,'stopped')
            const resume=f.store.native.reservePermanentResume('test',f.room.id,1,a.member.id,crypto.randomUUID(),1).reservation
            expect(resume).toMatchObject({lifecycle:'task',memberId:a.member.id,targetControlEpoch:1,resume:{nativeSessionId:a.receipt.nativeSessionKey,providerStoreFingerprint:STORE_FINGERPRINT}})
            expect(f.store.native.reservePermanentResume('test',f.room.id,1,a.member.id,resume.commandId,1).inserted).toBe(false)
            f.store.native.markLaunchStarted(f.room.id,resume.commandId)
            f.store.native.bindTaskSession('test',{...a.receipt,commandId:resume.commandId,launchNonce:resume.launchNonce})
            const issue=f.store.prepareNativeTaskEnrollment('test',f.room.id,resume.commandId)
            f.store.activateNativeTaskEnrollment('test',f.room.id,resume.commandId,issue.credentialId,issue.token,issue.hapiSessionId,'runner-1')
            expect(f.store.getSnapshot('test',f.room.id).members.find(m=>m.id===a.member.id)?.sessionId).toBe(a.receipt.hapiSessionId)
            f.db.prepare("UPDATE room_members SET state='removed' WHERE id=?").run(a.member.id)
            const snapshot=f.store.getSnapshot('test',f.room.id)
            expect(snapshot.members.find(m=>m.id===a.member.id)).toBeUndefined()
            expect(snapshot.historicalMembers?.find(m=>m.id===a.member.id)).toMatchObject({id:a.member.id,displayName:a.member.displayName,provider:'codex',createdAt:a.member.createdAt})
            expect(f.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
        } finally {f.db.close()}
    })
})

it('reserves adoption before launch across Rooms, keeps command idempotency and never changes existing identity',()=>{
    const f=fixture(true)
    try {
        const resume={nativeSessionId:crypto.randomUUID(),providerStoreFingerprint:STORE_FINGERPRINT}
        const input={commandId:crypto.randomUUID(),role:'worker' as const,displayName:'Adopted',provider:'codex' as const,workspace:'/tmp',machineId:'machine-1',contextPolicy:{mode:'off' as const},resume}
        const first=f.store.native.reservePermanentAgent('test',f.room.id,1,input)
        expect(f.store.native.reservePermanentAgent('test',f.room.id,1,input).inserted).toBe(false)
        const other=f.store.createRoom('test',1,{commandId:crypto.randomUUID(),name:'Other',directory:'/tmp',arrangement:''}).snapshot.room
        for(const state of ['reserved','starting','unknown_attempt']) {
            f.db.prepare('UPDATE room_native_task_reservations SET state=? WHERE command_id=?').run(state,input.commandId)
            expect(()=>f.store.native.reserveOwnerTaskAgent('test',other.id,1,{commandId:crypto.randomUUID(),displayName:input.displayName,provider:input.provider,workspace:input.workspace,machineId:input.machineId,resume,objective:'Existing task'})).toThrow('already belongs')
        }
        expect(f.db.prepare('SELECT count(*) AS n FROM room_native_task_reservations').get()).toEqual({n:1})
        // A proven failed, unbound attempt can be adopted afresh. A bound stopped
        // or removed member still owns its native identity.
        f.db.prepare("UPDATE room_native_task_reservations SET state='failed' WHERE command_id=?").run(input.commandId)
        expect(f.store.native.savedSessionUnavailable('machine-1','codex',resume.nativeSessionId,STORE_FINGERPRINT)).toBe(false)
        f.db.prepare("UPDATE room_native_task_reservations SET state='completed',native_session_key=?,provider_store_fingerprint=?,machine_id=? WHERE command_id=?").run(resume.nativeSessionId,STORE_FINGERPRINT,'machine-1',input.commandId)
        expect(()=>f.store.native.reservePermanentAgent('test',other.id,1,{...input,commandId:crypto.randomUUID()})).toThrow('already belongs')
        expect(f.store.native.getReservation('test',f.room.id,input.commandId)?.memberId).toBe(first.reservation.memberId)
        expect(f.store.native.savedSessionUnavailable('machine-1','claude',resume.nativeSessionId,STORE_FINGERPRINT)).toBe(false)
        expect(f.store.native.savedSessionUnavailable('machine-1','codex',resume.nativeSessionId,'b'.repeat(64))).toBe(false)
        expect(f.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    }finally{f.db.close()}
})

describe('document-first delegation',()=>{
    function enroll(f:ReturnType<typeof fixture>,r:ReturnType<typeof admit>['reservation']) {
        if(r.lifecycle==='task')pin(f,r.commandId)
        f.store.native.markLaunchStarted(f.room.id,r.commandId)
        const receipt={roomId:f.room.id,commandId:r.commandId,memberId:r.memberId,launchNonce:r.launchNonce,
            provider:'codex' as const,nativeSessionKey:crypto.randomUUID(),providerStoreFingerprint:STORE_FINGERPRINT,
            hapiSessionId:crypto.randomUUID(),machineId:'machine-1',runnerGeneration:'runner-1'}
        seedHapiSession(f,receipt);f.store.native.bindTaskSession('test',receipt)
        const issue=f.store.prepareNativeTaskEnrollment('test',f.room.id,r.commandId)
        const member=f.store.activateNativeTaskEnrollment('test',f.room.id,r.commandId,issue.credentialId,issue.token,issue.hapiSessionId,'runner-1')
        return {member,issue,r}
    }
    it('creates distinct named workers, hands off visible documents, and archives without task registrations',()=>{
        const f=fixture(true)
        try {
            const initial=f.db.prepare('SELECT COUNT(*) n FROM room_assignments').get()
            const manager=enroll(f,f.store.native.reservePermanentAgent('test',f.room.id,1,{commandId:crypto.randomUUID(),role:'manager',displayName:'Manager',provider:'codex',workspace:'/tmp',machineId:'machine-1',contextPolicy:{mode:'off'}}).reservation)
            f.store.native.setDelegationPolicy('test',f.room.id,1,0,{...policy,maxConcurrent:4,maxTotal:10})
            const request={commandId:crypto.randomUUID(),provider:'codex' as const,workspace:'/tmp',displayName:'乔远'}
            const r=f.store.native.reserveTaskAgent('test',f.room.id,manager.issue.credentialId,request,'available').reservation
            expect(r).toMatchObject({assignmentId:null,displayName:'Alex',maxTokens:10000})
            expect(f.store.native.reserveTaskAgent('test',f.room.id,manager.issue.credentialId,request,'available').inserted).toBe(false)
            const child=enroll(f,r)
            const next=f.store.native.reserveTaskAgent('test',f.room.id,manager.issue.credentialId,{...request,commandId:crypto.randomUUID()},'available').reservation
            expect(next.displayName).toBe('Casey')
            expect(f.db.prepare('SELECT COUNT(*) n FROM room_assignments').get()).toEqual(initial)
            const handoff=f.store.postWorkerMessage(manager.issue.token,{commandId:crypto.randomUUID(),recipientIds:[child.member.id],text:'@alex Read /tmp/docs/tasks/T-001/spec.md and execute it. [需处理]'})
            expect(handoff.event.assignmentId).toBeNull()
            expect(f.store.getDeliveryEnvelope(handoff.deliveries[0].id).text).not.toContain('room_complete')
            const report=f.store.postWorkerMessage(child.issue.token,{commandId:crypto.randomUUID(),recipientIds:[manager.member.id],text:'@manager Done; /tmp/docs/tasks/T-001/worklog.md has the result. [需处理]'})
            expect(report.event.kind).toBe('message')
            const command={commandId:crypto.randomUUID(),agent:'alex'}
            expect(()=>f.store.archiveTaskAgentForManager(child.issue.token,command)).toThrow()
            expect(f.store.archiveTaskAgentForManager(manager.issue.token,command).archived).toBe(true)
            expect(f.store.archiveTaskAgentForManager(manager.issue.token,command).archived).toBe(false)
            expect(f.store.getSnapshot('test',f.room.id).members.find(m=>m.id===child.member.id)?.sessionId).toBe(child.member.sessionId)
            expect(f.db.prepare("SELECT COUNT(*) n FROM room_events WHERE kind IN ('assignment_created','artifact_submitted','completion_reported')").get()).toEqual({n:0})
            expect(f.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
        }finally{f.db.close()}
    })
    function managed() {
        const f=fixture(true)
        const manager=enroll(f,f.store.native.reservePermanentAgent('test',f.room.id,1,{commandId:crypto.randomUUID(),role:'manager',displayName:'Manager',provider:'codex',workspace:'/tmp',machineId:'machine-1',contextPolicy:{mode:'off'}}).reservation)
        f.store.native.setDelegationPolicy('test',f.room.id,1,0,{...policy,maxConcurrent:2,maxTotal:10})
        const child=enroll(f,f.store.native.reserveTaskAgent('test',f.room.id,manager.issue.credentialId,{commandId:crypto.randomUUID(),provider:'codex',workspace:'/tmp'},'available').reservation)
        return {...f,manager,child}
    }
    it('assigns unique short English names through pool exhaustion without renaming older members',()=>{
        const f=fixture(true)
        try {
            const manager=enroll(f,f.store.native.reservePermanentAgent('test',f.room.id,1,{commandId:crypto.randomUUID(),role:'manager',displayName:'Manager',provider:'codex',workspace:'/tmp',machineId:'machine-1',contextPolicy:{mode:'off'}}).reservation)
            f.store.native.setDelegationPolicy('test',f.room.id,1,0,{...policy})
            const names=new Set<string>()
            for(let i=0;i<35;i++) {
                const request={commandId:crypto.randomUUID(),provider:'codex' as const,workspace:'/tmp',displayName:'旧中文提示'}
                const r=f.store.native.reserveTaskAgent('test',f.room.id,manager.issue.credentialId,request,'available').reservation
                expect(r.displayName).toMatch(/^[A-Z][a-z]+(?: [0-9]+)?$/)
                expect(names.has(r.displayName!.toLowerCase())).toBe(false)
                names.add(r.displayName!.toLowerCase())
                expect(f.store.native.reserveTaskAgent('test',f.room.id,manager.issue.credentialId,request,'available').reservation.displayName).toBe(r.displayName)
            }
            expect(f.store.getSnapshot('test',f.room.id).members.find(m=>m.id===manager.member.id)?.displayName).toBe('Manager')
        } finally {f.db.close()}
    })
    it('Manager restores the same collaborator, preserves owner control, never replays old input, and fences repeated archive generations',()=>{
        const f=managed()
        try{
            const {manager,child}=f,cmd={commandId:crypto.randomUUID(),agent:'alex'}
            const old=f.store.postWorkerMessage(manager.issue.token,{commandId:crypto.randomUUID(),recipientIds:[child.member.id],text:'@alex Original work [需处理]'}).deliveries[0]!
            f.store.archiveTaskAgentForManager(manager.issue.token,{commandId:crypto.randomUUID(),agent:'alex'})
            const archived=f.store.native.getAgentProfile('test',f.room.id,child.member.id)!.archivedAt!
            expect(f.store.readForWorker(manager.issue.token,0,1).agentLifecycle?.actions).toContain('restore')
            expect(f.store.readForWorker(manager.issue.token,0,1).snapshot.members.find(m=>m.id===child.member.id)?.archivedAt).toBe(archived)
            f.store.setNativeOwnerControl('test',f.room.id,1,child.member.id,0,true)
            expect(()=>f.store.restoreTaskAgentForManager(child.issue.token,cmd)).toThrow()
            expect(()=>f.store.restoreTaskAgentForManager(manager.issue.token,{...cmd,agent:'manager'})).toThrow('only delegated')
            expect(()=>f.store.restoreTaskAgentForManager(manager.issue.token,{...cmd,expectedControlEpoch:99})).toThrow()
            const restored=f.store.restoreTaskAgentForManager(manager.issue.token,cmd)
            expect(restored).toMatchObject({restored:true,memberId:child.member.id,handle:'alex'})
            expect(f.store.restoreTaskAgentForManager(manager.issue.token,cmd).inserted).toBe(false)
            expect(f.db.prepare('SELECT state,session_id FROM room_deliveries WHERE id=?').get(old.id)).toEqual({state:'canceled',session_id:child.member.sessionId})
            expect(f.store.getSnapshot('test',f.room.id).members.find(m=>m.id===child.member.id)).toMatchObject({sessionId:child.member.sessionId,automationHeld:true})
            expect(f.store.native.listReservations('test',f.room.id)).toHaveLength(2)
            f.store.setNativeOwnerControl('test',f.room.id,1,child.member.id,0,false)
            expect(f.store.postWorkerMessage(manager.issue.token,{commandId:crypto.randomUUID(),recipientIds:[child.member.id],text:'@alex Finish the missing section using the original worklog. [需处理]'}).deliveries).toHaveLength(1)
            f.store.archiveTaskAgentForManager(manager.issue.token,{commandId:crypto.randomUUID(),agent:'alex'})
            expect(()=>f.store.restoreTaskAgentForManager(manager.issue.token,cmd)).toThrow()
            expect(()=>f.store.restoreTaskAgentForManager(manager.issue.token,{commandId:crypto.randomUUID(),agent:'alex',expectedArchivedAt:archived})).toThrow()
            expect(f.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
        }finally{f.db.close()}
    })
    it('uses identical Manager-only restore semantics via new MCP API and old room_post, with no hidden message or process launch',async()=>{
        const f=managed();const app=new Hono();app.route('/api',createRoomToolRoutes({rooms:f.store} as any,()=>null,'/tmp/unused'))
        const request=(path:string,body:unknown,credential=f.manager.issue.token)=>app.request('/api/room-tools/'+path,{method:'POST',headers:{authorization:'Bearer '+credential,'content-type':'application/json'},body:JSON.stringify(body)})
        try{
            f.store.archiveTaskAgentForManager(f.manager.issue.token,{commandId:crypto.randomUUID(),agent:'alex'})
            const before=f.db.prepare("SELECT COUNT(*) n FROM room_events WHERE kind='message'").get()
            const body={commandId:crypto.randomUUID(),agent:'alex',action:'restore'}
            const result=await request('agent',body);expect(result.status).toBe(200);expect(await result.json()).toMatchObject({restored:true,memberId:f.child.member.id})
            expect((await request('agent',body)).status).toBe(200)
            f.store.archiveTaskAgentForManager(f.manager.issue.token,{commandId:crypto.randomUUID(),agent:'alex'})
            const legacy={commandId:crypto.randomUUID(),text:'ROOM_AGENT_V1 {"agent":"alex","action":"restore"} [仅通知]'}
            const fallback=process.env.AGENT_ROOM_NATIVE_FALLBACK
            try{process.env.AGENT_ROOM_NATIVE_FALLBACK='1';expect((await request('post',legacy)).status).toBe(503);expect((await request('agent',{...body,commandId:crypto.randomUUID()})).status).toBe(503)}finally{if(fallback===undefined)delete process.env.AGENT_ROOM_NATIVE_FALLBACK;else process.env.AGENT_ROOM_NATIVE_FALLBACK=fallback}
            expect((await request('post',legacy,f.child.issue.token)).status).toBe(401)
            expect((await request('post',{...legacy,recipientIds:[f.manager.member.id]})).status).toBe(422)
            expect((await request('post',{...legacy,text:'ROOM_AGENT_V1 {"agent":"alex","action":"remove"}'})).status).toBe(422)
            const restored=await request('post',legacy);expect(restored.status).toBe(200);expect(await restored.json()).toMatchObject({restored:true,deliveries:[]})
            expect((await request('post',legacy)).status).toBe(200)
            expect(f.db.prepare("SELECT COUNT(*) n FROM room_events WHERE kind='message'").get()).toEqual(before)
            const members=await app.request('/api/room-tools/members',{headers:{authorization:'Bearer '+f.manager.issue.token}})
            expect(await members.json()).toMatchObject({agentLifecycle:{actions:['archive','restore','resume','delete'],compatibility:{tool:'room_post'}}})
            expect(f.store.native.listReservations('test',f.room.id)).toHaveLength(2)
        }finally{f.db.close()}
    })
    it('Manager restores without count limits while preserving namespace and unsettled stop guards',()=>{
        const f=managed()
        try{
            const {manager,child}=f
            f.store.archiveTaskAgentForManager(manager.issue.token,{commandId:crypto.randomUUID(),agent:'alex'})
            f.store.native.setDelegationPolicy('test',f.room.id,1,1,{...policy,maxConcurrent:0,maxTotal:10})
            expect(f.store.restoreTaskAgentForManager(manager.issue.token,{commandId:crypto.randomUUID(),agent:'alex'}).restored).toBe(true)
            f.store.archiveTaskAgentForManager(manager.issue.token,{commandId:crypto.randomUUID(),agent:'alex'})
            f.store.native.setDelegationPolicy('test',f.room.id,1,2,{...policy,maxConcurrent:2,maxTotal:10})
            const other=f.store.createRoom('other',2,{commandId:crypto.randomUUID(),name:'Other',directory:'/tmp',arrangement:''}).snapshot.room
            expect(()=>f.store.native.restoreArchivedAgent('other',other.id,2,child.member.id,crypto.randomUUID(),0)).toThrow()
            const op=crypto.randomUUID()
            // Native stop starts only in this private DB; no process transport exists.
            f.store.native.reserveMemberStop('test',f.room.id,1,child.member.id,{commandId:op,expectedControlEpoch:0,action:'stop'})
            expect(()=>f.store.restoreTaskAgentForManager(manager.issue.token,{commandId:crypto.randomUUID(),agent:'alex'})).toThrow('stop')
            const standing=enroll({...f,manager:f.room.managerMemberId},f.store.native.reservePermanentAgent('test',f.room.id,1,{commandId:crypto.randomUUID(),role:'decision',displayName:'Standing',provider:'codex',workspace:'/tmp',machineId:'machine-1',contextPolicy:{mode:'off'}}).reservation).member
            expect(()=>f.store.restoreTaskAgentForManager(manager.issue.token,{commandId:crypto.randomUUID(),agent:standing.displayName})).toThrow('only delegated')
            expect(()=>f.store.restoreTaskAgentForManager(manager.issue.token,{commandId:crypto.randomUUID(),agent:'missing-from-this-room'})).toThrow('not found in this Room')
        }finally{f.db.close()}
    })

})


describe('native context bootstrap binding', () => {
    it('reads independent policies only for the exact namespace/session and excludes archives', () => {
        const f=fixture(true)
        try {
            const sessions:string[]=[]
            for (const [i,triggerPercent] of [80,60].entries()) {
                const r=f.store.native.reservePermanentAgent('test',f.room.id,1,{commandId:crypto.randomUUID(),
                    role:i===0?'manager':'worker',displayName:`Private ${i}`,provider:'codex',workspace:'/tmp',machineId:'machine-1',contextPolicy:{mode:'automatic',triggerPercent,reserveTokens:8000}}).reservation
                f.store.native.markLaunchStarted(f.room.id,r.commandId)
                const receipt={roomId:f.room.id,commandId:r.commandId,memberId:r.memberId,launchNonce:r.launchNonce,provider:'codex' as const,
                    nativeSessionKey:crypto.randomUUID(),providerStoreFingerprint:STORE_FINGERPRINT,hapiSessionId:crypto.randomUUID(),machineId:'machine-1',runnerGeneration:'private'}
                seedHapiSession(f,receipt);f.store.native.bindTaskSession('test',receipt)
                const issued=f.store.prepareNativeTaskEnrollment('test',f.room.id,r.commandId)
                f.store.activateNativeTaskEnrollment('test',f.room.id,r.commandId,issued.credentialId,issued.token,receipt.hapiSessionId,'private')
                sessions.push(receipt.hapiSessionId)
                expect(f.store.native.getSessionContextPolicy('test',receipt.hapiSessionId)).toEqual({nativeSessionId:receipt.nativeSessionKey,revision:1,policy:{mode:'automatic',triggerPercent,reserveTokens:8000}})
                expect(f.store.native.getSessionContextPolicy('other',receipt.hapiSessionId)).toBeNull()
            }
            expect(f.store.native.getSessionContextPolicy('test',sessions[0])?.policy).toMatchObject({triggerPercent:80})
            expect(f.store.native.getSessionContextPolicy('test',crypto.randomUUID())).toBeNull()
            f.db.prepare('UPDATE room_native_agent_profiles SET archived_at=1 WHERE member_id=(SELECT id FROM room_members WHERE session_id=?)').run(sessions[1])
            expect(f.store.native.getSessionContextPolicy('test',sessions[1])).toBeNull()
        } finally {f.db.close()}
    })
})
