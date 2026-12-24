import { expect, it } from 'bun:test'
import { Database } from 'bun:sqlite'
import { Hono } from 'hono'
import { RoomStore } from './store'
import { createRoomToolRoutes } from '../web/routes/roomTools'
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
    const post=(path:string,input:any,credential=manager.issue.token)=>app.request('/api/'+path,{method:'POST',headers:{authorization:'Bearer '+credential,'content-type':'application/json'},body:JSON.stringify(input)})
    const action=(action:string,commandId=crypto.randomUUID(),agent=child.member.displayName.toLowerCase())=>post('room-tools/agent',{commandId,agent,action})
    const member=()=>rooms.getSnapshot(ns,room.id).members.find(m=>m.id===child.member.id)
    return {app,db,rooms,room,manager,child,create,enroll,engine,post,action,member,calls,unknown:()=>outcome='unknown',stopped:()=>outcome='stopped'}
}

it('serves a versioned authenticated catalog and rejects unknown or invalid invocations',async()=>{
 const f=fixture();try{
  const catalogResponse=await f.app.request('/api/room-tools/catalog',{headers:{authorization:'Bearer '+f.manager.issue.token}})
  expect(catalogResponse.status).toBe(200);const published:any=await catalogResponse.json();expect(published.revision).toMatch(/^[a-f0-9]{64}$/);expect(published.tools.find((t:any)=>t.name==='room_agent').inputSchema.properties.action.enum).toContain('delete')
  expect((await f.app.request('/api/room-tools/catalog')).status).toBe(401)
  const get=(credential:string)=>f.post('room-tools/invoke',{name:'room_members',arguments:{}},credential)
  const catalog=await f.post('room-tools/invoke',{name:'room_post',arguments:{text:'missing recipient and intent'}})
  expect(catalog.status).toBe(422)
  expect((await get('room_invalid')).status).toBe(401)
  expect((await f.post('room-tools/invoke',{name:'room_delete_everything',arguments:{}})).status).toBe(422)
  expect((await f.post('room-tools/invoke',{name:'room_agent',arguments:{agent:'alex',action:'bad'}})).status).toBe(422)
 }finally{f.db.close()}
})
it('reuses Room authorization, write identity and read proofs through the tool service',async()=>{
 const f=fixture();try{
  const event=f.rooms.postWorkerMessage(f.child.issue.token,{commandId:crypto.randomUUID(),text:'@manager hello [仅通知]',recipientIds:[f.manager.member.id]})
  const body={name:'room_agent',arguments:{agent:f.child.member.displayName.toLowerCase(),action:'delete',commandId:crypto.randomUUID()}}
  expect((await f.post('room-tools/invoke',body,f.child.issue.token)).status).toBe(401)
  const deleted=await f.post('room-tools/invoke',body);expect(deleted.status).toBe(200)
  expect(JSON.parse((await deleted.json() as any).content[0].text)).toMatchObject({deleted:true,state:'stopped'})
  expect((await f.post('room-tools/invoke',body)).status).toBe(200);expect(f.calls).toHaveLength(1)
  const read=await f.post('room-tools/invoke',{name:'room_read',arguments:{afterSeq:event.event.seq-1,limit:1}})
  expect(read.status).toBe(200);expect(read.headers.get('x-room-read-proof')).toBeTruthy()
  expect(JSON.parse((await read.json() as any).content[0].text).events[0].id).toBe(event.event.id)
 }finally{f.db.close()}
})
