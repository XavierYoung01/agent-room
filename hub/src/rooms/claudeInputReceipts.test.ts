import { afterEach, describe, expect, it, spyOn } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync, mkdirSync, writeFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir, homedir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { RoomStore } from './store'
import { ClaudeInputReceiptStore, ClaudeInputReceiptReconciler, hasLocalRunnerRegistration, readLocalClaudeInputHistory, withClaudeInputReceiptTimes } from './claudeInputReceipts'
const dbs: Database[] = []
const directories: string[] = []
afterEach(() => {
    for (const db of dbs.splice(0)) db.close()
    for (const dir of directories.splice(0)) rmSync(dir,{recursive:true,force:true})
})
const uuid = (): string => crypto.randomUUID()
function registrationFixture() {
    const root=realpathSync(mkdtempSync(join(tmpdir(),'claude-receipt-registration-')))
    directories.push(root)
    const dataDir=join(root,'state');mkdirSync(dataDir)
    const options={dataDir,listenPort:3006,cliApiToken:'private-fixture-token'}
    const register=(dir=dataDir,machineId='machine',changes:Record<string,unknown>={},settingsChanges:Record<string,unknown>={})=>{
        mkdirSync(dir,{recursive:true})
        writeFileSync(join(dir,'settings.json'),JSON.stringify({machineId,...settingsChanges}))
        writeFileSync(join(dir,'runner.state.json'),JSON.stringify({startedWithMachineId:machineId,
            startedWithApiUrl:'http://127.0.0.1:3006',
            startedWithCliApiTokenHash:createHash('sha256').update(options.cliApiToken).digest('hex'),...changes}))
    }
    return {root,dataDir,options,register}
}
function fixture() {
    const db = new Database(':memory:', { strict: true }); dbs.push(db)
    db.exec(`PRAGMA foreign_keys=ON;
        CREATE TABLE sessions(id TEXT PRIMARY KEY,namespace TEXT,machine_id TEXT,metadata TEXT);
        CREATE TABLE machines(id TEXT PRIMARY KEY,namespace TEXT,active INTEGER,metadata TEXT);`)
    db.prepare('INSERT INTO machines VALUES (?,?,1,?)').run('machine','test',JSON.stringify({ nativeBootId:'local-boot', homeDir:'/local/home' }))
    const rooms = new RoomStore(db)
    const room = rooms.createRoom('test',1,{commandId:uuid(),name:'Receipts',directory:'/tmp',arrangement:'Work',native:true}).snapshot.room
    const r = rooms.native.reservePermanentAgent('test',room.id,1,{commandId:uuid(),role:'manager',displayName:'Manager',provider:'claude',workspace:'/tmp',machineId:'machine',contextPolicy:{mode:'off'}}).reservation
    rooms.native.markLaunchStarted(room.id,r.commandId)
    const binding = { roomId:room.id, commandId:r.commandId, memberId:r.memberId, launchNonce:r.launchNonce, provider:'claude' as const,
        nativeSessionKey:uuid(),providerStoreFingerprint:'a'.repeat(64),hapiSessionId:uuid(),machineId:'machine',runnerGeneration:'runner-1' }
    const metadata = { startedBy:'runner',machineId:'machine',nativeBootId:'local-boot',claudeSessionId:binding.nativeSessionKey,
        claudeStoreFingerprint:binding.providerStoreFingerprint,claudeNativeIdentitySource:'sdk-session-start',executionOutcome:'quota-rejected' }
    db.prepare('INSERT INTO sessions VALUES (?,?,?,?)').run(binding.hapiSessionId,'test','machine',JSON.stringify(metadata))
    rooms.native.bindTaskSession('test',binding)
    const issued = rooms.prepareNativeTaskEnrollment('test',room.id,r.commandId)
    rooms.activateNativeTaskEnrollment('test',room.id,r.commandId,issued.credentialId,issued.token,issued.hapiSessionId,'runner-1')
    db.prepare('UPDATE room_worker_credentials SET created_at=100 WHERE id=?').run(issued.credentialId)
    db.exec('CREATE TABLE messages(id TEXT PRIMARY KEY,session_id TEXT,local_id TEXT,content TEXT,created_at INTEGER,invoked_at INTEGER,seq INTEGER,delivery_state TEXT)')
    const receipts = new ClaudeInputReceiptStore(db)
    let seq = 0
    const input = (text = 'new direct owner input', credential = issued.credentialId, createdAt = 200, localId = uuid()) => {
        const id = uuid(), content = { role:'user',content:{type:'text',text},meta:{nativeRoomCredentialId:credential} }
        db.prepare('INSERT INTO messages VALUES (?,?,?,?,?,NULL,?,?)').run(id,binding.hapiSessionId,localId,JSON.stringify(content),createdAt,++seq,'indeterminate')
        return {id,localId,text,content}
    }
    const roomInput = (state: 'pending'|'accepted'|'unknown' = 'accepted') => {
        const post=rooms.postHumanMessage('test',room.id,1,{commandId:uuid(),text:'@manager Room input '+uuid(),recipientIds:[r.memberId]})
        const delivery=post.deliveries[0], text=rooms.getDeliveryEnvelope(delivery.id).text
        const row=input(text,issued.credentialId,200,delivery.id)
        db.prepare('UPDATE room_deliveries SET state=?,attempt_count=?,native_receipt=? WHERE id=?').run(state,state==='pending'?0:1,delivery.id,delivery.id)
        return {...row,eventId:post.event.id}
    }
    const history = (text: string, extra: Record<string,unknown> = {}) => ({type:'user',uuid:uuid(),session_id:binding.nativeSessionKey,
        parent_tool_use_id:null,parent_agent_id:null,message:{role:'user',content:text},nativeInputReceiptAt:250,...extra})
    const state = (id:string) => db.prepare('SELECT invoked_at,delivery_state FROM messages WHERE id=?').get(id) as {invoked_at:number|null;delivery_state:string}
    return {db,rooms,room,r,binding,issued,metadata,receipts,input,roomInput,history,state}
}
function clone(db:Database,table:string,row:Record<string,unknown>,changes:Record<string,unknown>) {
    const next={...row,...changes},keys=Object.keys(next)
    db.prepare(`INSERT INTO ${table} (${keys.join(',')}) VALUES (${keys.map(()=>'?').join(',')})`).run(...keys.map(key=>next[key]) as any[])
}

describe('bound native Claude input receipt recovery',()=>{
    it('accepts historical receipt evidence across a changed machine boot while retaining snapshot CAS',()=>{
        const f=fixture(),input=f.input()
        f.db.prepare('UPDATE machines SET metadata=?').run(JSON.stringify({nativeBootId:'new-boot',homeDir:'/local/home'}))
        const target=f.receipts.targets()[0]
        expect(target.nativeBootId).toBe('local-boot');expect(target.machineBootId).toBe('new-boot')
        expect(f.receipts.confirm(target,[f.history(input.text)],1000)).toHaveLength(1)
        expect(f.state(input.id).invoked_at).toBe(250)
    })
    it('confirms input without completing its task, modifying execution errors, or replaying a Room delivery',()=>{
        const f=fixture(),input=f.roomInput('unknown'),before=f.db.prepare('SELECT metadata FROM sessions').get()
        const target=f.receipts.targets()[0];expect(target).toBeDefined()
        expect(f.receipts.confirm(target,[f.history(input.text)],1000)).toEqual([
            {namespace:'test',roomId:f.room.id,sessionId:f.binding.hapiSessionId,localIds:[input.localId],invokedAt:250}])
        expect(f.state(input.id)).toEqual({invoked_at:250,delivery_state:'queued'})
        expect(f.db.prepare('SELECT state,attempt_count FROM room_deliveries WHERE id=?').get(input.localId)).toEqual({state:'unknown',attempt_count:1})
        expect(f.db.prepare('SELECT metadata FROM sessions').get()).toEqual(before)
        expect(f.db.prepare('SELECT source,control_epoch FROM room_message_readers WHERE event_id=?').get(input.eventId)).toEqual({source:'native-input',control_epoch:0})
        expect(f.receipts.confirm(target,[f.history(input.text)],2000)).toEqual([])
        expect(f.state(input.id).invoked_at).toBe(250)
    })
    it('records a native receipt for a system notice without adding a conversation reader',()=>{
        const f=fixture(),input=f.roomInput('accepted')
        f.db.prepare("UPDATE room_events SET kind='member_added' WHERE id=?").run(input.eventId)
        expect(f.receipts.confirm(f.receipts.targets()[0],[f.history(input.text)],1000)).toHaveLength(1)
        expect(f.state(input.id).invoked_at).toBe(250)
        expect(f.db.prepare('SELECT COUNT(*) count FROM room_message_readers WHERE event_id=?').get(input.eventId)).toEqual({count:0})
    })
    it('never marks pending-only, queue, attachment, foreign-session or missing-history evidence received',()=>{
        const f=fixture(),pending=f.roomInput('pending'),input=f.input(),target=f.receipts.targets()[0]
        expect(target.candidates.map(c=>c.id)).toEqual([input.id])
        for(const rows of [[],[f.history(input.text,{type:'queue-operation',operation:'remove',reason:'absorbed_mid_turn'})],
            [f.history(input.text,{type:'attachment'})],[f.history(input.text,{session_id:'foreign'})],[f.history(input.text,{parent_tool_use_id:'child'})]])
            expect(f.receipts.confirm(target,rows,1000)).toEqual([])
        expect(f.state(input.id).invoked_at).toBeNull();expect(f.state(pending.id).invoked_at).toBeNull()
    })
    it('requires unique exact bodies and the original message credential era',()=>{
        const f=fixture();f.input('duplicate');f.input('duplicate');f.input('too early',f.issued.credentialId,99);f.input('wrong credential','other')
        const absent=f.input('no metadata');f.db.prepare('UPDATE messages SET content=? WHERE id=?').run(JSON.stringify({role:'user',content:{type:'text',text:absent.text}}),absent.id)
        const good=f.input('unique body'),target=f.receipts.targets()[0]
        expect(target.candidates.map(c=>c.id)).toEqual([good.id])
        expect(f.receipts.confirm(target,[f.history(good.text+' ')],1000)).toEqual([])
    })
    it('accepts original revoked-era evidence without using the new credential for old input',()=>{
        const f=fixture(),old=f.input('old era input')
        f.db.prepare('UPDATE room_worker_credentials SET revoked_at=300 WHERE id=?').run(f.issued.credentialId)
        f.db.prepare("UPDATE room_native_task_reservations SET state='completed' WHERE command_id=?").run(f.r.commandId)
        const credential=f.db.prepare('SELECT * FROM room_worker_credentials WHERE id=?').get(f.issued.credentialId) as Record<string,unknown>,newId=uuid()
        clone(f.db,'room_worker_credentials',credential,{id:newId,token_hash:'b'.repeat(64),created_at:300,revoked_at:null})
        const reservation=f.db.prepare('SELECT * FROM room_native_task_reservations WHERE command_id=?').get(f.r.commandId) as Record<string,unknown>
        clone(f.db,'room_native_task_reservations',reservation,{command_id:uuid(),launch_nonce:uuid(),state:'active',enrollment_credential_id:newId,enrollment_epoch:2})
        f.db.prepare('UPDATE room_members SET control_epoch=2 WHERE id=?').run(f.r.memberId)
        const current=f.input('current era input',newId,350)
        f.input('wrong new era',newId,250);f.input('revoked credential used later',f.issued.credentialId,350)
        const target=f.receipts.targets()[0]
        expect(target.candidates.map(c=>c.id).sort()).toEqual([old.id,current.id].sort())
        expect(f.receipts.confirm(target,[f.history(old.text),f.history(current.text,{nativeInputReceiptAt:400})],1000).flatMap(c=>c.localIds).sort()).toEqual([old.localId,current.localId].sort())
    })
    it('rejects pre-adoption identical owner text and confirms only a fresh native commit',()=>{
        const f=fixture(),input=f.input('continue'),target=f.receipts.targets()[0]
        const canonical=f.history(input.text,{uuid:'old-native'})
        const raw={type:'user',uuid:'old-native',sessionId:f.binding.nativeSessionKey,isSidechain:false,
            timestamp:new Date(150).toISOString(),message:{role:'user',content:input.text}}
        const old=withClaudeInputReceiptTimes([canonical],[raw],f.binding.nativeSessionKey)
        expect(f.receipts.confirm(target,old,1000)).toEqual([])
        expect(f.state(input.id).invoked_at).toBeNull()
        const fresh={...raw,uuid:'new-native',timestamp:new Date(250).toISOString()}
        const history=withClaudeInputReceiptTimes([canonical,{...canonical,uuid:'new-native'}],[raw,fresh],f.binding.nativeSessionKey)
        expect(f.receipts.confirm(target,history,1000)[0].invokedAt).toBe(250)
        expect(f.state(input.id).invoked_at).toBe(250)
    })
    it('requires an exact queued attachment and absorbed commit pair for direct-input timing',()=>{
        const f=fixture(),input=f.input(),target=f.receipts.targets()[0]
        const canonical=f.history(input.text,{uuid:'native-command'})
        const attachment={type:'attachment',uuid:'attachment-id',sessionId:f.binding.nativeSessionKey,isSidechain:false,
            timestamp:new Date(220).toISOString(),attachment:{type:'queued_command',source_uuid:'native-command',delivery_id:'native-delivery',prompt:input.text}}
        const removed={type:'queue-operation',operation:'remove',reason:'absorbed_mid_turn',sessionId:f.binding.nativeSessionKey,
            commandUuid:'native-command',deliveryId:'native-delivery',content:input.text,timestamp:new Date(250).toISOString()}
        for(const entries of [[attachment],[attachment,{...removed,deliveryId:'other'}],[attachment,{...removed,content:'wrong body'}]]) {
            const history=withClaudeInputReceiptTimes([canonical],entries,f.binding.nativeSessionKey)
            expect(f.receipts.confirm(target,history,1000)).toEqual([])
        }
        const committed=withClaudeInputReceiptTimes([canonical],[attachment,removed],f.binding.nativeSessionKey)
        expect(f.receipts.confirm(target,committed,1000)[0].invokedAt).toBe(250)
    })
    it('rejects future or wrong-era commit timestamps for both Room and direct input',()=>{
        const f=fixture(),room=f.roomInput(),direct=f.input(),target=f.receipts.targets()[0]
        for(const at of [99,199,1001,Infinity])
            expect(f.receipts.confirm(target,[f.history(room.text,{nativeInputReceiptAt:at}),f.history(direct.text,{nativeInputReceiptAt:at})],1000)).toEqual([])
        expect(f.receipts.confirm(target,[f.history(direct.text,{nativeInputReceiptAt:undefined})],1000)).toEqual([])
        f.db.prepare('UPDATE room_worker_credentials SET revoked_at=300 WHERE id=?').run(f.issued.credentialId)
        expect(f.receipts.confirm(f.receipts.targets()[0],[f.history(room.text,{nativeInputReceiptAt:300}),f.history(direct.text,{nativeInputReceiptAt:300})],1000)).toEqual([])
    })
    it.each(['namespace','fingerprint','native','machine','boot','content','epoch','current-credential'] as const)('rechecks %s after an asynchronous history read',change=>{
        const f=fixture(),input=f.input(),target=f.receipts.targets()[0]
        if(change==='namespace')f.db.prepare("UPDATE sessions SET namespace='foreign'").run()
        if(change==='fingerprint'||change==='native')f.db.prepare('UPDATE sessions SET metadata=?').run(JSON.stringify({...f.metadata,...(change==='native'?{claudeSessionId:uuid()}:{claudeStoreFingerprint:'f'.repeat(64)})}))
        if(change==='machine')f.db.prepare("UPDATE sessions SET machine_id='other'").run()
        if(change==='boot')f.db.prepare('UPDATE machines SET metadata=?').run(JSON.stringify({nativeBootId:'another-boot',homeDir:'/local/home'}))
        if(change==='content')f.db.prepare('UPDATE messages SET content=? WHERE id=?').run(JSON.stringify({...input.content,content:{type:'text',text:'edited'}}),input.id)
        if(change==='epoch')f.db.prepare('UPDATE room_members SET control_epoch=1').run()
        if(change==='current-credential')f.db.prepare("UPDATE room_native_task_reservations SET runner_generation='another-generation'").run()
        expect(f.receipts.confirm(target,[f.history(input.text)],1000)).toEqual([])
        expect(f.state(input.id).invoked_at).toBeNull()
    })
})

describe('automatic local history recovery scheduling',()=>{
    it('recovers an old wrapper without waiting for a turn result and remains idempotent',async()=>{
        const f=fixture(),input=f.input();let emitted=0,reads=0
        const reconciler=new ClaudeInputReceiptReconciler(f.receipts,()=>{emitted++},async()=>{reads++;return[f.history(input.text)]},()=>1000)
        await reconciler.sweep();await reconciler.sweep()
        expect(reads).toBe(1);expect(emitted).toBe(1);expect(f.state(input.id).invoked_at).toBe(250)
    })
    it('backs off failed/missing history and leaves unknown input untouched',async()=>{
        const f=fixture(),input=f.input();let reads=0,now=1000
        const quiet=spyOn(console,'error').mockImplementation(()=>{})
        try {
            const reconciler=new ClaudeInputReceiptReconciler(f.receipts,()=>{throw Error('unexpected receipt')},async()=>{reads++;if(reads===1)throw Error('disk denied');return[]},()=>now)
            await reconciler.sweep();await reconciler.sweep();expect(reads).toBe(1)
            now=5999;await reconciler.sweep();expect(reads).toBe(1)
            now=6000;await reconciler.sweep();expect(reads).toBe(2)
            now=15999;await reconciler.sweep();expect(reads).toBe(2)
            now=16000;await reconciler.sweep();expect(reads).toBe(3)
            expect(f.state(input.id)).toEqual({invoked_at:null,delivery_state:'indeterminate'})
        }finally{quiet.mockRestore()}
    })
})

describe('trusted local Runner registration',()=>{
    it.each(['state','sibling'] as const)('accepts the exact registered local machine from %s',async location=>{
        const f=registrationFixture()
        f.register(location==='state'?f.dataDir:join(f.root,'native-runner'))
        expect(await hasLocalRunnerRegistration('machine',f.options)).toBe(true)
        expect(await hasLocalRunnerRegistration('foreign',f.options)).toBe(false)
    })
    it.each([
        ['machine mismatch',{startedWithMachineId:'foreign'}],
        ['token mismatch',{startedWithCliApiTokenHash:'f'.repeat(64)}],
        ['missing token',{startedWithCliApiTokenHash:null}],
        ['foreign API',{startedWithApiUrl:'http://example.com:3006'}],
        ['wrong port',{startedWithApiUrl:'http://127.0.0.1:3007'}],
        ['non-http API',{startedWithApiUrl:'ftp://127.0.0.1:3006'}],
        ['API credentials',{startedWithApiUrl:'http://user:pass@127.0.0.1:3006'}],
        ['API path',{startedWithApiUrl:'http://127.0.0.1:3006/foreign'}],
        ['API query',{startedWithApiUrl:'http://127.0.0.1:3006/?foreign'}],
        ['invalid API URL',{startedWithApiUrl:'not a URL'}],
    ] as const)('rejects %s without a registration fallback',async(_name,changes)=>{
        const f=registrationFixture();f.register(f.dataDir,'machine',changes)
        expect(await hasLocalRunnerRegistration('machine',f.options)).toBe(false)
    })
    it('requires the target registration and permits independent local Runners for the same Hub',async()=>{
        const f=registrationFixture()
        expect(await hasLocalRunnerRegistration('machine',f.options)).toBe(false)
        f.register(join(f.root,'elsewhere'))
        expect(await hasLocalRunnerRegistration('machine',f.options)).toBe(false)
        expect(await hasLocalRunnerRegistration('machine',{...f.options,dataDir:join(f.root,'missing')})).toBe(false)
        f.register();f.register(join(f.root,'native-runner'),'other-machine')
        expect(await hasLocalRunnerRegistration('machine',f.options)).toBe(true)
        expect(await hasLocalRunnerRegistration('other-machine',f.options)).toBe(true)
        expect(await hasLocalRunnerRegistration('unregistered-machine',f.options)).toBe(false)
        f.register(join(f.root,'native-runner'))
        expect(await hasLocalRunnerRegistration('machine',f.options)).toBe(true)
        f.register(join(f.root,'native-runner'),'machine',{startedWithCliApiTokenHash:'f'.repeat(64)})
        expect(await hasLocalRunnerRegistration('machine',f.options)).toBe(false)
        f.register(join(f.root,'native-runner'),'machine',{startedWithApiUrl:'not a URL'})
        expect(await hasLocalRunnerRegistration('machine',f.options)).toBe(false)
        expect(await hasLocalRunnerRegistration('machine',{...f.options,cliApiToken:''})).toBe(false)
    })
})

it('reads canonical SDK history for the registered local machine despite legacy boot-time drift', async () => {
    const f=fixture(),registration=registrationFixture()
    const root=registration.root,workspace=join(root,'project'),config=join(root,'config')
    mkdirSync(workspace);mkdirSync(config);registration.register()
    const native=uuid(),promptUuid=uuid(),project=join(config,'projects',workspace.replace(/[^a-zA-Z0-9]/g,'-'))
    mkdirSync(project,{recursive:true})
    writeFileSync(join(project,native+'.jsonl'),JSON.stringify({type:'user',uuid:promptUuid,parentUuid:null,isSidechain:false,sessionId:native,
        cwd:workspace,version:'2.1.322',timestamp:new Date().toISOString(),message:{role:'user',content:'fixture committed body'}})+'\n')
    f.input();const target={...f.receipts.targets()[0],workspace,nativeSessionKey:native,
        nativeBootId:'darwin:1793308127:26182',machineBootId:'darwin:1793308126:973954',
        machineHome:realpathSync(homedir()),fingerprint:createHash('sha256').update(config).digest('hex')}
    const previous=process.env.CLAUDE_CONFIG_DIR
    process.env.CLAUDE_CONFIG_DIR=config
    try {
        const history=await readLocalClaudeInputHistory(target,registration.options)
        expect(history?.some((row:any)=>row.uuid===promptUuid&&row.session_id===native&&typeof row.nativeInputReceiptAt==='number')).toBe(true)
        expect(await readLocalClaudeInputHistory({...target,fingerprint:'f'.repeat(64)},registration.options)).toBeNull()
        expect(await readLocalClaudeInputHistory({...target,machineId:'foreign-machine'},registration.options)).toBeNull()
        expect(await readLocalClaudeInputHistory({...target,machineHome:workspace},registration.options)).toBeNull()
        expect(await readLocalClaudeInputHistory({...target,nativeSessionKey:uuid()},registration.options)).toBeNull()
        registration.register(registration.dataDir,'machine',{startedWithCliApiTokenHash:'f'.repeat(64)})
        expect(await readLocalClaudeInputHistory(target,registration.options)).toBeNull()
    } finally {
        if(previous===undefined)delete process.env.CLAUDE_CONFIG_DIR;else process.env.CLAUDE_CONFIG_DIR=previous
    }
})
