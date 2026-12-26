import {describe,it,expect} from 'bun:test'
import {hostname} from 'node:os'
import {Hono} from 'hono'
import {Database} from 'bun:sqlite'
import {RoomStore} from '../../rooms/store'
import type {Store} from '../../store'
import type {SyncEngine} from '../../sync/syncEngine'
import type {WebAppEnv} from '../middleware/auth'
import {createRoomsRoutes} from './rooms'

function fixture(provider:'claude'|'codex'='codex') {
    const db=new Database(':memory:')
    db.exec("PRAGMA foreign_keys=ON; CREATE TABLE sessions(id TEXT PRIMARY KEY,namespace TEXT,machine_id TEXT,metadata TEXT); CREATE TABLE machines(id TEXT PRIMARY KEY,namespace TEXT,active INTEGER); INSERT INTO machines VALUES('runner','test',1)")
    const rooms=new RoomStore(db),nativeId=crypto.randomUUID(),fingerprint='a'.repeat(64),calls:string[]=[]
    let active=false,lost=false,wrong=false,usage='not_detected'
    const machine={id:'runner',active:true,namespace:'test',metadata:{host:hostname(),workspaceRoots:['/tmp'],capabilities:['launch-native-room-task']}}
    const engine={
        getOnlineMachinesByNamespace:(ns:string)=>ns==='test'?[machine]:[],
        getSessions:()=>active?[{active:true,metadata:{machineId:'runner',[provider+'SessionId']:nativeId,[provider+'StoreFingerprint']:fingerprint}}]:[],
        listNativeRoomSessions:async(request:any)=>{calls.push('catalog');return {sessions:[{provider,nativeSessionId:nativeId,providerStoreFingerprint:fingerprint,workspace:request.workspace,title:'Original work',usage,modifiedAt:123}],nextOffset:request.offset===0?50:null}},
        launchNativeRoomTask:async(request:any)=>{
            calls.push('launch');if(lost)throw Error('lost launch reply')
            expect(request.resume).toEqual({nativeSessionId:nativeId,providerStoreFingerprint:fingerprint})
            const sid=crypto.randomUUID(),key=wrong?crypto.randomUUID():nativeId
            db.prepare('INSERT INTO sessions VALUES(?,?,?,?)').run(sid,'test','runner',JSON.stringify({startedBy:'runner',machineId:'runner',[provider+'SessionId']:key,[provider+'StoreFingerprint']:fingerprint,capabilities:{concurrentClients:true},...(provider==='claude'?{claudeNativeIdentitySource:'sdk-session-start'}:{})}))
            const {namespace,workspace,resume,...identity}=request
            return {state:'bound',receipt:{...identity,nativeSessionKey:key,providerStoreFingerprint:fingerprint,hapiSessionId:sid,runnerGeneration:'r1'}}
        },
        applySessionConfig:async()=>{calls.push('permission')},renameNativeSession:async()=>{calls.push('rename')},
        enrollNativeRoomTask:async(input:any)=>{calls.push('enroll');return {...input,runnerGeneration:input.binding.runnerGeneration}}
    } as unknown as SyncEngine
    const app=new Hono<WebAppEnv>();app.use('*',async(c,next)=>{c.set('namespace',c.req.header('ns')??'test');c.set('userId',1);await next()})
    app.route('/',createRoomsRoutes({rooms} as Store,()=>null,undefined,undefined,()=>engine))
    const input={commandId:crypto.randomUUID(),name:'Private existing Manager',directory:'/tmp',arrangement:'',managerProvider:provider,
        managerResume:{nativeSessionId:nativeId,providerStoreFingerprint:fingerprint},confirmPreviousProcessEnded:true}
    const post=(path:string,value:unknown,headers:Record<string,string>={})=>app.request(path,{method:'POST',headers:{'content-type':'application/json',...headers},body:JSON.stringify(value)})
    return {db,rooms,post,input,calls,setUsage:(v:string)=>{usage=v},setActive:(v:boolean)=>{active=v},setLost:()=>{lost=true},setWrong:()=>{wrong=true}}
}
for(const provider of ['claude','codex'] as const)describe(provider+' existing Manager',()=>{
    it('adopts one fixed native conversation, preserves provider settings/title and retries without launching again',async()=>{
        const f=fixture(provider);try{
            const first=await f.post('/rooms',f.input);expect(first.status).toBe(201)
            const result:any=await first.json();expect(result.managerLaunch.state).toBe('ready')
            const rows=f.rooms.native.listReservations('test',result.snapshot.room.id)
            expect(rows).toHaveLength(1);expect(rows[0]).toMatchObject({nativeSessionKey:f.input.managerResume.nativeSessionId,resume:f.input.managerResume})
            expect(result.snapshot.members.filter((m:any)=>m.kind==='manager')).toHaveLength(1)
            f.setActive(true)
            expect((await f.post('/rooms',f.input)).status).toBe(200)
            expect(f.calls.filter(c=>c==='launch')).toHaveLength(1)
            expect(f.calls).not.toContain('permission');expect(f.calls).not.toContain('rename')
            expect((await f.post('/rooms',{...f.input,managerResume:{...f.input.managerResume,nativeSessionId:crypto.randomUUID()}})).status).toBe(409)
            expect((await f.post('/rooms',{...f.input,commandId:crypto.randomUUID()})).status).toBe(409)
            expect(f.rooms.listRooms('test')).toHaveLength(1)
            expect(f.db.query('PRAGMA foreign_key_check').all()).toEqual([])
        }finally{f.db.close()}
    })
    it('records the adopted provider on the Manager so the owner can control it',async()=>{
        // Regression: the placeholder kept provider "system", so every owner action (input, model, control)
        // failed with "Native member session identity changed" for any provider except Codex.
        const f=fixture(provider);try{
            const created:any=await (await f.post('/rooms',f.input)).json()
            expect(created.managerLaunch.state).toBe('ready')
            const roomId=created.snapshot.room.id
            const manager=f.rooms.getSnapshot('test',roomId).members.find(m=>m.kind==='manager')!
            expect(manager).toMatchObject({provider,role:'manager',state:'ready',executionBackend:'native-hapi'})
            expect(()=>f.rooms.nativeOwnerSession('test',roomId,1,manager.id,manager.controlEpoch)).not.toThrow()
        }finally{f.db.close()}
    })
    it('repairs a Manager adopted before its provider was recorded, but leaves a working legacy Codex Manager untouched',async()=>{
        const f=fixture(provider);try{
            const created:any=await (await f.post('/rooms',f.input)).json()
            const roomId=created.snapshot.room.id
            const manager=f.rooms.getSnapshot('test',roomId).members.find(m=>m.kind==='manager')!
            // The row shape earlier releases left behind for an adopted Manager.
            f.db.prepare("UPDATE room_members SET provider='system',role='Manager awaiting owner session choice' WHERE id=?").run(manager.id)
            const control=(store:RoomStore)=>()=>store.nativeOwnerSession('test',roomId,1,manager.id,manager.controlEpoch)
            if(provider==='claude')expect(control(f.rooms)).toThrow('Native member session identity changed')
            else expect(control(f.rooms)).not.toThrow()
            const restarted=new RoomStore(f.db)
            expect(control(restarted)).not.toThrow()
            expect(f.db.prepare('SELECT provider,role FROM room_members WHERE id=?').get(manager.id)).toEqual(
                provider==='claude'?{provider:'claude',role:'manager'}:{provider:'system',role:'Manager awaiting owner session choice'})
            // Idempotent: a further start changes nothing.
            const before=f.db.prepare('SELECT updated_at FROM room_members WHERE id=?').get(manager.id)
            new RoomStore(f.db)
            expect(f.db.prepare('SELECT updated_at FROM room_members WHERE id=?').get(manager.id)).toEqual(before)
            expect(f.db.query('PRAGMA foreign_key_check').all()).toEqual([])
        }finally{f.db.close()}
    })
    it('blocks unconfirmed/active/cross-namespace/cross-origin adoption before Room creation or launch',async()=>{
        const f=fixture(provider);try{
            const {confirmPreviousProcessEnded,...unconfirmed}=f.input
            expect((await f.post('/rooms',unconfirmed)).status).toBe(400)
            expect((await f.post('/rooms',f.input,{ns:'other'})).status).toBe(409)
            expect((await f.post('/rooms',f.input,{origin:'https://other.invalid'})).status).toBe(403)
            f.setActive(true);expect((await f.post('/rooms',f.input)).status).toBe(409)
            expect(f.rooms.listRooms('test')).toHaveLength(0);expect(f.calls).toEqual([])
        }finally{f.db.close()}
    })
    it('keeps a lost or mismatched launch inspectable and never substitutes a new conversation',async()=>{
        for(const mismatch of [false,true]){const f=fixture(provider);try{
            if(mismatch)f.setWrong();else f.setLost()
            const first:any=await (await f.post('/rooms',f.input)).json()
            expect(first.managerLaunch.state).toBe('needs-inspection')
            expect(f.rooms.native.listReservations('test',first.snapshot.room.id)[0]?.state).toBe('unknown_attempt')
            expect((await f.post('/rooms',f.input)).status).toBe(200)
            expect(f.calls.filter(c=>c==='launch')).toHaveLength(1)
        }finally{f.db.close()}}
    })
})
it('lists provider sessions before a Room exists, with paging, local namespace and active-use flags',async()=>{
    const f=fixture();try{
        const query={machineId:'runner',provider:'codex',workspace:'/tmp',offset:0}
        const first:any=await(await f.post('/rooms/native/saved-sessions',query)).json()
        expect(first.sessions[0]).toMatchObject({title:'Original work',unavailable:false});expect(first.nextOffset).toBe(50)
        f.setActive(true)
        expect((await(await f.post('/rooms/native/saved-sessions',{...query,offset:50})).json() as any).sessions[0].unavailable).toBe(true)
        expect((await f.post('/rooms/native/saved-sessions',query,{ns:'other'})).status).toBe(409)
        expect((await f.post('/rooms/native/saved-sessions',query,{origin:'https://other.invalid'})).status).toBe(403)
        expect((await f.post('/rooms/native/saved-sessions',{...query,machineId:'remote'})).status).toBe(409)
        expect((await f.post('/rooms/native/saved-sessions',{...query,offset:-1})).status).toBe(422)
        expect((await f.post('/rooms/native/saved-sessions',{...query,workspace:'/nonexistent-private-manager-fixture'})).status).toBe(422)
        expect(f.rooms.listRooms('test')).toHaveLength(0)
    }finally{f.db.close()}
})

it.each(['in_use','unknown'])('rechecks native occupancy at creation and leaves no blank Room (%s)',async usage=>{
 const f=fixture();try{f.setUsage(usage);const response=await f.post('/rooms',f.input);expect(response.status).toBe(409);expect(f.rooms.listRooms('test')).toHaveLength(0);expect(f.calls).not.toContain('launch')}finally{f.db.close()}
})
