import { describe, it, expect } from 'bun:test'
import { Database } from 'bun:sqlite'
import { Hono } from 'hono'
import { hostname } from 'node:os'
import { realpathSync } from 'node:fs'
import { RoomStore } from '../../rooms/store'
import { ModelApiStore, MODEL_APIS_SCHEMA } from '../../store/modelApiStore'
import { createNativeRoomsRoutes } from './nativeRooms'
import type { WebAppEnv } from '../middleware/auth'
import type { Store } from '../../store'
import type { SyncEngine } from '../../sync/syncEngine'
import { RoomTaskAgentRequestSchema } from '@hapi/protocol/roomAgentPolicy'

function fixture() {
    const db=new Database(':memory:')
    db.exec(`PRAGMA foreign_keys=ON; CREATE TABLE sessions(id TEXT PRIMARY KEY,namespace TEXT,machine_id TEXT,metadata TEXT);
        CREATE TABLE machines(id TEXT PRIMARY KEY,namespace TEXT,active INTEGER); INSERT INTO machines VALUES ('runner','test',1)`)
    const rooms=new RoomStore(db)
    db.exec(MODEL_APIS_SCHEMA)
    const modelApis=new ModelApiStore(db)
    const room=rooms.createRoom('test',1,{commandId:crypto.randomUUID(),name:'Custom',directory:realpathSync('/tmp'),arrangement:''}).snapshot.room
    let launches=0,configs=0,enrollments=0,sid=crypto.randomUUID(),nativeId=crypto.randomUUID()
    let runtime:any=null,capability=true
    let failNext=false,unconfirmed=false
    const failedLaunches=new Map<string,any>()
    const machine=()=>({id:'runner',namespace:'test',active:true,metadata:{host:hostname(),capabilities:['launch-native-room-task',...(capability?['custom-pi-room-agent-v1']:[])]}})
    const engine={getAgentAvailability:async()=>({agents:[{agent:'pi',available:true}]}),getMachine:machine,getOnlineMachinesByNamespace:()=>[machine()],getSession:()=>runtime,getSessionByNamespace:()=>runtime,
        getSessions:()=>runtime?[runtime]:[],applySessionConfig:async()=>{configs++},
        launchNativeRoomTask:async(command:any)=>{
            launches++;expect(command.piConnection.apiKey).toBe('fixture-secret');
            if(failNext){failNext=false;const {piConnection,...identity}=command;failedLaunches.set(command.commandId,identity);return{state:'unknown_attempt'}}
            if(command.resume){expect(command.resume.nativeSessionId).toBe(nativeId)}
            const metadata={startedBy:'runner',machineId:'runner',flavor:'pi',piSessionId:nativeId,
                piStoreFingerprint:'a'.repeat(64),piNativeIdentitySource:'rpc-get-state'}
            db.prepare('INSERT OR REPLACE INTO sessions VALUES (?,?,?,?)').run(sid,'test','runner',JSON.stringify(metadata))
            runtime={id:sid,namespace:'test',active:true,thinking:false,metadata,agentState:{requests:{}}}
            return{state:'bound',receipt:{roomId:room.id,commandId:command.commandId,memberId:command.memberId,launchNonce:command.launchNonce,
                provider:'pi',nativeSessionKey:nativeId,providerStoreFingerprint:'a'.repeat(64),hapiSessionId:sid,machineId:'runner',runnerGeneration:'r1'}}
        },inspectNativeRoomTask:async(request:any)=>{
            const identity=failedLaunches.get(request.commandId)
            return !identity||unconfirmed?{state:'unknown_attempt'}:{state:'initial_failed',proof:{...identity,runnerGeneration:'r1',reason:'not_started'}}
        },enrollNativeRoomTask:async(request:any)=>{enrollments++;return{hapiSessionId:sid,credentialId:request.credentialId,runnerGeneration:'r1'}},
        inspectNativeRoomEnrollment:async(request:any)=>({hapiSessionId:sid,credentialId:request.credentialId,runnerGeneration:'r1'}),
        stopNativeRoomSession:async(request:any)=>{runtime.active=false;return{operationId:request.operationId,hapiSessionId:sid,state:'stopped'}}
    } as unknown as SyncEngine
    const app=new Hono<WebAppEnv>()
    app.use('*',async(c,next)=>{c.set('namespace',c.req.header('ns')??'test');c.set('userId',Number(c.req.header('uid')??1));await next()})
    app.route('/',createNativeRoomsRoutes({rooms,modelApis} as Store,()=>engine))
    const path=`/rooms/${room.id}/native`
    const post=(suffix:string,body:any,headers:Record<string,string>={})=>app.request(path+'/'+suffix,{method:'POST',headers:{'content-type':'application/json',...headers},body:JSON.stringify(body)})
    const connection={baseUrl:'http://127.0.0.1:7777/v1',apiKey:'fixture-secret',model:'fixture-qwen',contextWindow:131072,maxTokens:4096}
    const input={commandId:crypto.randomUUID(),provider:'pi',displayName:'Alex',role:'worker',workspace:realpathSync('/tmp'),machineId:'runner',piConnection:connection}
    return{db,rooms,room,path,app,post,input,connection,modelApis,launches:()=>launches,configs:()=>configs,enrollments:()=>enrollments,disableCapability:()=>capability=false,failNext:()=>failNext=true,unconfirmed:()=>unconfirmed=true}
}

describe('owner-managed custom Pi Agents',()=>{
    it.each(['agents','task-agents'])('resolves a saved API server-side for %s and copies the connection',async(path)=>{
        const f=fixture();try{
            const saved=f.modelApis.save('test',1,null,{name:'Saved',baseUrl:f.connection.baseUrl,apiKey:f.connection.apiKey})!
            const {baseUrl,apiKey,...model}=f.connection
            const request={...f.input,piConnection:model,modelApiId:saved.id,...(path==='task-agents'?{role:undefined,objective:'Research'}:{})}
            expect((await f.post(path,request,{uid:'2'})).status).toBe(403)
            const other=f.modelApis.save('test',2,null,{name:'Private',baseUrl,apiKey})!
            expect((await f.post(path,{...request,modelApiId:other.id})).status).toBe(404)
            expect(f.launches()).toBe(0)
            const response=await f.post(path,request);expect(response.status).toBe(201)
            const text=await response.text();expect(text).not.toContain(apiKey)
            const {member}=JSON.parse(text)
            f.modelApis.remove('test',1,saved.id)
            expect(f.rooms.native.getPiConnection('test',f.room.id,member.id)).toEqual(f.connection)
        }finally{f.db.close()}
    })
    it('creates, binds and enrolls Pi once without Codex/Claude defaults or public secrets',async()=>{
        const f=fixture();try{
            const response=await f.post('agents',f.input);expect(response.status).toBe(201)
            const raw=await response.text();expect(raw).not.toContain('fixture-secret')
            const {member}=JSON.parse(raw);expect(member.provider).toBe('pi');expect(member.executionBackend).toBe('native-hapi')
            expect(f.rooms.nativeSessionBelongsToMember('test',f.room.id,member.id,member.sessionId)).toBe(true)
            const status=await f.app.request(`${f.path}/agents/${member.id}/pi-connection`)
            expect(await status.json()).toEqual({...f.connection,apiKey:undefined,keySaved:true})
            const state=await f.app.request(f.path+'/state');expect(await state.text()).not.toContain('fixture-secret')
            expect(JSON.stringify(f.rooms.getSnapshot('test',f.room.id))).not.toContain('fixture-secret')
            expect((await f.post('agents',f.input)).status).toBe(200)
            expect(f.launches()).toBe(1);expect(f.enrollments()).toBe(1);expect(f.configs()).toBe(0)
            expect(f.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
        }finally{f.db.close()}
    })
    it('requires owner, namespace, valid URL/model/limits and an updated Runner before reservation',async()=>{
        const f=fixture();try{
            expect((await f.post('agents',f.input,{uid:'2'})).status).toBe(403)
            expect((await f.post('agents',f.input,{ns:'foreign'})).status).toBe(404)
            for(const patch of [{baseUrl:'file:///tmp'}, {baseUrl:'https://u:p@example.com/v1'}, {baseUrl:'https://example.com/v1?api_key=secret'}, {model:''},{maxTokens:200000}])
                expect((await f.post('agents',{...f.input,piConnection:{...f.connection,...patch}})).status).toBe(422)
            f.disableCapability();expect((await f.post('agents',f.input)).status).toBe(409)
            expect(f.rooms.native.listReservations('test',f.room.id)).toHaveLength(0);expect(f.launches()).toBe(0)
            expect(RoomTaskAgentRequestSchema.safeParse({...f.input,objective:'delegate'}).success).toBe(false)
        }finally{f.db.close()}
    })
    it('keeps keys private, edits only a stopped exact Agent and resumes its same session',async()=>{
        const f=fixture();try{
            const {member}=await(await f.post('agents',f.input)).json() as any
            const fields={baseUrl:f.connection.baseUrl,model:f.connection.model,contextWindow:262144,maxTokens:8192,expectedControlEpoch:member.controlEpoch}
            expect((await f.post(`agents/${member.id}/pi-connection`,fields)).status).toBe(409)
            expect((await f.post(`agents/${member.id}/stop`,{commandId:crypto.randomUUID(),expectedControlEpoch:member.controlEpoch,action:'stop'})).status).toBe(200)
            const stopped=f.rooms.getSnapshot('test',f.room.id).members.find(m=>m.id===member.id)!
            expect(stopped.state).toBe('offline')
            expect((await f.post(`agents/${member.id}/pi-connection`,{...fields,expectedControlEpoch:stopped.controlEpoch-1})).status).toBe(409)
            expect((await f.post(`agents/${member.id}/pi-connection`,{...fields,expectedControlEpoch:stopped.controlEpoch})).status).toBe(200)
            expect(f.rooms.native.getPiConnection('test',f.room.id,member.id)?.apiKey).toBe('fixture-secret')
            expect((await f.post(`agents/${member.id}/resume`,{commandId:crypto.randomUUID(),expectedControlEpoch:stopped.controlEpoch})).status).toBe(200)
            const resumed=f.rooms.getSnapshot('test',f.room.id).members.find(m=>m.id===member.id)!
            expect(resumed.sessionId).toBe(member.sessionId);expect(f.launches()).toBe(2)
            expect((await f.app.request(`${f.path}/agents/${member.id}/pi-connection`,{headers:{uid:'2'}})).status).toBe(403)
        }finally{f.db.close()}
    })
})

it('removes the saved Pi key after exact member removal and keeps the historical identity',async()=>{
    const f=fixture();try{
        const {member}=await(await f.post('agents',f.input)).json() as any
        expect((await f.post(`agents/${member.id}/stop`,{commandId:crypto.randomUUID(),expectedControlEpoch:member.controlEpoch,action:'remove'})).status).toBe(200)
        expect(f.rooms.native.getPiConnection('test',f.room.id,member.id)).toBeNull()
        expect(f.rooms.getSnapshot('test',f.room.id).historicalMembers?.find(m=>m.id===member.id)?.displayName).toBe('Alex')
    }finally{f.db.close()}
})

it('migrates a nonempty v15 Room ledger without altering retained native records',()=>{
    const f=fixture();try{
        // Reconstruct the exact reviewed v15 table, retaining a real Claude reservation.
        const request={...f.input,role:'worker' as const,contextPolicy:{mode:'off' as const},provider:'claude' as const,piConnection:undefined}
        const {piConnection,...plain}=request
        f.rooms.native.reservePermanentAgent('test',f.room.id,1,plain)
        const before=f.db.prepare('SELECT * FROM room_native_task_reservations').all()
        const sql=(f.db.prepare("SELECT sql FROM sqlite_master WHERE name='room_native_task_reservations'").get() as {sql:string}).sql
        const indexes=f.db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND tbl_name='room_native_task_reservations' AND sql IS NOT NULL").all() as {sql:string}[]
        f.db.transaction(()=>{
            f.db.exec(sql.replace('CREATE TABLE "room_native_task_reservations"','CREATE TABLE old_reservations').replace('CREATE TABLE room_native_task_reservations','CREATE TABLE old_reservations').replace("'claude','codex','pi'","'claude','codex'"))
            f.db.exec('INSERT INTO old_reservations SELECT * FROM room_native_task_reservations; DROP TABLE room_native_task_reservations; ALTER TABLE old_reservations RENAME TO room_native_task_reservations')
            for(const index of indexes)f.db.exec(index.sql)
            f.db.exec('DROP TABLE room_native_agent_actions; DROP TABLE room_native_launch_setups; DROP TABLE room_pi_connections; UPDATE room_schema_meta SET version=15')
        })()
        new RoomStore(f.db)
        expect(f.db.prepare('SELECT * FROM room_native_task_reservations').all()).toEqual(before)
        expect(f.db.prepare('SELECT version FROM room_schema_meta').get()).toEqual({version:18})
        expect(f.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    }finally{f.db.close()}
})

describe('failed Pi setup recovery',()=>{
    it('keeps redacted configuration, reports inspection, retries once with the saved key and hides the prior attempt',async()=>{
        const f=fixture();try{
            f.failNext();expect((await f.post('agents',f.input)).status).toBe(503)
            const old=f.rooms.native.getReservation('test',f.room.id,f.input.commandId)!
            const setup=await f.app.request(`${f.path}/launches/${old.commandId}/setup`)
            expect(setup.status).toBe(200);const raw=await setup.text();expect(raw).not.toContain('fixture-secret');expect(JSON.parse(raw).piConnection.keySaved).toBe(true)
            const inspected=await f.post(`launches/${old.commandId}/inspect`,{});expect((await inspected.json() as any).result).toBe('failed')
            const {apiKey,...connection}=f.connection
            const retry={...f.input,commandId:crypto.randomUUID(),displayName:'Updated',piConnection:{...connection,maxTokens:2048}}
            const results=await Promise.all([f.post(`launches/${old.commandId}/retry`,retry),f.post(`launches/${old.commandId}/retry`,retry)])
            expect(results.some(r=>r.status===201)).toBe(true);expect(f.launches()).toBe(2);expect(f.enrollments()).toBe(1)
            const child=f.rooms.native.setupRetry('test',f.room.id,old.commandId)!
            expect(f.rooms.native.getPiConnection('test',f.room.id,child.memberId)).toEqual({...f.connection,maxTokens:2048})
            expect(f.rooms.native.getPiConnection('test',f.room.id,old.memberId)).toBeNull()
            expect(f.rooms.native.setupVisible(f.room.id,old.commandId)).toBe(false)
            expect((await f.post(`launches/${old.commandId}/retry`,retry)).status).toBe(200)
            expect(f.launches()).toBe(2)
        }finally{f.db.close()}
    })
    it('does not retry or delete an unconfirmed startup and enforces owner/namespace',async()=>{
        const f=fixture();try{
            f.failNext();await f.post('agents',f.input);f.unconfirmed()
            const path=`launches/${f.input.commandId}`
            expect((await f.post(path+'/delete',{})).status).toBe(409)
            expect((await f.post(path+'/retry',{...f.input,commandId:crypto.randomUUID()})).status).toBe(409)
            expect((await f.post(path+'/delete',{}, {uid:'2'})).status).toBe(403)
            expect((await f.post(path+'/delete',{}, {ns:'other'})).status).toBe(404)
            expect((await f.app.request(f.path+'/'+path+'/setup',{headers:{uid:'2'}})).status).toBe(403)
            expect(f.launches()).toBe(1);expect(f.rooms.native.setupVisible(f.room.id,f.input.commandId)).toBe(true)
            expect(f.rooms.native.getPiConnection('test',f.room.id,f.rooms.native.getReservation('test',f.room.id,f.input.commandId)!.memberId)?.apiKey).toBe('fixture-secret')
        }finally{f.db.close()}
    })
    it('deletes only a confirmed failed setup and keeps the nonsecret at-most-once reservation',async()=>{
        const f=fixture();try{
            f.failNext();await f.post('agents',f.input)
            const old=f.rooms.native.getReservation('test',f.room.id,f.input.commandId)!
            expect((await f.post(`launches/${old.commandId}/delete`,{})).status).toBe(200)
            expect(f.rooms.native.getPiConnection('test',f.room.id,old.memberId)).toBeNull()
            expect(f.rooms.native.getReservation('test',f.room.id,old.commandId)?.state).toBe('failed')
            const state=await (await f.app.request(f.path+'/state')).json() as any
            expect(state.launches.find((r:any)=>r.commandId===old.commandId)).toBeUndefined()
            expect((await f.post(`launches/${old.commandId}/retry`,{...f.input,commandId:crypto.randomUUID()})).status).toBe(404)
            expect((await f.post('agents',f.input)).status).toBe(200);expect(f.launches()).toBe(1)
        }finally{f.db.close()}
    })
})
