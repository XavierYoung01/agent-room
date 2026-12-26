import { createHash } from 'node:crypto'
import { hostname } from 'node:os'
import { NativeRoomCredentialMissingError } from '../../sync/rpcGateway'
import { mkdtempSync, mkdirSync, symlinkSync, rmSync, realpathSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it, expect } from 'bun:test'
import { Hono } from 'hono'
import { Database } from 'bun:sqlite'
import { RoomStore } from '../../rooms/store'
import type { Store } from '../../store'
import type { SyncEngine } from '../../sync/syncEngine'
import type { WebAppEnv } from '../middleware/auth'
import { createNativeRoomsRoutes } from './nativeRooms'

function fixture(directory='/tmp', dataDir?: string) {
    const db = new Database(':memory:')
    db.exec(`PRAGMA foreign_keys=ON;
        CREATE TABLE sessions(id TEXT PRIMARY KEY,namespace TEXT,machine_id TEXT,metadata TEXT);
        CREATE TABLE machines(id TEXT PRIMARY KEY,namespace TEXT,active INTEGER);
        INSERT INTO machines VALUES ('machine','test',1);`)
    const rooms = new RoomStore(db)
    const room = rooms.createRoom('test',1,{commandId:crypto.randomUUID(),name:'Native',directory,arrangement:''}).snapshot.room
    let launches=0,stops=0
    let stopOutcome: 'stopped'|'unknown' = 'stopped'
    const inspections: Array<{operationId:string;hapiSessionId:string;inspectOnly?:true}> = []
    const skillRequests:Array<{sessionId:string;flavor?:string}>=[]
    let skillSource:string|undefined='provider-api'
    let skillFailure=false
    let afterSkillCatalog = () => {}
    let skillNames=[{name:"project-docs",description:"Project records"},{name:"frontend-design",description:"UI"}]
    const renameRequests:Array<{sessionId:string;nativeSessionId:string;title:string}>=[]
    const configRequests:Array<{sessionId:string;config:unknown}>=[]
    const pageRequests:Array<{sessionId:string;options:unknown}>=[]
    const queuedRequests:Array<{sessionId:string;localIds:string[]}>=[]
    let queuedState:{queuedLocalIds:string[];indeterminateLocalIds:string[];invokedLocalMessages:Array<{localId:string;invokedAt:number}>}={queuedLocalIds:[],indeterminateLocalIds:[],invokedLocalMessages:[]}
    const fileRequests:Array<{sessionId:string;path:string}>=[]
    const savedRequests:Array<{workspace:string}>=[]
    let nativeSession: { active: boolean; thinking: boolean; thinkingAt: number; activeTurnStartedAt?:number|null; agentState?:{requests:Record<string,unknown>}; id: string; metadata?:{nativeSessionRenameVersion?:1;path:string;flavor?:string;capabilities?:{concurrentClients:boolean}} } | null = null
    let abortError: Error | null = null
    const directInputs:Array<{id:string;payload:unknown}>=[]
    const answers:Array<{id:string;requestId:string;decision:string}>=[]
    let aborts = 0
    let onInspect = () => {}
    let defaultReported = true
    let machineRename = false
    const engine = {
        getOnlineMachinesByNamespace: (namespace:string) => namespace==='test'?[{id:'machine',namespace:'test',active:true,metadata:{host:hostname(),capabilities:['launch-native-room-task']}}]:[],
        getMachine: (id:string) => id==='machine' ? { id,active:true,namespace:'test',metadata:{capabilities:['launch-native-room-task',...(machineRename?['rename-native-room-session']:[])]} } : {id,active:true,namespace:'other'},
        getSessionByNamespace: () => nativeSession,
        getSession: () => nativeSession,
        sendMessage: async(id:string,payload:unknown)=>{directInputs.push({id,payload})},
        approvePermission: async(id:string,requestId:string)=>{answers.push({id,requestId,decision:'approved'})},
        denyPermission: async(id:string,requestId:string)=>{answers.push({id,requestId,decision:'denied'})},
        getSessions: () => nativeSession ? [nativeSession] : [],
        nativeSessionRoomOwner: (sessionId:string,namespace:string) => rooms.nativeSessionRoomOwner(namespace,sessionId),
        renameNativeSession:async(sessionId:string,nativeSessionId:string,title:string)=>{renameRequests.push({sessionId,nativeSessionId,title});return {nativeSessionId,title}},
        renameNativeRoomSession:async(request:{hapiSessionId:string;nativeSessionKey:string;title:string})=>{renameRequests.push({sessionId:request.hapiSessionId,nativeSessionId:request.nativeSessionKey,title:request.title});return {success:true,title:request.title}},
        renameSession:async()=>{},
        applySessionConfig: async(sessionId:string,config:unknown) => {configRequests.push({sessionId,config})},
        getQueuedState: (sessionId:string,localIds:string[]) => {queuedRequests.push({sessionId,localIds});return queuedState},
        getMessagesPage: (sessionId:string,options:unknown) => {
            pageRequests.push({sessionId,options})
            return {messages:[],hasMore:false,epoch:0}
        },
        readSessionFile: async(sessionId:string,path:string) => {
            fileRequests.push({sessionId,path})
            return {success:true,content:btoa('hello')}
        },
        listSkills:async(sessionId:string,flavor?:string)=>{skillRequests.push({sessionId,flavor});afterSkillCatalog();return {success:!skillFailure,source:skillSource,skills:skillNames}},
        listCodexModelsForSession: async () => ({success:true,models:[{id:'codex-model',isDefault:defaultReported}]}),
        readGeneratedImage: async () => ({success:true,content:btoa('media'),mimeType:'image/png',fileName:'image.png'}),
        inspectNativeRoomEnrollment: async (request:any) => { onInspect(); return {hapiSessionId:request.hapiSessionId,credentialId:request.credentialId,runnerGeneration:request.binding.runnerGeneration} },
        abortSession: async () => { aborts++; if (abortError) throw abortError },
        launchNativeRoomTask: async () => { launches++; throw Error('lost launch response') },
        stopNativeRoomSession: async (request:{operationId:string;hapiSessionId:string;inspectOnly?:true}) => { if(request.inspectOnly)inspections.push(request);else stops++;return {operationId:request.operationId,hapiSessionId:request.hapiSessionId,state:stopOutcome} },
        listNativeRoomSessions: async (request:{workspace:string;nativeSessionId?:string;provider?:string}) => {savedRequests.push(request);return {sessions:request.nativeSessionId?[{provider:request.provider,nativeSessionId:request.nativeSessionId,providerStoreFingerprint:'a'.repeat(64),workspace:request.workspace,title:'Saved',modifiedAt:0,usage:'not_detected'}]:[],nextOffset:null}},
        listMachineDirectory: async () => ({success:true,entries:[{name:'project',type:'directory'},{name:'private.txt',type:'file'}]})
    } as unknown as SyncEngine
    const app = new Hono<WebAppEnv>()
    app.use('*',async(c,next) => { c.set('namespace',c.req.header('ns') || 'test'); c.set('userId',Number(c.req.header('uid') || 1)); await next() })
    const pendingRows: ReturnType<Store['messages']['getUninvokedLocalMessages']> = []
    const token='isolated-room-preview-fixture'
    if(dataDir){
        writeFileSync(join(dataDir,'settings.json'),JSON.stringify({machineId:'machine'}))
        writeFileSync(join(dataDir,'runner.state.json'),JSON.stringify({startedWithMachineId:'machine',
            startedWithCliApiTokenHash:createHash('sha256').update(token).digest('hex'),startedWithApiUrl:'http://127.0.0.1:3017/'}))
    }
    app.route('/',createNativeRoomsRoutes({rooms,messages:{getUninvokedLocalMessages:()=>pendingRows}} as unknown as Store,()=>engine,
        undefined,dataDir ? () => dataDir : undefined, () => ({dataDir:dataDir??'/invalid-room-fixture-registry',listenPort:3017,cliApiToken:token})))
    const input = { commandId:crypto.randomUUID(),role:'worker',displayName:'Worker',provider:'codex',workspace:'/private/tmp',machineId:'machine' }
    return {db,rooms,room,app,input,engine,pendingRows,onSkills:(fn:()=>void)=>{afterSkillCatalog=fn},skillRequests,setSkillSource:(source:string|undefined)=>{skillSource=source},setSkillFailure:(failed:boolean)=>{skillFailure=failed},setSkillNames:(names:typeof skillNames)=>{skillNames=names},pageRequests,fileRequests,configRequests,savedRequests,launches:()=>launches,stops:()=>stops,
        renameRequests,directInputs,answers,queuedRequests,
        setQueuedState:(value:typeof queuedState)=>{queuedState=value},
        setNativeSession: (value: typeof nativeSession) => { nativeSession = value },
        setDefaultReported:(value:boolean)=>{defaultReported=value},
        setMachineRename:(value:boolean)=>{machineRename=value},
        inspections,setStopOutcome:(value:'stopped'|'unknown')=>{stopOutcome=value},
        aborts:()=>aborts, onInspect:(callback:()=>void)=>{onInspect=callback},
        setAbortError: (value: Error|null) => { abortError = value }}
}

describe('native Room owner API',()=> {
    it('opens explicitly linked source files after a native workspace miss', async () => {
        const dir = realpathSync(mkdtempSync(join(tmpdir(), 'native-file-alias-')))
        const workspace = join(dir, 'research')
        const source = join(dir, 'cong.py')
        const alias = 'flexa_dsl/cong.py'
        mkdirSync(workspace)
        writeFileSync(source, 'class Cong: pass\n')
        const f = fixture(workspace, dir)
        try {
            const reservation = f.rooms.native.reservePermanentAgent('test', f.room.id, 1, {
                ...f.input, role: 'worker', provider: 'codex', workspace, contextPolicy: { mode: 'off' }
            }).reservation
            f.rooms.native.markLaunchStarted(f.room.id, reservation.commandId)
            const receipt = {
                roomId: f.room.id, commandId: reservation.commandId, memberId: reservation.memberId,
                launchNonce: reservation.launchNonce, provider: 'codex' as const, nativeSessionKey: crypto.randomUUID(),
                providerStoreFingerprint: 'a'.repeat(64), hapiSessionId: 'preview-hapi', machineId: 'machine',
                runnerGeneration: 'runner-1'
            }
            f.db.prepare('INSERT INTO sessions(id,namespace,machine_id,metadata) VALUES (?,?,?,?)')
                .run(receipt.hapiSessionId, 'test', 'machine', JSON.stringify({
                    startedBy: 'runner', machineId: 'machine', codexSessionId: receipt.nativeSessionKey,
                    codexStoreFingerprint: receipt.providerStoreFingerprint, capabilities: { concurrentClients: true }
                }))
            f.rooms.native.bindTaskSession('test', receipt)
            const issue = f.rooms.prepareNativeTaskEnrollment('test', f.room.id, reservation.commandId)
            const member = f.rooms.activateNativeTaskEnrollment('test', f.room.id, reservation.commandId,
                issue.credentialId, issue.token, issue.hapiSessionId, 'runner-1')
            const session = { id: receipt.hapiSessionId, active: true, thinking: false, thinkingAt: 0, metadata: { path: workspace, codexSessionId: receipt.nativeSessionKey, codexStoreFingerprint: receipt.providerStoreFingerprint } }
            f.setNativeSession(session)
            const configuration = join(dir, 'native-file-aliases.json')
            const mapping = { roomId: f.room.id, memberId: member.id, workspace, path: alias, target: source }
            writeFileSync(configuration, JSON.stringify([mapping]))
            const read = (path: string, headers?: Record<string, string>) => f.app.request(
                `/rooms/${f.room.id}/native/agents/${member.id}/file?${new URLSearchParams({ path })}`, { headers })
            const exact=join(workspace,alias)
            mkdirSync(join(exact,'..'),{recursive:true})
            writeFileSync(exact,'hello')
            expect(await (await read(alias)).json()).toMatchObject({ success: true, content: btoa('hello'), resolvedPath:exact })
            rmSync(exact)
            expect(await (await read(alias)).json()).toMatchObject({ success: true, content: btoa('class Cong: pass\n') })
            expect(await (await read('other/cong.py')).json()).toMatchObject({ success: false })
            expect((await read('x/../' + alias)).status).toBe(403)
            expect((await read(alias, { uid: '2' })).status).toBe(403)
            expect((await read(alias, { ns: 'other' })).status).toBe(404)

            for (const change of [{ memberId: 'another-agent' }, { roomId: 'another-room' }, { workspace: dir }]) {
                writeFileSync(configuration, JSON.stringify([{ ...mapping, ...change }]))
                expect(await (await read(alias)).json()).toMatchObject({ success: false })
            }
            const redirect = join(dir, 'redirect.py')
            symlinkSync(source, redirect)
            writeFileSync(configuration, JSON.stringify([{ ...mapping, target: redirect }]))
            expect(await (await read(alias)).json()).toMatchObject({ success: false })
            writeFileSync(configuration, JSON.stringify([mapping, mapping]))
            expect(await (await read(alias)).json()).toMatchObject({ success: false })
            writeFileSync(configuration, JSON.stringify([mapping]))
            truncateSync(source, 64 * 1024 * 1024 + 1)
            expect(await (await read(alias)).json()).toMatchObject({ success: false, error: expect.stringContaining('64 MiB') })
            writeFileSync(source, 'class Cong: pass\n')

            symlinkSync(source, exact)
            expect((await read(alias)).status).toBe(403)
        } finally {
            f.db.close()
            rmSync(dir, { recursive: true, force: true })
        }
    })

    it('reads only the exact native member conversation through Room-scoped pagination',async()=>{
        const f=fixture()
        try {
            const reservation=f.rooms.native.reservePermanentAgent('test',f.room.id,1,{commandId:crypto.randomUUID(),role:'worker',displayName:'Reader',provider:'codex',workspace:'/tmp',machineId:'machine',contextPolicy:{mode:'off'}}).reservation
            f.rooms.native.markLaunchStarted(f.room.id,reservation.commandId)
            const receipt={roomId:f.room.id,commandId:reservation.commandId,memberId:reservation.memberId,launchNonce:reservation.launchNonce,provider:'codex' as const,nativeSessionKey:crypto.randomUUID(),providerStoreFingerprint:'a'.repeat(64),hapiSessionId:'read-hapi',machineId:'machine',runnerGeneration:'runner-1'}
            f.db.prepare('INSERT INTO sessions(id,namespace,machine_id,metadata) VALUES (?,?,?,?)').run(receipt.hapiSessionId,'test','machine',JSON.stringify({startedBy:'runner',machineId:'machine',codexSessionId:receipt.nativeSessionKey,codexStoreFingerprint:receipt.providerStoreFingerprint,capabilities:{concurrentClients:true}}))
            f.rooms.native.bindTaskSession('test',receipt)
            const issue=f.rooms.prepareNativeTaskEnrollment('test',f.room.id,reservation.commandId)
            const member=f.rooms.activateNativeTaskEnrollment('test',f.room.id,reservation.commandId,issue.credentialId,issue.token,issue.hapiSessionId,'runner-1')
            f.setNativeSession({id:receipt.hapiSessionId,active:true,thinking:false,thinkingAt:0,metadata:{path:'/tmp',flavor:'codex',capabilities:{concurrentClients:true}}})
            const path=`/rooms/${f.room.id}/native/agents/${member.id}`
            expect((await f.app.request(path+'/session')).status).toBe(200)
            for (const cursor of ['beforeAt=100&beforeSeq=2', 'afterAt=100&afterSeq=2']) {
                const legacy=await f.app.request(path+'/messages?'+cursor)
                expect(legacy.status).toBe(409)
                expect(await legacy.json()).toMatchObject({code:'message_order_changed'})
            }
            const page=await f.app.request(path+'/messages?order=created-v1&limit=25&beforeAt=100&beforeSeq=2')
            expect(page.status).toBe(200)
            expect(f.pageRequests).toEqual([{sessionId:receipt.hapiSessionId,options:{limit:25,before:{at:100,seq:2},after:null,until:null,epoch:null}}])
            expect((await f.app.request(path+'/messages?limit=201')).status).toBe(400)
            const file=await f.app.request(path+'/file?path=docs%2Fguide.md')
            expect(file.status).toBe(409)
            expect((await f.app.request(path+'/codex-models')).status).toBe(200)
            const skills = await f.app.request(path+'/skills')
            expect(skills.status).toBe(200)
            expect(await skills.json()).toMatchObject({success:true,source:'provider-api',skills:[{name:'project-docs'},{name:'frontend-design'}]})
            expect((await f.app.request(path+'/skills',{headers:{uid:'2'}})).status).toBe(403)
            expect((await f.app.request(path+'/skills',{headers:{ns:'other'}})).status).toBe(404)
            expect(skills.headers.get('Cache-Control')).toBe('no-store')
            const readonlyBody=await (await f.app.request(path+'/skills')).json() as Record<string,unknown>
            expect('preferences' in readonlyBody).toBe(false)
            expect((await f.app.request(path+'/skills',{method:'PUT',headers:{'content-type':'application/json'},body:JSON.stringify({names:['review']})})).status).toBe(404)
            f.setSkillSource(undefined)
            expect(await (await f.app.request(path+'/skills')).json()).toMatchObject({success:false,error:'Resume this same Agent to load its native skill catalog'})
            f.setSkillSource('filesystem')
            expect(await (await f.app.request(path+'/skills')).json()).toMatchObject({success:false})
            f.setSkillSource('provider-api');f.setSkillFailure(true)
            expect(await (await f.app.request(path+'/skills')).json()).toMatchObject({success:false,error:'Skill catalog unavailable'})
            f.setSkillFailure(false);f.setSkillNames(Array.from({length:1001},(_,i)=>({name:'s'+i,description:'test'})))
            expect(await (await f.app.request(path+'/skills')).json()).toMatchObject({success:false,error:'Skill catalog exceeds the supported limit'})
            f.setSkillNames([{name:'fresh',description:'updated'}])
            expect(await (await f.app.request(path+'/skills')).json()).toMatchObject({success:true,skills:[{name:'fresh'}]})
            const calls=f.skillRequests.length
            f.db.prepare("UPDATE room_members SET provider='claude' WHERE id=?").run(member.id)
            expect(await (await f.app.request(path+'/skills')).json()).toMatchObject({success:false,error:'This provider does not expose a native skill catalog'})
            expect(f.skillRequests.length).toBe(calls)
            f.db.prepare("UPDATE room_members SET provider='codex' WHERE id=?").run(member.id)

            const media=await f.app.request(path+'/generated-images/image-1')
            expect(media.status).toBe(200)
            expect(await media.text()).toBe('media')
            expect(media.headers.get('etag')).toBe('"image-1"')
            expect((await f.app.request(path+'/generated-images/image-1',{headers:{'if-none-match':'W/"image-1"'}})).status).toBe(304)
            expect((await f.app.request(path+'/generated-images/image-1',{headers:{uid:'2','if-none-match':'*'}})).status).toBe(403)
            expect((await f.app.request(path+'/generated-images/image-1',{headers:{ns:'other','if-none-match':'*'}})).status).toBe(404)
            expect(f.fileRequests).toEqual([])
            expect((await f.app.request(path+'/file?path=')).status).toBe(400)
            expect((await f.app.request(path+'/file?path=secret',{headers:{uid:'2'}})).status).toBe(403)
            expect((await f.app.request(path+'/session',{headers:{uid:'2'}})).status).toBe(403)
            expect((await f.app.request(path+'/messages',{headers:{ns:'other'}})).status).toBe(404)
            expect((await f.app.request(`/rooms/${f.room.id}/native/agents/${crypto.randomUUID()}/session`)).status).toBe(404)
            const other=f.rooms.createRoom('test',1,{commandId:crypto.randomUUID(),name:'Other',directory:'/tmp',arrangement:''}).snapshot.room
            expect((await f.app.request(`/rooms/${other.id}/native/agents/${member.id}/messages`)).status).toBe(404)
            const readName=()=>f.app.request(path+'/session-name')
            const name=await readName()
            expect(name.status).toBe(200)
            expect(name.headers.get('Cache-Control')).toBe('no-store')
            expect(await name.json()).toMatchObject({title:'Saved',source:'provider-session-metadata',nativeSessionId:receipt.nativeSessionKey})
            expect(f.savedRequests.at(-1)).toMatchObject({provider:'codex',nativeSessionId:receipt.nativeSessionKey,workspace:'/private/tmp'})
            expect((await f.app.request(path+'/session-name',{headers:{uid:'2'}})).status).toBe(403)
            expect((await f.app.request(path+'/session-name',{headers:{ns:'other'}})).status).toBe(404)
            const list=f.engine.listNativeRoomSessions
            f.engine.listNativeRoomSessions=async()=>({sessions:[{provider:'codex',nativeSessionId:receipt.nativeSessionKey,providerStoreFingerprint:'a'.repeat(64),workspace:'/private/tmp',title:'Changed externally',modifiedAt:0}],nextOffset:null})
            expect(await (await readName()).json()).toMatchObject({title:'Changed externally'})
            f.engine.listNativeRoomSessions=async()=>({sessions:[{provider:'codex',nativeSessionId:receipt.nativeSessionKey,providerStoreFingerprint:'b'.repeat(64),workspace:'/private/tmp',title:'Wrong store',modifiedAt:0}],nextOffset:null})
            expect((await readName()).status).toBe(409)
            f.engine.listNativeRoomSessions=async()=>{f.db.prepare('UPDATE room_members SET control_epoch=control_epoch+1 WHERE id=?').run(member.id);return list({namespace:'test',machineId:'machine',provider:'codex',workspace:'/private/tmp',nativeSessionId:receipt.nativeSessionKey,offset:0})}
            expect((await readName()).status).toBe(409)
            f.db.prepare('UPDATE room_members SET control_epoch=? WHERE id=?').run(member.controlEpoch,member.id)
            f.engine.listNativeRoomSessions=list
            const previousSession={id:receipt.hapiSessionId,active:true,thinking:false,thinkingAt:0,metadata:{path:'/tmp',flavor:'claude' as const}}
            f.setNativeSession(previousSession)
            f.engine.listClaudeModelsForSession=async()=>({success:true,source:'provider-api',freshness:'startup' as const,models:[{value:'native-model',displayName:'Native model',supportedEffortLevels:['high']}]})
            expect(await (await f.app.request(path+'/claude-models')).json()).toMatchObject({success:true,source:'provider-api',models:[{value:'native-model'}]})
            expect((await f.app.request(path+'/claude-models',{headers:{uid:'2'}})).status).toBe(403)
            expect((await f.app.request(path+'/claude-models',{headers:{ns:'other'}})).status).toBe(404)
            f.engine.listClaudeModelsForSession=async()=>({success:true,source:'provider-api',freshness:'live' as const,observedAt:1234,models:[{value:'native-live',displayName:'Native live'}]})
            expect(await (await f.app.request(path+'/claude-models')).json()).toMatchObject({freshness:'live',observedAt:1234})
            f.engine.listClaudeModelsForSession=async()=>{f.db.prepare('UPDATE room_members SET control_epoch=control_epoch+1 WHERE id=?').run(member.id);return {success:true,source:'provider-api',freshness:'live' as const,observedAt:1234,models:[{value:'stale',displayName:'Stale'}]}}
            expect((await f.app.request(path+'/claude-models')).status).toBe(409)
            f.db.prepare('UPDATE room_members SET control_epoch=? WHERE id=?').run(member.controlEpoch,member.id)

            f.engine.listClaudeModelsForSession=async()=>{throw Error('old wrapper')}
            expect(await (await f.app.request(path+'/claude-models')).json()).toMatchObject({success:false})
            f.setNativeSession({id:receipt.hapiSessionId,active:true,thinking:false,thinkingAt:0,metadata:{path:'/tmp',flavor:'codex',capabilities:{concurrentClients:true}}})
            const rename=(value:unknown,headers:Record<string,string>={})=>f.app.request(path+'/session-name',{method:'POST',headers:{'content-type':'application/json',...headers},body:JSON.stringify(value)})
            const title={expectedControlEpoch:member.controlEpoch,title:'Native - Reader'}
            expect((await rename(title)).status).toBe(409) // legacy wrapper: no fabricated success
            f.setMachineRename(true)
            expect((await rename(title,{uid:'2'})).status).toBe(403)
            expect((await rename(title,{ns:'other'})).status).toBe(404)
            expect((await rename(title)).status).toBe(200) // old live wrapper, official Runner metadata API
            expect(f.renameRequests.splice(0)).toEqual([{sessionId:receipt.hapiSessionId,nativeSessionId:receipt.nativeSessionKey,title:title.title}])
            f.setNativeSession({id:receipt.hapiSessionId,active:true,thinking:false,thinkingAt:0,metadata:{path:'/tmp',flavor:'codex',nativeSessionRenameVersion:1,capabilities:{concurrentClients:true}}})
            expect((await rename(title,{uid:'2'})).status).toBe(403)
            expect((await rename(title,{ns:'other'})).status).toBe(404)
            expect((await rename({...title,expectedControlEpoch:member.controlEpoch+1})).status).toBe(409)
            expect((await rename({...title,title:'bad\nname'})).status).toBe(422)
            expect(f.renameRequests).toEqual([])
            expect((await rename(title)).status).toBe(200)
            expect(f.renameRequests).toEqual([{sessionId:receipt.hapiSessionId,nativeSessionId:receipt.nativeSessionKey,title:title.title}])
            f.onInspect(()=>{f.db.prepare('UPDATE room_members SET control_epoch=control_epoch+1 WHERE id=?').run(member.id)})
            expect((await rename(title)).status).toBe(409)
            expect(f.renameRequests).toHaveLength(1)
            f.db.prepare('UPDATE room_members SET control_epoch=? WHERE id=?').run(member.controlEpoch,member.id);f.onInspect(()=>{})
            const configure=(value:unknown,headers:Record<string,string>={})=>f.app.request(path+'/config',{method:'POST',headers:{'content-type':'application/json',...headers},body:JSON.stringify(value)})
            const config={expectedControlEpoch:member.controlEpoch,permissionMode:'yolo'}
            expect((await configure(config,{uid:'2'})).status).toBe(403)
            expect((await configure(config,{ns:'other'})).status).toBe(404)
            expect((await configure({...config,expectedControlEpoch:member.controlEpoch+1})).status).toBe(409)
            expect((await configure({...config,permissionMode:'auto'})).status).toBe(409)
            expect((await configure({...config,unknown:true})).status).toBe(422)
            expect((await configure(config)).status).toBe(200)
            expect(f.configRequests).toEqual([{sessionId:receipt.hapiSessionId,config:{permissionMode:'yolo'}}])
            expect((await configure({...config,permissionMode:'yolo',model:null,modelReasoningEffort:'high'})).status).toBe(200)
            expect(f.configRequests[1]).toEqual({sessionId:receipt.hapiSessionId,config:{permissionMode:'yolo',model:'codex-model',modelReasoningEffort:'high'}})
            expect((await configure({...config,permissionMode:'safe-yolo'})).status).toBe(409)
            f.setDefaultReported(false)
            expect((await configure({...config,model:null})).status).toBe(409)
            expect(f.configRequests).toHaveLength(2)
            f.setDefaultReported(true)
            f.onSkills(()=>{f.db.prepare('UPDATE room_members SET control_epoch=control_epoch+1 WHERE id=?').run(member.id)})
            expect((await f.app.request(path+'/skills')).status).toBe(409)
            f.onSkills(()=>{})
            f.setNativeSession({id:receipt.hapiSessionId,active:false,thinking:false,thinkingAt:0})
            expect(await (await f.app.request(path+'/skills')).json()).toMatchObject({success:false,error:'Connect or resume this Agent to load its skills'})
            expect((await configure(config)).status).toBe(409)
            expect(f.configRequests).toHaveLength(2)
            const manager=f.rooms.getSnapshot('test',f.room.id).members.find(item=>item.kind==='manager')!
            f.db.prepare('UPDATE room_members SET session_id=NULL WHERE id=?').run(member.id)
            f.db.prepare("UPDATE room_members SET execution_backend='native-hapi',session_id=? WHERE id=?").run(receipt.hapiSessionId,manager.id)
            expect((await f.app.request(`/rooms/${f.room.id}/native/agents/${manager.id}/messages`)).status).toBe(404)
            expect((await f.app.request(path+'/generated-images/image-1',{headers:{'if-none-match':'*'}})).status).toBe(404)
            expect(f.pageRequests).toHaveLength(1)
        }finally{f.db.close()}
    })
    it('does not report a native abort as requested when the CLI rejects the exact turn', async () => {
        const f=fixture()
        try {
            const r=f.rooms.native.reservePermanentAgent('test',f.room.id,1,{commandId:crypto.randomUUID(),role:'worker',displayName:'Interrupt',provider:'codex',workspace:'/tmp',machineId:'machine',contextPolicy:{mode:'off'}}).reservation
            f.rooms.native.markLaunchStarted(f.room.id,r.commandId)
            const receipt={roomId:f.room.id,commandId:r.commandId,memberId:r.memberId,launchNonce:r.launchNonce,provider:'codex' as const,nativeSessionKey:crypto.randomUUID(),providerStoreFingerprint:'a'.repeat(64),hapiSessionId:'abort-hapi',machineId:'machine',runnerGeneration:'runner-1'}
            f.db.prepare('INSERT INTO sessions(id,namespace,machine_id,metadata) VALUES (?,?,?,?)').run(receipt.hapiSessionId,'test','machine',JSON.stringify({startedBy:'runner',machineId:'machine',codexSessionId:receipt.nativeSessionKey,codexStoreFingerprint:receipt.providerStoreFingerprint,capabilities:{concurrentClients:true}}))
            f.rooms.native.bindTaskSession('test',receipt)
            const issue=f.rooms.prepareNativeTaskEnrollment('test',f.room.id,r.commandId)
            const member=f.rooms.activateNativeTaskEnrollment('test',f.room.id,r.commandId,issue.credentialId,issue.token,issue.hapiSessionId,'runner-1')
            const held=f.rooms.setNativeOwnerControl('test',f.room.id,1,member.id,member.controlEpoch,true)
            f.setNativeSession({id:receipt.hapiSessionId,active:true,thinking:true,thinkingAt:123,activeTurnStartedAt:100})
            f.setAbortError(new Error('No active native Codex turn to interrupt'))
            const response=await f.app.request(`/rooms/${f.room.id}/native/agents/${member.id}/turn/abort`,{
                method:'POST',headers:{'content-type':'application/json'},
                body:JSON.stringify({expectedControlEpoch:held.controlEpoch,expectedThinkingAt:123})
            })
            expect(response.status).toBe(409)
            expect(await response.text()).not.toContain('"state":"requested"')
            const post=(epoch=held.controlEpoch,uid='1',ns='test')=>f.app.request(`/rooms/${f.room.id}/native/agents/${member.id}/turn/abort`,{
                method:'POST',headers:{'content-type':'application/json',uid,ns},
                body:JSON.stringify({expectedControlEpoch:epoch,expectedThinkingAt:123})
            })
            f.setAbortError(null)
            f.setNativeSession({id:receipt.hapiSessionId,active:true,thinking:true,thinkingAt:456,activeTurnStartedAt:100})
            expect((await post()).status).toBe(200)
            expect(f.aborts()).toBe(2)
            expect((await post(held.controlEpoch,'2')).status).toBe(403)
            expect((await post(held.controlEpoch,'1','other')).status).toBe(404)
            expect((await post(held.controlEpoch+1)).status).toBe(409)
            f.setNativeSession({id:receipt.hapiSessionId,active:true,thinking:true,thinkingAt:500,activeTurnStartedAt:457})
            expect((await post()).status).toBe(409)
            expect(f.aborts()).toBe(2)
            f.setNativeSession({id:receipt.hapiSessionId,active:true,thinking:true,thinkingAt:456,activeTurnStartedAt:100})
            f.onInspect(()=>f.setNativeSession({id:receipt.hapiSessionId,active:true,thinking:true,thinkingAt:500,activeTurnStartedAt:457}))
            expect((await post()).status).toBe(409)
            expect(f.aborts()).toBe(2)
            f.setNativeSession({id:receipt.hapiSessionId,active:true,thinking:true,thinkingAt:456,activeTurnStartedAt:100})
            f.onInspect(()=>{f.rooms.setNativeOwnerControl('test',f.room.id,1,member.id,held.controlEpoch,false)})
            expect((await post()).status).toBe(409)
            expect(f.aborts()).toBe(2)
        } finally { f.db.close() }
    })
    it('reopens a precisely bound idle Claude input stream only with matching queued input', async () => {
        const f=fixture()
        try {
            const r=f.rooms.native.reservePermanentAgent('test',f.room.id,1,{...f.input,commandId:crypto.randomUUID(),
                role:'worker',provider:'claude',workspace:'/tmp',contextPolicy:{mode:'off'}}).reservation
            f.rooms.native.markLaunchStarted(f.room.id,r.commandId)
            const nativeSessionKey=crypto.randomUUID(), hapiSessionId='claude-recover-hapi', providerStoreFingerprint='a'.repeat(64)
            const machineId='machine', runnerGeneration='runner-1'
            f.db.prepare('INSERT INTO sessions VALUES (?,?,?,?)').run(hapiSessionId,'test',machineId,JSON.stringify({
                startedBy:'runner',machineId,claudeSessionId:nativeSessionKey,claudeStoreFingerprint:providerStoreFingerprint,
                claudeNativeIdentitySource:'sdk-session-start',
            }))
            f.rooms.native.bindTaskSession('test',{roomId:f.room.id,commandId:r.commandId,memberId:r.memberId,
                launchNonce:r.launchNonce,provider:'claude',nativeSessionKey,providerStoreFingerprint,hapiSessionId,machineId,runnerGeneration})
            const issue=f.rooms.prepareNativeTaskEnrollment('test',f.room.id,r.commandId)
            const member=f.rooms.activateNativeTaskEnrollment('test',f.room.id,r.commandId,issue.credentialId,issue.token,hapiSessionId,runnerGeneration)
            const localId=crypto.randomUUID(), session={id:hapiSessionId,active:true,thinking:false,thinkingAt:100,
                activeTurnStartedAt:null,metadata:{path:'/tmp',nativeRoomStreamingInputVersion:1 as const}}
            f.pendingRows.push({ id:crypto.randomUUID(),sessionId:hapiSessionId,seq:1,createdAt:1,localId,
                invokedAt:null,scheduledAt:null,content:{meta:{nativeRoomCredentialId:issue.credentialId}} })
            f.setNativeSession(session)
            const submit=(ids:string[]= [localId])=>f.app.request(`/rooms/${f.room.id}/native/agents/${member.id}/turn/abort`,{
                method:'POST',headers:{'content-type':'application/json'},
                body:JSON.stringify({expectedControlEpoch:member.controlEpoch,expectedThinkingAt:100,recoverQueuedLocalIds:ids})
            })
            expect((await submit([crypto.randomUUID()])).status).toBe(409)
            f.onInspect(()=>f.setNativeSession({...session,thinking:true}))
            expect((await submit()).status).toBe(409)
            expect(f.aborts()).toBe(0)
            f.onInspect(()=>{})
            f.setNativeSession(session)
            expect((await submit()).status).toBe(200)
            expect(f.aborts()).toBe(1)
            expect(f.directInputs).toEqual([])
        } finally { f.db.close() }
    })
    it('archives an exact Agent once, exposes archived state, and restores without provider launch',async()=>{
        const f=fixture()
        try {
            const r=f.rooms.native.reservePermanentAgent('test',f.room.id,1,{commandId:crypto.randomUUID(),role:'worker',displayName:'Archivist',provider:'codex',workspace:'/tmp',machineId:'machine',contextPolicy:{mode:'off'}}).reservation
            f.rooms.native.markLaunchStarted(f.room.id,r.commandId)
            const receipt={roomId:f.room.id,commandId:r.commandId,memberId:r.memberId,launchNonce:r.launchNonce,provider:'codex' as const,nativeSessionKey:crypto.randomUUID(),providerStoreFingerprint:'a'.repeat(64),hapiSessionId:'archive-hapi',machineId:'machine',runnerGeneration:'runner-1'}
            f.db.prepare('INSERT INTO sessions(id,namespace,machine_id,metadata) VALUES (?,?,?,?)').run(receipt.hapiSessionId,'test','machine',JSON.stringify({startedBy:'runner',machineId:'machine',codexSessionId:receipt.nativeSessionKey,codexStoreFingerprint:receipt.providerStoreFingerprint,capabilities:{concurrentClients:true}}))
            f.rooms.native.bindTaskSession('test',receipt)
            const issue=f.rooms.prepareNativeTaskEnrollment('test',f.room.id,r.commandId)
            const member=f.rooms.activateNativeTaskEnrollment('test',f.room.id,r.commandId,issue.credentialId,issue.token,issue.hapiSessionId,'runner-1')
            const root=`/rooms/${f.room.id}/native/agents/${member.id}`
            const commandId=crypto.randomUUID(),body={commandId,expectedControlEpoch:member.controlEpoch,action:'archive'}
            const post=(url:string,value:unknown,uid='1')=>f.app.request(url,{method:'POST',headers:{uid,'content-type':'application/json'},body:JSON.stringify(value)})
            expect((await post(root+'/stop',body,'2')).status).toBe(403)
            expect((await post(root+'/stop',body)).status).toBe(200)
            expect((await post(root+'/stop',body)).status).toBe(200)
            expect(f.stops()).toBe(1)
            const state=await (await f.app.request(`/rooms/${f.room.id}/native/state`)).json() as {members:Array<{id:string;profile:{archivedAt:number|null}}>} 
            expect(state.members.find(m=>m.id===member.id)?.profile.archivedAt).toBeNumber()
            const epoch=member.controlEpoch+1
            process.env.AGENT_ROOM_NATIVE_FALLBACK='1'
            try {
                expect((await f.app.request(`/rooms/${f.room.id}/native/state`)).status).toBe(200)
                expect((await post(root+'/restore',{commandId:crypto.randomUUID(),expectedControlEpoch:epoch,expectedArchivedAt:f.rooms.native.getAgentProfile('test',f.room.id,member.id)!.archivedAt})).status).toBe(503)
                expect(f.rooms.native.getAgentProfile('test',f.room.id,member.id)?.archivedAt).toBeNumber()
            }finally{delete process.env.AGENT_ROOM_NATIVE_FALLBACK}
            expect((await post(root+'/resume',{commandId:crypto.randomUUID(),expectedControlEpoch:epoch})).status).toBe(409)
            expect((await post(root+'/restore',{commandId:crypto.randomUUID(),expectedControlEpoch:epoch,expectedArchivedAt:f.rooms.native.getAgentProfile('test',f.room.id,member.id)!.archivedAt})).status).toBe(200)
            expect(f.stops()).toBe(1)
            expect(f.launches()).toBe(0)
        }finally{f.db.close()}
    })
    it('inspects an uncertain original stop without replay, then settles the same member once',async()=>{
        const f=fixture()
        try {
            const r=f.rooms.native.reservePermanentAgent('test',f.room.id,1,{commandId:crypto.randomUUID(),role:'worker',displayName:'Check',provider:'codex',workspace:'/tmp',machineId:'machine',contextPolicy:{mode:'off'}}).reservation
            f.rooms.native.markLaunchStarted(f.room.id,r.commandId)
            const receipt={roomId:f.room.id,commandId:r.commandId,memberId:r.memberId,launchNonce:r.launchNonce,provider:'codex' as const,nativeSessionKey:crypto.randomUUID(),providerStoreFingerprint:'a'.repeat(64),hapiSessionId:'check-hapi',machineId:'machine',runnerGeneration:'runner-1'}
            f.db.prepare('INSERT INTO sessions(id,namespace,machine_id,metadata) VALUES (?,?,?,?)').run(receipt.hapiSessionId,'test','machine',JSON.stringify({startedBy:'runner',machineId:'machine',codexSessionId:receipt.nativeSessionKey,codexStoreFingerprint:receipt.providerStoreFingerprint,capabilities:{concurrentClients:true}}))
            f.rooms.native.bindTaskSession('test',receipt)
            const issue=f.rooms.prepareNativeTaskEnrollment('test',f.room.id,r.commandId)
            const member=f.rooms.activateNativeTaskEnrollment('test',f.room.id,r.commandId,issue.credentialId,issue.token,issue.hapiSessionId,'runner-1')
            const root=`/rooms/${f.room.id}/native/agents/${member.id}`,input={commandId:crypto.randomUUID(),expectedControlEpoch:member.controlEpoch}
            const post=(path:string,body:unknown,headers={})=>f.app.request(path,{method:'POST',headers:{'content-type':'application/json',...headers},body:JSON.stringify(body)})
            f.setStopOutcome('unknown')
            expect((await post(root+'/stop',{...input,action:'stop'})).status).toBe(202)
            expect(f.stops()).toBe(1)
            expect((await post(root+'/stop/inspect',input,{uid:'2'})).status).toBe(403)
            expect((await post(root+'/stop/inspect',input,{ns:'other'})).status).toBe(404)
            expect((await post(root+'/stop/inspect',{...input,expectedControlEpoch:1})).status).toBe(409)
            expect((await post(root+'/stop/inspect',{...input,commandId:crypto.randomUUID()})).status).toBe(404)
            expect(f.inspections).toHaveLength(0)
            const retry = await post(root+'/stop', { ...input, commandId:crypto.randomUUID(), action:'archive' })
            expect(retry.status).toBe(202)
            expect(await retry.json()).toMatchObject({operationId:input.commandId, action:'stop', state:'unknown'})
            expect(f.stops()).toBe(1)
            expect(f.inspections.pop()).toMatchObject({operationId:input.commandId, inspectOnly:true})
            expect((await post(root+'/stop',{...input,action:'archive'})).status).toBe(409)
            expect(await (await post(root+'/stop/inspect',input)).json()).toMatchObject({state:'unknown'})
            expect(f.inspections).toHaveLength(1)
            expect(f.inspections[0]).toMatchObject({operationId:input.commandId,hapiSessionId:receipt.hapiSessionId,inspectOnly:true})
            expect((await post(root+'/resume',{commandId:crypto.randomUUID(),expectedControlEpoch:0})).status).toBe(409)
            f.setStopOutcome('stopped')
            expect(await (await post(root+'/stop/inspect',input)).json()).toMatchObject({state:'stopped'})
            expect(await (await post(root+'/stop/inspect',input)).json()).toMatchObject({state:'stopped'})
            expect(f.inspections).toHaveLength(2)
            expect(f.stops()).toBe(1)
            expect(f.rooms.getSnapshot('test',f.room.id).members.find(m=>m.id===member.id)).toMatchObject({state:'offline',controlEpoch:1})
            const resumeId = crypto.randomUUID()
            expect((await post(root+'/resume', { commandId: resumeId, expectedControlEpoch: 1 })).status).toBe(503)
            const duplicate = await post(root+'/resume', { commandId: crypto.randomUUID(), expectedControlEpoch: 1 })
            expect(duplicate.status).toBe(409)
            expect(await duplicate.json()).toMatchObject({ error: 'An earlier resume is unfinished. Inspect that attempt before trying again.',
                current: { commandId: resumeId, state: 'unknown_attempt', inspectionRequired: true } })
            expect(f.launches()).toBe(1)
            f.db.prepare('UPDATE room_members SET control_epoch=2 WHERE id=?').run(member.id)
            expect((await post(root+'/stop/inspect',input)).status).toBe(409)
            expect(f.inspections).toHaveLength(2)
            expect(f.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
        } finally {f.db.close()}
    })
    it('blocks cross-room namespace, non-owner and cross-origin before listing or spawning',async()=> {
        const f=fixture()
        try {
            const root=`/rooms/${f.room.id}/native`
            expect((await f.app.request(root+'/state',{headers:{uid:'2'}})).status).toBe(403)
            expect((await f.app.request(root+'/state',{headers:{ns:'other'}})).status).toBe(404)
            expect((await f.app.request(root+'/agents',{method:'POST',headers:{origin:'https://evil.example','content-type':'application/json'},body:JSON.stringify(f.input)})).status).toBe(403)
            expect((await f.app.request(root+'/saved-sessions',{method:'POST',headers:{uid:'2','content-type':'application/json'},body:'{}'})).status).toBe(403)
            expect(f.launches()).toBe(0)
        } finally {f.db.close()}
    })
    it('publishes a failed launch as inspectable unknown and never retries the paid launch',async()=> {
        const f=fixture()
        try {
            const request=()=>f.app.request(`/rooms/${f.room.id}/native/agents`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(f.input)})
            expect((await request()).status).toBe(503)
            const retry=await request()
            expect(retry.status).toBe(200)
            expect(await retry.json()).toMatchObject({reservation:{state:'unknown_attempt'},inspectionRequired:true})
            expect(f.launches()).toBe(1)
            const state=await (await f.app.request(`/rooms/${f.room.id}/native/state`)).json() as {launches:Array<{state:string}>}
            expect(state.launches[0]?.state).toBe('unknown_attempt')
        } finally {f.db.close()}
    })
    it('forbids a second Manager and lets the owner browse outside Manager root',async()=>{
        const f=fixture()
        try {
            const root=`/rooms/${f.room.id}/native`
            const manager=await f.app.request(root+'/agents',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({...f.input,role:'manager'})})
            expect(manager.status).toBe(409)
            expect(f.launches()).toBe(0)
            expect((await f.app.request(root+'/directories?machineId=machine&path=%2Ftmp',{headers:{uid:'2'}})).status).toBe(403)
            expect((await f.app.request(root+'/directories?machineId=machine&path=%2FUsers')).status).toBe(200)
            const response=await f.app.request(root+'/directories?machineId=machine&path=%2Ftmp')
            expect(response.status).toBe(200)
            expect(await response.json()).toMatchObject({directories:['project']})
        }finally{f.db.close()}
    })
    it('browses independent sibling and canonical symlink directories with owner and namespace checks',async()=>{
        const privateRoot=mkdtempSync(join(tmpdir(),'room-tree-boundary-'))
        const root=join(privateRoot,'room'),grandchild=join(root,'child','grandchild'),outside=join(privateRoot,'outside')
        mkdirSync(grandchild,{recursive:true});mkdirSync(outside);symlinkSync(outside,join(root,'escape'))
        const f=fixture(root),prefix=`/rooms/${f.room.id}/native/directories?machineId=machine&path=`
        try {
            expect((await f.app.request(prefix+encodeURIComponent(grandchild))).status).toBe(200)
            expect((await f.app.request(prefix+encodeURIComponent(outside))).status).toBe(200)
            expect((await f.app.request(prefix+encodeURIComponent(join(privateRoot,'missing')))).status).toBe(409)
            expect((await f.app.request(prefix+encodeURIComponent(join(root,'escape')))).status).toBe(200)
            expect((await f.app.request(prefix+encodeURIComponent(grandchild),{headers:{uid:'2'}})).status).toBe(403)
            expect((await f.app.request(prefix+encodeURIComponent(grandchild),{headers:{ns:'other'}})).status).toBe(404)
            const saved=(workspace:string,headers={})=>f.app.request(`/rooms/${f.room.id}/native/saved-sessions`,{
                method:'POST',headers:{'content-type':'application/json',...headers},
                body:JSON.stringify({machineId:'machine',provider:'codex',workspace,offset:0})})
            expect((await saved(grandchild)).status).toBe(200)
            expect(f.savedRequests).toHaveLength(1)
            expect(f.savedRequests[0]!.workspace).toBe(realpathSync(grandchild))
            expect((await saved(outside)).status).toBe(200)
            expect((await saved(join(root,'escape'))).status).toBe(200)
            expect((await saved(grandchild,{uid:'2'})).status).toBe(403)
            expect((await saved(grandchild,{ns:'other'})).status).toBe(404)
            expect(f.savedRequests).toHaveLength(3)
            expect(f.savedRequests[2]!.workspace).toBe(realpathSync(outside))
            expect((await f.app.request(prefix.replace('machineId=machine','machineId=other')+encodeURIComponent(outside))).status).toBe(409)
            expect(f.launches()).toBe(0)
        } finally {f.db.close();rmSync(privateRoot,{recursive:true,force:true})}
    })
    it('lets the owner reserve a one-time Agent without Manager delegation and never repeats an uncertain launch',async()=>{
        const f=fixture()
        try {
            const root=`/rooms/${f.room.id}/native/task-agents`
            const input={commandId:crypto.randomUUID(),displayName:'One task',provider:'codex',workspace:'/tmp',machineId:'machine',objective:'Inspect a private fixture'}
            const send=(value:unknown)=>f.app.request(root,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(value)})
            expect((await send(input)).status).toBe(503)
            expect((await send(input)).status).toBe(200)
            expect((await send({...input,objective:'Different objective'})).status).toBe(409)
            expect((await send({...input,commandId:crypto.randomUUID(),workspace:'/does-not-exist-private'})).status).toBe(409)
            expect(f.launches()).toBe(1)
            const state=await (await f.app.request(`/rooms/${f.room.id}/native/state`)).json() as {launches:Array<{lifecycle:string;objective:string}>}
            expect(state.launches[0]).toMatchObject({lifecycle:'task',objective:input.objective})
        }finally{f.db.close()}
    })
})

it('keeps schema11 data readable in fallback and rejects mutation before a paid RPC',async()=>{
 const f=fixture();const before=f.rooms.getSnapshot('test',f.room.id)
 process.env.AGENT_ROOM_NATIVE_FALLBACK='1'
 try{
  expect((await f.app.request(`/rooms/${f.room.id}/native/state`)).status).toBe(200)
  expect((await f.app.request(`/rooms/${f.room.id}/native/agents`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(f.input)})).status).toBe(503)
  expect(f.launches()).toBe(0);expect(f.rooms.getSnapshot('test',f.room.id)).toEqual(before)
 }finally{delete process.env.AGENT_ROOM_NATIVE_FALLBACK;f.db.close()}
})

it('stops a running Task before archive, preserves readable history, and rejects stale restore/foreign access',async()=>{
    const f=fixture()
    try {
        const r=f.rooms.native.reserveOwnerTaskAgent('test',f.room.id,1,{commandId:crypto.randomUUID(),displayName:'Task',provider:'codex',workspace:'/tmp',machineId:'machine',objective:'Bounded task'}).reservation
        f.rooms.native.markLaunchStarted(f.room.id,r.commandId)
        const receipt={roomId:f.room.id,commandId:r.commandId,memberId:r.memberId,launchNonce:r.launchNonce,provider:'codex' as const,nativeSessionKey:crypto.randomUUID(),providerStoreFingerprint:'a'.repeat(64),hapiSessionId:'task-archive-hapi',machineId:'machine',runnerGeneration:'runner-1'}
        f.db.prepare('INSERT INTO sessions VALUES (?,?,?,?)').run(receipt.hapiSessionId,'test','machine',JSON.stringify({startedBy:'runner',machineId:'machine',codexSessionId:receipt.nativeSessionKey,codexStoreFingerprint:receipt.providerStoreFingerprint,capabilities:{concurrentClients:true}}))
        f.rooms.native.bindTaskSession('test',receipt)
        const issue=f.rooms.prepareNativeTaskEnrollment('test',f.room.id,r.commandId)
        const m=f.rooms.activateNativeTaskEnrollment('test',f.room.id,r.commandId,issue.credentialId,issue.token,issue.hapiSessionId,'runner-1')
        f.setNativeSession({id:m.sessionId!,active:true,thinking:false,thinkingAt:0})
        const root=`/rooms/${f.room.id}/native/agents/${m.id}`
        const post=(suffix:string,data:unknown,headers={})=>f.app.request(root+suffix,{method:'POST',headers:{'content-type':'application/json',...headers},body:JSON.stringify(data)})
        const data={commandId:crypto.randomUUID(),expectedControlEpoch:0}
        expect((await post('/archive',data,{uid:'2'})).status).toBe(403)
        expect((await post('/archive',data,{ns:'other'})).status).toBe(404)
        expect((await post('/archive',data)).status).toBe(200)
        expect(f.stops()).toBe(1)
        expect((await f.app.request(root+'/session')).status).toBe(200)
        expect((await f.app.request(root+'/messages?limit=1')).status).toBe(200)
        data.expectedControlEpoch=1
        const at=f.rooms.native.getAgentProfile('test',f.room.id,m.id)!.archivedAt!
        expect((await post('/restore',{...data,commandId:crypto.randomUUID(),expectedArchivedAt:at+1})).status).toBe(409)
        expect((await post('/restore',{...data,commandId:crypto.randomUUID(),expectedArchivedAt:at})).status).toBe(200)
        expect((await post('/archive',{...data,commandId:crypto.randomUUID()})).status).toBe(200)
        expect((await post('/restore',{...data,commandId:crypto.randomUUID(),expectedArchivedAt:at})).status).toBe(409)
        expect(f.stops()).toBe(1);expect(f.launches()).toBe(0)
        expect(f.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    } finally {f.db.close()}
})

it.each(['agents','task-agents'])('requires owner confirmation and rejects duplicate adoption before another paid launch (%s)',async(kind)=>{
    const f=fixture()
    try {
        const resume={nativeSessionId:crypto.randomUUID(),providerStoreFingerprint:'a'.repeat(64)}
        const input={commandId:crypto.randomUUID(),displayName:'Existing',provider:'codex',workspace:'/tmp',machineId:'machine',resume,...(kind==='agents'?{role:'worker'}:{objective:'Inspect fixture'})}
        const send=(payload:unknown,headers={})=>f.app.request(`/rooms/${f.room.id}/native/${kind}`,{method:'POST',headers:{'content-type':'application/json',...headers},body:JSON.stringify(payload)})
        expect((await send(input)).status).toBe(409)
        expect((await send({...input,confirmPreviousProcessEnded:true},{uid:'2'})).status).toBe(403)
        expect((await send({...input,confirmPreviousProcessEnded:true},{ns:'other'})).status).toBe(404)
        expect(f.launches()).toBe(0)
        expect((await send({...input,confirmPreviousProcessEnded:true})).status).toBe(503)
        expect((await send({...input,confirmPreviousProcessEnded:true})).status).toBe(200)
        expect((await send({...input,commandId:crypto.randomUUID(),confirmPreviousProcessEnded:true})).status).toBe(409)
        expect(f.launches()).toBe(1)
        expect(f.rooms.native.getReservation('test',f.room.id,input.commandId)).toMatchObject({resume,lifecycle:kind==='agents'?'permanent':'task'})
        expect(f.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    }finally{f.db.close()}
})


it.each(['claude','codex'])('blocks an active HAPI conversation before paid adoption (%s)',async(provider)=>{
    const f=fixture()
    try {
        const nativeSessionId=crypto.randomUUID(),fingerprint='a'.repeat(64)
        f.setNativeSession({id:'already-running',active:true,thinking:false,thinkingAt:0,metadata:{path:'/tmp',machineId:'machine',[provider+'SessionId']:nativeSessionId,[provider+'StoreFingerprint']:fingerprint} as any})
        const response=await f.app.request(`/rooms/${f.room.id}/native/agents`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({...f.input,provider,confirmPreviousProcessEnded:true,resume:{nativeSessionId,providerStoreFingerprint:fingerprint}})})
        expect(response.status).toBe(409);expect(f.launches()).toBe(0)
        expect(f.db.prepare('SELECT count(*) AS n FROM room_native_task_reservations').get()).toEqual({n:0})
    }finally{f.db.close()}
})
it('serializes concurrent standing/task adoption commands before any second process launch',async()=>{
    const f=fixture()
    try {
        const resume={nativeSessionId:crypto.randomUUID(),providerStoreFingerprint:'a'.repeat(64)}
        const request=(path:string)=>f.app.request(`/rooms/${f.room.id}/native/${path}`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({commandId:crypto.randomUUID(),displayName:'Adopted',provider:'codex',workspace:'/tmp',machineId:'machine',confirmPreviousProcessEnded:true,resume,...(path==='agents'?{role:'worker'}:{objective:'Inspect'})})})
        const responses=await Promise.all([request('agents'),request('task-agents')])
        expect(responses.map(response=>response.status).sort()).toEqual([409,503])
        expect(f.launches()).toBe(1)
        expect(f.db.prepare('SELECT count(*) AS n FROM room_native_task_reservations').get()).toEqual({n:1})
    }finally{f.db.close()}
})

it('owner Connect recovers the original unenrolled process, with no launch and no invalid-request 422',async()=>{
    const f=fixture()
    try{
        const reservation=f.rooms.native.reservePermanentAgent('test',f.room.id,1,{commandId:crypto.randomUUID(),role:'worker',displayName:'Pending',provider:'codex',workspace:'/tmp',machineId:'machine',contextPolicy:{mode:'off'}}).reservation
        f.rooms.native.markLaunchStarted(f.room.id,reservation.commandId)
        const receipt={roomId:f.room.id,commandId:reservation.commandId,memberId:reservation.memberId,launchNonce:reservation.launchNonce,provider:'codex' as const,nativeSessionKey:crypto.randomUUID(),providerStoreFingerprint:'a'.repeat(64),hapiSessionId:'pending-hapi',machineId:'machine',runnerGeneration:'runner-1'}
        f.db.prepare('INSERT INTO sessions(id,namespace,machine_id,metadata) VALUES (?,?,?,?)').run(receipt.hapiSessionId,'test','machine',JSON.stringify({startedBy:'runner',machineId:'machine',codexSessionId:receipt.nativeSessionKey,codexStoreFingerprint:receipt.providerStoreFingerprint,capabilities:{concurrentClients:true}}))
        f.rooms.native.bindTaskSession('test',receipt)
        f.rooms.prepareNativeTaskEnrollment('test',f.room.id,reservation.commandId)
        let inspections=0,enrollments=0
        f.engine.inspectNativeRoomEnrollment=async()=>{inspections++;throw new NativeRoomCredentialMissingError()}
        f.engine.enrollNativeRoomTask=async request=>{enrollments++;return {credentialId:request.credentialId,hapiSessionId:request.hapiSessionId,runnerGeneration:request.binding.runnerGeneration}}
        const path=`/rooms/${f.room.id}/native/launches/${reservation.commandId}/enroll`
        for(const headers of [{uid:'2'},{ns:'other'},{origin:'https://other.invalid'}] as Array<Record<string,string>>)expect((await f.app.request(path,{method:'POST',headers,body:'{}'})).status).toBe(headers.ns?404:403)
        expect(inspections).toBe(0);expect(enrollments).toBe(0)
        const connected=await f.app.request(path,{method:'POST',body:'{}'})
        expect(connected.status).toBe(200)
        expect(await connected.json()).toMatchObject({member:{id:reservation.memberId,sessionId:receipt.hapiSessionId,state:'ready'}})
        expect(inspections).toBe(1);expect(enrollments).toBe(1);expect(f.launches()).toBe(0);expect(f.configRequests).toEqual([])
    }finally{f.db.close()}
})


describe('Owner chat with optional Room delivery',()=>{
    function bound(){
        const f=fixture(),r=f.rooms.native.reservePermanentAgent('test',f.room.id,1,{commandId:crypto.randomUUID(),role:'worker',displayName:'Chat',provider:'codex',workspace:'/tmp',machineId:'machine',contextPolicy:{mode:'off'}}).reservation
        f.rooms.native.markLaunchStarted(f.room.id,r.commandId)
        const receipt={roomId:f.room.id,commandId:r.commandId,memberId:r.memberId,launchNonce:r.launchNonce,provider:'codex' as const,nativeSessionKey:crypto.randomUUID(),providerStoreFingerprint:'a'.repeat(64),hapiSessionId:'chat-hapi',machineId:'machine',runnerGeneration:'runner-1'}
        f.db.prepare('INSERT INTO sessions(id,namespace,machine_id,metadata) VALUES (?,?,?,?)').run(receipt.hapiSessionId,'test','machine',JSON.stringify({startedBy:'runner',machineId:'machine',codexSessionId:receipt.nativeSessionKey,codexStoreFingerprint:receipt.providerStoreFingerprint,capabilities:{concurrentClients:true}}))
        f.rooms.native.bindTaskSession('test',receipt)
        const issue=f.rooms.prepareNativeTaskEnrollment('test',f.room.id,r.commandId)
        const member=f.rooms.activateNativeTaskEnrollment('test',f.room.id,r.commandId,issue.credentialId,issue.token,issue.hapiSessionId,'runner-1')
        f.setNativeSession({id:receipt.hapiSessionId,active:true,thinking:true,thinkingAt:123,activeTurnStartedAt:100,agentState:{requests:{request:{}}}})
        const post=(path:string,body:Record<string,unknown>,uid='1',ns='test')=>f.app.request(`/rooms/${f.room.id}/native/agents/${member.id}/`+path,{method:'POST',headers:{'content-type':'application/json',uid,ns},body:JSON.stringify({expectedControlEpoch:member.controlEpoch,...body})})
        return {...f,member,post}
    }
    it('sends attachment-only input privately and retains the exact bytes after draft removal', async () => {
        const f=bound()
        const root=realpathSync(mkdtempSync(join(tmpdir(),'native-chat-attachments-')))
        const old=process.env.AGENT_ROOM_MEDIA_ROOT
        process.env.AGENT_ROOM_MEDIA_ROOT=root
        try {
            const content=btoa('PGN fixture')
            const upload={filename:'My game.pgn',mimeType:'text/plain',content}
            expect((await f.post('attachments',upload,'2')).status).toBe(403)
            const uploaded=await f.post('attachments',upload)
            expect(uploaded.status).toBe(200)
            const {path:id}=await uploaded.json() as {path:string}
            const read=()=>f.app.request(`/rooms/${f.room.id}/native/agents/${f.member.id}/file?path=attachment:${id}`)
            expect((await read()).status).toBe(404)
            await f.post('control',{held:true})
            const input={commandId:crypto.randomUUID(),text:'',attachmentIds:[id]}
            expect((await f.post('input',input)).status).toBe(200)
            expect((await f.post('input',input)).status).toBe(200)
            expect(f.directInputs).toHaveLength(1)
            const payload=f.directInputs[0]!.payload as {attachments:Array<{path:string;nativeRoomAttachment:boolean}>}
            expect(payload.attachments[0]!.nativeRoomAttachment).toBe(true)
            expect(await Bun.file(payload.attachments[0]!.path).text()).toBe('PGN fixture')
            expect((await f.post('attachments/'+id+'/remove',{})).status).toBe(200)
            expect(await (await read()).json()).toEqual({success:true,content,fileName:'My game.pgn'})
        } finally {
            if (old === undefined) delete process.env.AGENT_ROOM_MEDIA_ROOT
            else process.env.AGENT_ROOM_MEDIA_ROOT=old
            f.db.close()
            rmSync(root,{recursive:true,force:true})
        }
    })
    it.each(['active','idle','idle-marked-queued','lost-hub-ack','question','slash','compact-pending','epoch-after-write','held-after-write','closed-after-write','lost-steer','wrong-ack'] as const)('steers only a newly accepted eligible private Codex input: %s',async mode=>{
        const f=bound(),steered:string[]=[]
        try{
            const runtime={id:'chat-hapi',active:true,thinking:!['idle','idle-marked-queued'].includes(mode),thinkingAt:123,agentState:{requests:mode==='question'?{q:{}}:{}}};f.setNativeSession(runtime)
            f.engine.hasUninvokedMessages=()=>mode==='compact-pending'
            f.engine.steerQueuedMessage=async(_session,id)=>{steered.push(id);if(mode==='lost-steer')throw Error('lost ACK');return {status:'steered'} as any}
            if(mode==='wrong-ack')f.engine.inspectNativeRoomEnrollment=async()=>({hapiSessionId:'wrong',credentialId:'wrong',runnerGeneration:'wrong'})
            const original=f.engine.sendMessage.bind(f.engine)
            f.engine.sendMessage=async(...args)=>{
                await original(...args)
                if(mode==='idle-marked-queued')runtime.thinking=true
                if(mode==='lost-hub-ack')throw Error('Hub ACK lost')
                if(mode==='epoch-after-write')f.db.prepare('UPDATE room_members SET control_epoch=control_epoch+1 WHERE id=?').run(f.member.id)
                if(mode==='held-after-write')f.rooms.setNativeOwnerControl('test',f.room.id,1,f.member.id,f.member.controlEpoch,true)
                if(mode==='closed-after-write')f.db.prepare("UPDATE room_rooms SET lifecycle_state='archived' WHERE id=?").run(f.room.id)
            }
            const input={commandId:crypto.randomUUID(),text:mode==='slash'?'/compact':'Private instruction'}
            const response=await f.post('input',input)
            expect(response.status).toBe(mode==='wrong-ack'?409:mode==='lost-hub-ack'?503:200)
            expect(f.directInputs).toHaveLength(mode==='wrong-ack'?0:1)
            expect(steered).toEqual(['active','lost-steer'].includes(mode)?[input.commandId]:[])
            if(['active','lost-steer','lost-hub-ack'].includes(mode)){
                if(mode!=='lost-hub-ack')expect(await response.json()).toMatchObject({state:'accepted'})
                expect((await f.post('input',input)).status).toBe(200)
                expect(f.directInputs).toHaveLength(1);expect(steered).toEqual(mode==='lost-hub-ack'?[]:[input.commandId])
            }
        }finally{f.db.close()}
    })
    it('uses the same active private input path while Room input is held',async()=>{
        const f=bound(),steered:string[]=[]
        try{
            f.setNativeSession({id:'chat-hapi',active:true,thinking:true,thinkingAt:123,agentState:{requests:{}}})
            f.engine.hasUninvokedMessages=()=>false
            f.engine.steerQueuedMessage=async(_session,id)=>{steered.push(id);return {status:'steered'} as any}
            await f.post('control',{held:true})
            const input={commandId:crypto.randomUUID(),text:'Owner private instruction'}
            expect((await f.post('input',input)).status).toBe(200);expect(steered).toEqual([input.commandId])
        }finally{f.db.close()}
    })
    it('leaves a reconnected Agent running when batch recovery requests a Stop', async () => {
        const f=bound()
        try {
            const response=await f.post('stop',{commandId:crypto.randomUUID(),action:'stop',requireDisconnected:true})
            expect(response.status).toBe(409)
            expect(await response.json()).toMatchObject({error:expect.stringContaining('reconnected')})
            expect(f.stops()).toBe(0)
            expect(f.rooms.native.listMemberOperations('test',f.room.id)).toHaveLength(0)
        } finally {f.db.close()}
    })

    it('supports private queue input, Stop and answers with Room both off and on, without losing pending Room messages',async()=>{
        const f=bound()
        try{
            for(const held of [true,false]){
                expect((await f.post('control',{held})).status).toBe(200)
                const msg=f.rooms.postHumanMessage('test',f.room.id,1,{commandId:crypto.randomUUID(),text:'@chat Room work',recipientIds:[f.member.id]})
                expect(msg.deliveries[0]?.state).toBe('pending')
                expect(f.rooms.nativeDeliveryBindingValid(msg.deliveries[0]!)).toBe(!held)
                const input={commandId:crypto.randomUUID(),text:'Private words'}
                expect((await f.post('input',input)).status).toBe(200)
                const count=f.directInputs.length
                expect((await f.post('input',input)).status).toBe(200);expect(f.directInputs).toHaveLength(count)
                expect(f.directInputs.at(-1)).toMatchObject({id:'chat-hapi',payload:{text:'Private words',deliveryMode:'queue'}})
                expect((await f.post('requests/request/answer',{decision:'approved'})).status).toBe(200)
                expect((await f.post('turn/abort',{expectedThinkingAt:123})).status).toBe(200)
                expect(f.rooms.listDeliveriesForEvent(msg.event.id)[0]?.state).toBe('pending')
            }
            expect(f.answers).toHaveLength(2);expect(f.aborts()).toBe(2)
            expect(f.rooms.claimNextDelivery()?.state).toBe('sending')
            expect(f.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
        }finally{f.db.close()}
    })
    it('retains owner/namespace/epoch, lifecycle, control races and exact request fences with Room enabled',async()=>{
        const f=bound()
        try{
            const body={commandId:crypto.randomUUID(),text:'Private'}
            expect((await f.post('input',body,'2')).status).toBe(403)
            expect((await f.post('input',body,'1','other')).status).toBe(404)
            expect((await f.post('input',{...body,expectedControlEpoch:f.member.controlEpoch+1})).status).toBe(409)
            f.onInspect(()=>f.rooms.setNativeOwnerControl('test',f.room.id,1,f.member.id,f.member.controlEpoch,true))
            expect((await f.post('input',body)).status).toBe(409);expect(f.directInputs).toHaveLength(0)
            f.onInspect(()=>f.setNativeSession({id:'chat-hapi',active:true,thinking:true,thinkingAt:123,agentState:{requests:{}}}))
            expect((await f.post('requests/request/answer',{decision:'approved'})).status).toBe(409);expect(f.answers).toHaveLength(0)
            f.onInspect(()=>{});f.db.prepare('UPDATE room_members SET control_epoch=control_epoch+1 WHERE id=?').run(f.member.id)
            expect((await f.post('input',body)).status).toBe(409);expect(f.directInputs).toHaveLength(0)
        }finally{f.db.close()}
    })
    it('uses attested Codex binding for legacy Manager model reset, permissions and skills',async()=>{
        const f=bound()
        try{
            f.db.prepare("UPDATE room_members SET provider='system' WHERE id=?").run(f.member.id)
            f.setNativeSession({id:'chat-hapi',active:true,thinking:false,thinkingAt:0,metadata:{flavor:'codex',path:'/tmp',capabilities:{concurrentClients:true}}})
            expect((await f.post('config',{permissionMode:'yolo'})).status).toBe(200)
            expect((await f.post('config',{permissionMode:'bypassPermissions'})).status).toBe(409)
            expect((await f.post('config',{permissionMode:'safe-yolo'})).status).toBe(409)
            expect((await f.post('config',{model:null})).status).toBe(200)
            expect(f.configRequests.at(-1)?.config).toEqual({model:'codex-model'})
            const response=await f.app.request(`/rooms/${f.room.id}/native/agents/${f.member.id}/skills`)
            expect(response.status).toBe(200);expect(f.skillRequests.at(-1)).toEqual({sessionId:'chat-hapi',flavor:'codex'})
        }finally{f.db.close()}
    })

})

it('persists owner-selected compact thresholds for an enrolled task Agent through the actual API',async()=>{
 const f=fixture()
 try{
  const reservation=f.rooms.native.reserveOwnerTaskAgent('test',f.room.id,1,{commandId:crypto.randomUUID(),displayName:'Task Agent',provider:'codex',workspace:'/private/tmp',machineId:'machine',objective:'Private context fixture'}).reservation
  f.rooms.native.markLaunchStarted(f.room.id,reservation.commandId)
  const receipt={roomId:f.room.id,commandId:reservation.commandId,memberId:reservation.memberId,launchNonce:reservation.launchNonce,provider:'codex' as const,nativeSessionKey:crypto.randomUUID(),providerStoreFingerprint:'a'.repeat(64),hapiSessionId:'task-context',machineId:'machine',runnerGeneration:'runner-1'}
  f.db.prepare('INSERT INTO sessions(id,namespace,machine_id,metadata) VALUES (?,?,?,?)').run(receipt.hapiSessionId,'test','machine',JSON.stringify({startedBy:'runner',machineId:'machine',codexSessionId:receipt.nativeSessionKey,codexStoreFingerprint:receipt.providerStoreFingerprint,capabilities:{concurrentClients:true}}))
  f.rooms.native.bindTaskSession('test',receipt)
  const issue=f.rooms.prepareNativeTaskEnrollment('test',f.room.id,reservation.commandId)
  const member=f.rooms.activateNativeTaskEnrollment('test',f.room.id,reservation.commandId,issue.credentialId,issue.token,issue.hapiSessionId,'runner-1')
  const before=f.rooms.native.getAgentProfile('test',f.room.id,member.id)!
  expect(before).toMatchObject({lifecycle:'task',contextPolicy:{mode:'off'}})
  const path=`/rooms/${f.room.id}/native/agents/${member.id}/context`
  const policy={mode:'automatic' as const,triggerPercent:65,reserveTokens:8000},input={revision:before.revision,policy}
  const put=(body:unknown,headers:Record<string,string>={})=>f.app.request(path,{method:'PUT',headers:{'content-type':'application/json',...headers},body:JSON.stringify(body)})
  expect((await put(input,{uid:'2'})).status).toBe(403)
  expect((await put(input,{ns:'other'})).status).toBe(404)
  expect((await put({...input,policy:{...policy,triggerPercent:101}})).status).toBe(422)
  const saved=await put(input);expect(saved.status).toBe(200);expect(await saved.json()).toMatchObject({revision:before.revision+1,contextPolicy:policy})
  expect(f.rooms.native.getAgentProfile('test',f.room.id,member.id)?.contextPolicy).toEqual(policy)
  expect((await put(input)).status).toBe(409)
  expect((await put({revision:before.revision+1,policy:{mode:'off'}})).status).toBe(200)
  expect(f.launches()).toBe(0);expect(f.directInputs).toEqual([])
 }finally{f.db.close()}
})

it('projects read receipts for out-of-page queued input on incremental polls without changing cursor or invocation',async()=>{
    const f=fixture()
    try {
        const r=f.rooms.native.reservePermanentAgent('test',f.room.id,1,{commandId:crypto.randomUUID(),role:'worker',displayName:'Reader',provider:'codex',workspace:'/tmp',machineId:'machine',contextPolicy:{mode:'off'}}).reservation
        f.rooms.native.markLaunchStarted(f.room.id,r.commandId)
        const receipt={roomId:f.room.id,commandId:r.commandId,memberId:r.memberId,launchNonce:r.launchNonce,provider:'codex' as const,nativeSessionKey:crypto.randomUUID(),providerStoreFingerprint:'a'.repeat(64),hapiSessionId:'read-hapi',machineId:'machine',runnerGeneration:'runner-1'}
        f.db.prepare('INSERT INTO sessions(id,namespace,machine_id,metadata) VALUES (?,?,?,?)').run(receipt.hapiSessionId,'test','machine',JSON.stringify({startedBy:'runner',machineId:'machine',codexSessionId:receipt.nativeSessionKey,codexStoreFingerprint:receipt.providerStoreFingerprint,capabilities:{concurrentClients:true}}))
        f.rooms.native.bindTaskSession('test',receipt)
        const issue=f.rooms.prepareNativeTaskEnrollment('test',f.room.id,r.commandId)
        const member=f.rooms.activateNativeTaskEnrollment('test',f.room.id,r.commandId,issue.credentialId,issue.token,issue.hapiSessionId,'runner-1')
        f.setNativeSession({id:receipt.hapiSessionId,active:true,thinking:true,thinkingAt:1,metadata:{path:'/tmp',flavor:'codex',capabilities:{concurrentClients:true}}})
        const event=f.rooms.postHumanMessage('test',f.room.id,1,{commandId:crypto.randomUUID(),text:'@reader body',recipientIds:[member.id]})
        const id=event.deliveries[0].id
        f.pendingRows.push({id:'queued',sessionId:receipt.hapiSessionId,seq:1,localId:id,createdAt:10,invokedAt:null,scheduledAt:null,content:{role:'user',content:{type:'text',text:'body'},meta:{nativeRoomRead:{source:'mcp-result',readAt:999}}}})
        f.pendingRows.push({id:'old-compact',sessionId:receipt.hapiSessionId,seq:0,localId:'compact-1',createdAt:1,invokedAt:null,scheduledAt:null,content:{role:'user',content:{type:'text',text:'/compact'}}})
        const path=`/rooms/${f.room.id}/native/agents/${member.id}/messages?order=created-v1&afterAt=10&afterSeq=1&epoch=0`
        const get=()=>f.app.request(path)
        let response=await get();expect(response.status).toBe(200)
        const initial=await response.json() as {messages:Array<{content:{meta:{nativeRoomRead?:unknown}}}>}
        expect(initial.messages).toHaveLength(1)
        expect(initial.messages[0].content.meta.nativeRoomRead).toBeUndefined()
        f.db.prepare(`INSERT INTO room_message_readers VALUES (?,?,?,?,?,0,'mcp-result',?)`).run(f.room.id,event.event.id,member.id,receipt.hapiSessionId,receipt.nativeSessionKey,20)
        response=await get();const body=await response.json() as {messages:unknown[];hasMore:boolean;epoch:number}
        expect(body.messages[0]).toMatchObject({id:'queued',invokedAt:null,content:{meta:{nativeRoomRead:{source:'mcp-result',readAt:20}}}})
        expect(body.hasMore).toBe(false);expect(body.epoch).toBe(0)
        expect((await f.app.request(path,{headers:{uid:'2'}})).status).toBe(403)
        expect((await f.app.request(path,{headers:{ns:'other'}})).status).toBe(404)
        expect(f.directInputs).toHaveLength(0)
    } finally {f.db.close()}
})

it('reports the recorded receipt of queued rows only to the owner of the exact native conversation',async()=>{
    const f=fixture()
    try {
        const r=f.rooms.native.reservePermanentAgent('test',f.room.id,1,{commandId:crypto.randomUUID(),role:'worker',displayName:'Reader',provider:'codex',workspace:'/tmp',machineId:'machine',contextPolicy:{mode:'off'}}).reservation
        f.rooms.native.markLaunchStarted(f.room.id,r.commandId)
        const receipt={roomId:f.room.id,commandId:r.commandId,memberId:r.memberId,launchNonce:r.launchNonce,provider:'codex' as const,nativeSessionKey:crypto.randomUUID(),providerStoreFingerprint:'a'.repeat(64),hapiSessionId:'queued-hapi',machineId:'machine',runnerGeneration:'runner-1'}
        f.db.prepare('INSERT INTO sessions(id,namespace,machine_id,metadata) VALUES (?,?,?,?)').run(receipt.hapiSessionId,'test','machine',JSON.stringify({startedBy:'runner',machineId:'machine',codexSessionId:receipt.nativeSessionKey,codexStoreFingerprint:receipt.providerStoreFingerprint,capabilities:{concurrentClients:true}}))
        f.rooms.native.bindTaskSession('test',receipt)
        const issue=f.rooms.prepareNativeTaskEnrollment('test',f.room.id,r.commandId)
        const member=f.rooms.activateNativeTaskEnrollment('test',f.room.id,r.commandId,issue.credentialId,issue.token,issue.hapiSessionId,'runner-1')
        f.setNativeSession({id:receipt.hapiSessionId,active:true,thinking:false,thinkingAt:0,metadata:{path:'/tmp',flavor:'codex',capabilities:{concurrentClients:true}}})
        const path=`/rooms/${f.room.id}/native/agents/${member.id}/messages/queued-state`
        const post=(body:unknown,headers:Record<string,string>={})=>f.app.request(path,{method:'POST',headers:{'content-type':'application/json','origin':'http://localhost',host:'localhost',...headers},body:JSON.stringify(body)})
        f.setQueuedState({queuedLocalIds:['still-queued'],indeterminateLocalIds:['unsure'],invokedLocalMessages:[{localId:'acked',invokedAt:1234}]})
        const response=await post({localIds:['acked','still-queued','unsure','acked']})
        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({queuedLocalIds:['still-queued'],indeterminateLocalIds:['unsure'],invokedLocalMessages:[{localId:'acked',invokedAt:1234}]})
        // Exactly this conversation's session, with the ids de-duplicated; read-only (no input reached the Agent).
        expect(f.queuedRequests).toEqual([{sessionId:receipt.hapiSessionId,localIds:['acked','still-queued','unsure']}])
        expect(f.directInputs).toHaveLength(0)
        // Nothing to ask about: answered without consulting the engine.
        expect(await (await post({localIds:[]})).json()).toEqual({queuedLocalIds:[],indeterminateLocalIds:[],invokedLocalMessages:[]})
        expect(f.queuedRequests).toHaveLength(1)
        // Malformed or oversized requests are rejected before reaching the engine.
        expect((await post({})).status).toBe(400)
        expect((await post({localIds:['']})).status).toBe(400)
        expect((await post({localIds:Array.from({length:1001},(_,i)=>`id-${i}`)})).status).toBe(400)
        expect(f.queuedRequests).toHaveLength(1)
        // Owner and namespace are enforced like the messages poll.
        expect((await post({localIds:['acked']},{uid:'2'})).status).toBe(403)
        expect((await post({localIds:['acked']},{ns:'other'})).status).toBe(404)
        expect(f.queuedRequests).toHaveLength(1)
    } finally {f.db.close()}
})
