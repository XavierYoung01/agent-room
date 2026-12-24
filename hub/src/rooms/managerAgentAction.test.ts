import { expect, it } from 'bun:test'
import { Database } from 'bun:sqlite'
import { Hono } from 'hono'
import { RoomStore } from './store'
import { createRoomToolRoutes } from '../web/routes/roomTools'
import { createNativeRoomsRoutes } from '../web/routes/nativeRooms'
import type { SyncEngine } from '../sync/syncEngine'
import type { WebAppEnv } from '../web/middleware/auth'

function fixture() {
    const db=new Database(':memory:')
    db.exec(`PRAGMA foreign_keys=ON;CREATE TABLE sessions(id TEXT PRIMARY KEY,namespace TEXT,machine_id TEXT,metadata TEXT);
        CREATE TABLE machines(id TEXT PRIMARY KEY,namespace TEXT,active INTEGER);INSERT INTO machines VALUES ('runner','test',1)`)
    const rooms=new RoomStore(db),ns='test'
    const room=rooms.createRoom(ns,1,{commandId:crypto.randomUUID(),name:'Lifecycle',directory:'/tmp',arrangement:'',native:true}).snapshot.room
    const enroll=(r:ReturnType<RoomStore['native']['reserveTaskAgent']>['reservation'])=>{
        if(r.lifecycle==='task')rooms.native.selectLaunchMachine(ns,room.id,r.commandId,'runner')
        rooms.native.markLaunchStarted(room.id,r.commandId)
        const sid=crypto.randomUUID(),nativeId=crypto.randomUUID(),fingerprint='a'.repeat(64)
        db.prepare('INSERT INTO sessions VALUES (?,?,?,?)').run(sid,ns,'runner',JSON.stringify({startedBy:'runner',machineId:'runner',flavor:'codex',codexSessionId:nativeId,codexStoreFingerprint:fingerprint,capabilities:{concurrentClients:true}}))
        rooms.native.bindTaskSession(ns,{roomId:room.id,commandId:r.commandId,memberId:r.memberId,launchNonce:r.launchNonce,provider:'codex',hapiSessionId:sid,nativeSessionKey:nativeId,providerStoreFingerprint:fingerprint,machineId:'runner',runnerGeneration:'generation'})
        const issue=rooms.prepareNativeTaskEnrollment(ns,room.id,r.commandId)
        const member=rooms.activateNativeTaskEnrollment(ns,room.id,r.commandId,issue.credentialId,issue.token,sid,'generation')
        return {r,issue,member}
    }
    const manager=enroll(rooms.native.reservePermanentAgent(ns,room.id,1,{commandId:crypto.randomUUID(),role:'manager',provider:'codex',displayName:'Manager',workspace:'/tmp',machineId:'runner',contextPolicy:{mode:'off'}}).reservation)
    const create=()=>rooms.native.reserveTaskAgent(ns,room.id,manager.issue.credentialId,{commandId:crypto.randomUUID(),provider:'codex',workspace:'/tmp'},'available').reservation
    const child=enroll(create())
    let outcome:'stopped'|'unknown'='stopped',calls:any[]=[]
    const engine={stopNativeRoomSession:async(request:any)=>{calls.push(request);return{operationId:request.operationId,hapiSessionId:request.hapiSessionId,state:outcome}},
        inspectNativeRoomTask:async(request:any)=>{const {discardSetup,...identity}=request;return{state:'initial_failed',proof:{...identity,runnerGeneration:'generation',reason:'not_started'}}}
    } as unknown as SyncEngine
    const app=new Hono<WebAppEnv>()
    app.use('*',async(c,next)=>{c.set('namespace','test');c.set('userId',Number(c.req.header('uid')??1));await next()})
    app.route('/api',createRoomToolRoutes({rooms} as any,()=>null,'/unused',undefined,undefined,undefined,undefined,()=>engine))
    app.route('/api',createNativeRoomsRoutes({rooms} as any,()=>engine))
    const post=(path:string,input:any,credential=manager.issue.token)=>app.request('/api/'+path,{method:'POST',headers:{authorization:'Bearer '+credential,'content-type':'application/json'},body:JSON.stringify(input)})
    const action=(action:string,commandId=crypto.randomUUID(),agent=child.member.displayName.toLowerCase())=>post('room-tools/agent',{commandId,agent,action})
    const member=()=>rooms.getSnapshot(ns,room.id).members.find(m=>m.id===child.member.id)
    return {db,rooms,room,manager,child,create,enroll,engine,post,action,member,calls,unknown:()=>outcome='unknown',stopped:()=>outcome='stopped'}
}

function successor(f:ReturnType<typeof fixture>,displayName='Robin') {
    const next=f.enroll(f.rooms.native.reservePermanentAgent('test',f.room.id,1,{commandId:crypto.randomUUID(),role:'worker',provider:'codex',
        displayName,workspace:'/tmp',machineId:'runner',contextPolicy:{mode:'off'}}).reservation)
    const room=f.rooms.getSnapshot('test',f.room.id).room
    f.rooms.transferManager('test',f.room.id,1,{commandId:crypto.randomUUID(),expectedManagerId:room.managerMemberId,
        expectedRosterVersion:room.rosterVersion,memberId:next.member.id,expectedControlEpoch:next.member.controlEpoch})
    return next
}

it('the current Manager inherits archived delegated cleanup and handoff inspection from its predecessor',async()=>{
    const f=fixture();try{
        expect((await f.action('archive')).status).toBe(200)
        const next=successor(f)
        expect(f.rooms.taskHandoffStatus(next.issue.token,f.child.r.commandId).memberId).toBe(f.child.member.id)
        const response=await f.post('room-tools/agent',{commandId:crypto.randomUUID(),agent:'alex',action:'delete'},next.issue.token)
        expect(response.status).toBe(200);expect(await response.json()).toMatchObject({deleted:true})
        expect(f.calls).toHaveLength(1);expect(f.member()).toBeUndefined()
        expect(f.db.prepare('SELECT manager_member_id FROM room_native_task_reservations WHERE command_id=?').get(f.child.r.commandId))
            .toEqual({manager_member_id:f.manager.member.id})
        expect((await f.action('delete')).status).toBe(401)
    }finally{f.db.close()}
})

it('a successor can delete a predecessor failed setup through already-loaded compatibility tools',async()=>{
    const f=fixture();try{
        const failed=f.create();f.rooms.native.selectLaunchMachine('test',f.room.id,failed.commandId,'runner')
        f.rooms.native.markLaunchStarted(f.room.id,failed.commandId);f.rooms.native.markLaunchUnknown(f.room.id,failed.commandId)
        const next=successor(f)
        const response=await f.post('room-tools/post',{commandId:crypto.randomUUID(),text:`ROOM_AGENT_V1 ${JSON.stringify({action:'delete',agent:failed.displayName!.toLowerCase()})}`},next.issue.token)
        expect(response.status).toBe(200);expect(await response.json()).toMatchObject({deleted:true,deliveries:[]})
        expect(f.rooms.native.setupVisible(f.room.id,failed.commandId)).toBe(false);expect(f.calls).toHaveLength(0)
    }finally{f.db.close()}
})

it('a successor settles the exact predecessor unknown Stop without replaying or rewriting its actor',async()=>{
    const f=fixture();try{
        const commandId=crypto.randomUUID();f.unknown()
        expect(await (await f.action('delete',commandId)).json()).toMatchObject({state:'unknown',deleted:false})
        const next=successor(f);f.stopped()
        const response=await f.post('room-tools/agent',{commandId,agent:'alex',action:'delete'},next.issue.token)
        expect(response.status).toBe(200);expect(await response.json()).toMatchObject({deleted:true})
        expect(f.calls).toHaveLength(2);expect(f.calls[1]).toMatchObject({operationId:commandId,inspectOnly:true})
        expect(f.db.prepare('SELECT manager_id FROM room_native_agent_actions WHERE command_id=?').get(commandId)).toEqual({manager_id:f.manager.member.id})
        expect(f.db.prepare('SELECT count(*) count FROM room_native_member_operations').get()).toEqual({count:1})
    }finally{f.db.close()}
})

it('later Managers inherit intermediate predecessor delegations while namespace, manual and private-control guards remain',async()=>{
    const f=fixture();try{
        const middle=successor(f)
        const r=f.rooms.native.reserveTaskAgent('test',f.room.id,middle.issue.credentialId,
            {commandId:crypto.randomUUID(),provider:'codex',workspace:'/tmp'},'available').reservation
        const child=f.enroll(r),next=successor(f,'Morgan')
        const agent=child.member.displayName.toLowerCase().replace(/\s+/g,'-')
        expect(()=>f.rooms.native.managedAgent('foreign',f.room.id,next.member.id,agent)).toThrow('Current Room Manager')
        f.rooms.setNativeOwnerControl('test',f.room.id,1,child.member.id,0,true)
        expect((await f.post('room-tools/agent',{commandId:crypto.randomUUID(),agent,action:'delete'},next.issue.token)).status).toBe(409)
        expect(f.calls).toHaveLength(0)
        f.rooms.setNativeOwnerControl('test',f.room.id,1,child.member.id,0,false)
        expect((await f.post('room-tools/agent',{commandId:crypto.randomUUID(),agent,action:'delete'},middle.issue.token)).status).toBe(401)
        const response=await f.post('room-tools/agent',{commandId:crypto.randomUUID(),agent,action:'delete'},next.issue.token)
        expect(response.status).toBe(200);expect(await response.json()).toMatchObject({deleted:true})
        expect(f.db.prepare('SELECT manager_member_id FROM room_native_task_reservations WHERE command_id=?').get(r.commandId)).toEqual({manager_member_id:middle.member.id})
        expect(f.calls).toHaveLength(1)
    }finally{f.db.close()}
})

it('owner archive stops a delegated Agent before marking archived; preserves exact conversation and retries once',async()=>{
    const f=fixture();try {
        const input={commandId:crypto.randomUUID(),expectedControlEpoch:0},path=`rooms/${f.room.id}/native/agents/${f.child.member.id}/archive`
        const response=await f.post(path,input);expect(response.status).toBe(200)
        expect(f.calls).toHaveLength(1);expect(f.calls[0].hapiSessionId).toBe(f.child.member.sessionId)
        expect(f.member()).toMatchObject({state:'offline',controlEpoch:1,sessionId:f.child.member.sessionId})
        expect(f.member()?.archivedAt).toBeNumber()
        expect((await f.post(path,input)).status).toBe(200);expect(f.calls).toHaveLength(1)
        expect(f.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    } finally {f.db.close()}
})
it('Manager archive and delete use the exact stop; pending outcomes inspect instead of stopping again',async()=>{
    const f=fixture();try {
        const cmd=crypto.randomUUID();f.unknown()
        expect(await (await f.action('archive',cmd)).json()).toMatchObject({state:'unknown',archived:false})
        expect(f.member()?.archivedAt).toBeNull()
        expect(f.calls).toHaveLength(1);expect(f.calls[0].inspectOnly).toBeUndefined()
        f.stopped();expect(await (await f.action('archive',cmd)).json()).toMatchObject({state:'stopped',archived:true})
        expect(f.calls).toHaveLength(2);expect(f.calls[1].inspectOnly).toBe(true)
        await f.action('archive',cmd);expect(f.calls).toHaveLength(2)
        expect(await (await f.action('delete')).json()).toMatchObject({deleted:true})
        expect(f.calls).toHaveLength(2);expect(f.member()).toBeUndefined()
        expect(f.rooms.getSnapshot('test',f.room.id).historicalMembers?.find(m=>m.id===f.child.member.id)?.displayName).toBe(f.child.member.displayName)
    } finally {f.db.close()}
})
it('Manager can delete its active worker; revokes credentials, cancels pending input and preserves Room history',async()=>{
    const f=fixture();try {
        const event=f.rooms.postWorkerMessage(f.manager.issue.token,{commandId:crypto.randomUUID(),recipientIds:[f.child.member.id],text:'@alex Work [需处理]'})
        const cmd=crypto.randomUUID(),response=await f.action('delete',cmd);expect(response.status).toBe(200);expect(await response.json()).toMatchObject({state:'stopped',deleted:true})
        expect(f.calls).toHaveLength(1);expect(f.calls[0].controlEpoch).toBe(0)
        expect((f.db.prepare('SELECT revoked_at FROM room_worker_credentials WHERE id=?').get(f.child.issue.credentialId) as any).revoked_at).toBeNumber()
        expect(f.db.prepare('SELECT state FROM room_deliveries WHERE id=?').get(event.deliveries[0].id)).toEqual({state:'canceled'})
        expect(f.db.prepare('SELECT id FROM room_events WHERE id=?').get(event.event.id)).not.toBeNull()
        await f.action('delete',cmd);expect(f.calls).toHaveLength(1)
    } finally {f.db.close()}
})
it('Manager deletes a confirmed failed setup, including through an already-loaded room_post compatibility tool',async()=>{
    const f=fixture();try {
        const r=f.create();f.rooms.native.selectLaunchMachine('test',f.room.id,r.commandId,'runner');f.rooms.native.markLaunchStarted(f.room.id,r.commandId);f.rooms.native.markLaunchUnknown(f.room.id,r.commandId)
        const body={commandId:crypto.randomUUID(),text:`ROOM_AGENT_V1 {"action":"delete","agent":"${r.displayName?.toLowerCase()}"}`}
        const response=await f.post('room-tools/post',body);expect(response.status).toBe(200);expect(await response.json()).toMatchObject({deleted:true,deliveries:[]})
        expect(f.rooms.native.setupVisible(f.room.id,r.commandId)).toBe(false);expect(f.calls).toHaveLength(0)
        expect((await f.post('room-tools/post',body)).status).toBe(200)
        const collision=await f.post('room-tools/agent',{commandId:body.commandId,agent:'alex',action:'delete'})
        expect(collision.status).toBe(409);expect(f.member()).toBeDefined()
    } finally {f.db.close()}
})
it('worker credentials, Manager, manual Agents, foreign creator and owner private control cannot authorize Manager deletion',async()=>{
    const f=fixture();try {
        const body={commandId:crypto.randomUUID(),agent:'alex',action:'delete'}
        expect((await f.post('room-tools/agent',body,f.child.issue.token)).status).toBe(401)
        expect((await f.action('delete',crypto.randomUUID(),'manager')).status).toBe(401)
        const standing=f.enroll(f.rooms.native.reservePermanentAgent('test',f.room.id,1,{commandId:crypto.randomUUID(),role:'worker',displayName:'Standing',provider:'codex',workspace:'/tmp',machineId:'runner',contextPolicy:{mode:'off'}}).reservation)
        expect((await f.action('delete',crypto.randomUUID(),'standing')).status).toBe(401)
        f.rooms.setNativeOwnerControl('test',f.room.id,1,f.child.member.id,0,true)
        expect((await f.action('delete')).status).toBe(409);expect(f.calls).toHaveLength(0)
        f.rooms.setNativeOwnerControl('test',f.room.id,1,f.child.member.id,0,false)
        f.db.prepare('UPDATE room_native_task_reservations SET owner_user_id=1 WHERE member_id=?').run(f.child.member.id)
        expect((await f.action('delete')).status).toBe(401);expect(f.calls).toHaveLength(0)
    } finally {f.db.close()}
})
it('migrates a nonempty v17 database without changing original bindings',()=>{
    const f=fixture();try {
        const before=f.db.prepare('SELECT * FROM room_native_task_reservations').all()
        f.db.exec('DROP TABLE room_native_agent_actions;UPDATE room_schema_meta SET version=17')
        new RoomStore(f.db)
        expect(f.db.prepare('SELECT * FROM room_native_task_reservations').all()).toEqual(before)
        expect(f.db.prepare('SELECT version FROM room_schema_meta').get()).toEqual({version:18})
    } finally {f.db.close()}
})

it('an earlier unknown Stop is inspected before archive, without a new Stop or premature completion',async()=>{
    const f=fixture();try {
        const old=crypto.randomUUID()
        f.rooms.native.reserveMemberStop('test',f.room.id,1,f.child.member.id,{commandId:old,expectedControlEpoch:0,action:'stop'})
        f.rooms.native.beginMemberStop(f.room.id,old);f.rooms.native.finishMemberStop(f.room.id,old,'unknown')
        const result=await f.action('archive');expect(result.status).toBe(200)
        expect(await result.json()).toMatchObject({archived:true})
        expect(f.calls).toHaveLength(1);expect(f.calls[0]).toMatchObject({operationId:old,inspectOnly:true})
        expect(f.member()).toMatchObject({state:'offline',controlEpoch:1})
    } finally {f.db.close()}
})
it('can explicitly stop an older archived-but-running worker, without changing its native identity',async()=>{
    const f=fixture();try {
        f.rooms.archiveTaskAgentForManager(f.manager.issue.token,{commandId:crypto.randomUUID(),agent:'alex'})
        expect(f.member()?.state).toBe('ready')
        expect(await (await f.action('archive')).json()).toMatchObject({archived:true,state:'stopped'})
        expect(f.calls).toHaveLength(1);expect(f.member()?.sessionId).toBe(f.child.member.sessionId)
    } finally {f.db.close()}
})
it('rejects a target created by another principal before touching its process',async()=>{
    const f=fixture();try {
        f.db.prepare('UPDATE room_native_task_reservations SET manager_member_id=? WHERE member_id=?').run(f.child.member.id,f.child.member.id)
        expect((await f.action('delete')).status).toBe(401);expect(f.calls).toHaveLength(0)
    } finally {f.db.close()}
})
it('keeps manually created task Agents archivable but grants no Manager deletion authority',async()=>{
    const f=fixture();try {
        f.db.prepare('UPDATE room_native_task_reservations SET owner_user_id=1 WHERE member_id=?').run(f.child.member.id)
        expect((await f.action('delete')).status).toBe(401)
        expect(await (await f.action('archive')).json()).toMatchObject({state:'stopped',archived:true})
        expect(f.calls).toHaveLength(1)
    } finally {f.db.close()}
})
it('an old archive flag never substitutes for verified process exit or completes an unknown Stop',async()=>{
    const f=fixture();try {
        f.rooms.archiveTaskAgentForManager(f.manager.issue.token,{commandId:crypto.randomUUID(),agent:'alex'})
        f.unknown();const command=crypto.randomUUID()
        expect(await (await f.action('archive',command)).json()).toMatchObject({state:'unknown',archived:false})
        expect((f.db.prepare('SELECT result_json FROM room_native_agent_actions WHERE command_id=?').get(command) as any).result_json).toBeNull()
        f.stopped();expect(await (await f.action('archive',command)).json()).toMatchObject({state:'stopped',archived:true})
        expect(f.calls[1].inspectOnly).toBe(true)
    } finally {f.db.close()}
})
it('keeps the original Manager creator authority after an owner resumes the same Agent',()=>{
    const f=fixture();try {
        const old=f.db.prepare('SELECT * FROM room_native_task_reservations WHERE command_id=?').get(f.child.r.commandId) as Record<string,unknown>
        const resumed:Record<string,unknown>={...old,command_id:crypto.randomUUID(),launch_nonce:crypto.randomUUID(),request_hash:'resume-hash',target_control_epoch:1,owner_user_id:1,enrollment_credential_id:null,enrollment_epoch:null,
            resume_session_id:old.native_session_key,resume_store_fingerprint:old.provider_store_fingerprint,created_at:Number(old.created_at)+1}
        f.db.prepare("UPDATE room_native_task_reservations SET state='completed' WHERE command_id=?").run(f.child.r.commandId)
        const columns=Object.keys(resumed)
        f.db.prepare(`INSERT INTO room_native_task_reservations (${columns.join(',')}) VALUES (${columns.map(()=>'?').join(',')})`).run(...columns.map(k=>resumed[k]) as any[])
        expect(f.rooms.native.managedAgent('test',f.room.id,f.manager.member.id,'alex')).toMatchObject({commandId:resumed.command_id,ownerUserId:1})
    } finally {f.db.close()}
})
it('restore reports that a stopped conversation needs explicit owner resume, without pretending it is running',async()=>{
    const f=fixture();try {
        expect((await f.action('archive')).status).toBe(200)
        const restored=await f.action('restore');expect(restored.status).toBe(200)
        expect(await restored.json()).toMatchObject({restored:true,nextAction:'owner_resume_required'})
        expect(f.member()).toMatchObject({state:'offline',sessionId:f.child.member.sessionId})
        expect(f.calls).toHaveLength(1)
    } finally {f.db.close()}
})
