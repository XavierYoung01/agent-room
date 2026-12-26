import type { RoomSnapshot } from '@hapi/protocol/rooms'
import { hostname } from 'node:os'
import { describe, expect, it } from 'bun:test'
import { Hono } from 'hono'
import { Database } from 'bun:sqlite'
import { RoomStore } from '../../rooms/store'
import type { Store } from '../../store'
import type { SSEManager } from '../../sse/sseManager'
import type { SyncEngine } from '../../sync/syncEngine'
import type { WebAppEnv } from '../middleware/auth'
import { createRoomsRoutes } from './rooms'

for (const provider of ['claude','codex'] as const) for (const lostEnrollment of [false,true]) describe(`${provider} Manager ${lostEnrollment?'lost enrollment':'default'}`,()=>{
    it('applies the provider default before enrollment and never resets it on a creation retry',async()=>{
        const db=new Database(':memory:')
        db.exec("CREATE TABLE sessions(id TEXT PRIMARY KEY,namespace TEXT,machine_id TEXT,metadata TEXT); CREATE TABLE machines(id TEXT PRIMARY KEY,namespace TEXT,active INTEGER); INSERT INTO machines VALUES ('runner','test',1)")
        const rooms=new RoomStore(db),events:string[]=[],broadcasts:Array<{type:string;namespace:string;roomId:string;eventId:string;seq:number}>=[]
        const engine={
            getOnlineMachinesByNamespace:()=>[{id:'runner',active:true,namespace:'test',metadata:{host:hostname(),capabilities:['launch-native-room-task'],workspaceRoots:['/tmp']}}],
            launchNativeRoomTask:async(input:Record<string,string>)=>{
                events.push('launch')
                const key=crypto.randomUUID(),sid=crypto.randomUUID(),fingerprint='a'.repeat(64)
                db.prepare('INSERT INTO sessions VALUES (?,?,?,?)').run(sid,'test','runner',JSON.stringify({startedBy:'runner',machineId:'runner',[provider+'SessionId']:key,[provider+'StoreFingerprint']:fingerprint,capabilities:{concurrentClients:true},nativeSessionRenameVersion:1,...(provider==='claude'?{claudeNativeIdentitySource:'sdk-session-start'}:{})}))
                const {namespace,workspace,...identity}=input
                return {state:'bound',receipt:{...identity,nativeSessionKey:key,providerStoreFingerprint:fingerprint,hapiSessionId:sid,runnerGeneration:'r1'}}
            },
            getSession:(id:string)=>({metadata:JSON.parse((db.query('SELECT metadata FROM sessions WHERE id=?').get(id) as {metadata:string}).metadata)}),
            renameNativeSession:async(_id:string,_nativeId:string,title:string)=>{events.push('title:'+title);return {nativeSessionId:_nativeId,title}},
            applySessionConfig:async(_id:string,config:{permissionMode:string})=>{events.push('mode:'+config.permissionMode)},
            enrollNativeRoomTask:async(input:{hapiSessionId:string;credentialId:string;binding:{runnerGeneration:string}})=>{
                events.push('enroll');if(lostEnrollment)throw Error('lost enrollment response');return {...input,runnerGeneration:input.binding.runnerGeneration}
            }
        } as unknown as SyncEngine
        const app=new Hono<WebAppEnv>();app.use('*',async(c,next)=>{c.set('namespace','test');c.set('userId',1);await next()})
        app.route('/',createRoomsRoutes({rooms} as Store,()=>({broadcast:(event:typeof broadcasts[number])=>broadcasts.push(event)} as unknown as SSEManager),undefined,undefined,()=>engine))
        try {
            const input={commandId:crypto.randomUUID(),name:'Private mode',directory:'/tmp',arrangement:'',managerProvider:provider}
            const create=()=>app.request('/rooms',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(input)})
            const wrong=await app.request('/rooms',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({...input,managerMachineId:'remote-runner'})})
            expect(wrong.status).toBe(409)
            expect(events).toEqual([])
            const first=await create()
            expect(first.status).toBe(201)
            const created=await first.json() as {snapshot:RoomSnapshot};expect(created).toMatchObject({managerLaunch:{state:lostEnrollment?'needs-inspection':'ready'}})
            const joined=rooms.listEvents('test',created.snapshot.room.id,0,10).events.find(event=>event.kind==='member_added')!
            expect(joined).toBeDefined()
            expect(broadcasts).toContainEqual({type:'room-event',namespace:'test',roomId:joined.roomId,eventId:joined.id,seq:joined.seq})
            expect(events).toEqual(['launch','mode:'+(provider==='claude'?'bypassPermissions':'yolo'),'enroll',
                ...(!lostEnrollment?['title:Private mode - Manager']:[])])
            expect((await create()).status).toBe(200)
            expect(events.filter(value=>value.startsWith('mode:'))).toHaveLength(1)
            expect(events.filter(value=>value==='launch')).toHaveLength(1)
            expect(rooms.listEvents('test',created.snapshot.room.id,0,10).events.filter(event=>event.kind==='member_added')).toHaveLength(1)
        } finally {db.close()}
    })
})
