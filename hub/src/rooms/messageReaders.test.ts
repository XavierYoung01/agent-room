import { afterEach, describe, expect, it } from 'bun:test'
import { Database } from 'bun:sqlite'
import { createHmac } from 'node:crypto'
import { Hono } from 'hono'
import { RoomStore } from './store'
import { HapiRoomDeliveryAdapter, RoomDeliveryPump } from './hapiDeliveryAdapter'
import { RoomDeliveryDispatcher } from './dispatcher'
import { createRoomToolRoutes } from '../web/routes/roomTools'
const uuid=()=>crypto.randomUUID(), fingerprint='a'.repeat(64)
const dbs: Database[]=[]
afterEach(()=>{ delete process.env.ROOM_MESSAGE_READS_DISABLED;for(const db of dbs.splice(0))db.close() })
function fixture() {
    const db=new Database(':memory:');dbs.push(db);db.exec('PRAGMA foreign_keys=ON')
    db.exec('CREATE TABLE sessions(id TEXT PRIMARY KEY,namespace TEXT,machine_id TEXT,metadata TEXT); CREATE TABLE machines(id TEXT PRIMARY KEY,namespace TEXT,active INTEGER); INSERT INTO machines VALUES (\'machine\',\'test\',1)')
    const store=new RoomStore(db),room=store.createRoom('test',1,{commandId:uuid(),name:'Read',directory:'/tmp',arrangement:'Work',native:true}).snapshot.room
    const r=store.native.reservePermanentAgent('test',room.id,1,{commandId:uuid(),role:'manager',displayName:'Manager',provider:'codex',workspace:'/tmp',machineId:'machine',contextPolicy:{mode:'off'}}).reservation
    store.native.markLaunchStarted(room.id,r.commandId)
    const receipt={roomId:room.id,commandId:r.commandId,memberId:r.memberId,launchNonce:r.launchNonce,provider:'codex' as const,nativeSessionKey:uuid(),providerStoreFingerprint:fingerprint,hapiSessionId:uuid(),machineId:'machine',runnerGeneration:'r1'}
    db.prepare('INSERT INTO sessions VALUES (?,?,?,?)').run(receipt.hapiSessionId,'test','machine',JSON.stringify({startedBy:'runner',machineId:'machine',codexSessionId:receipt.nativeSessionKey,codexStoreFingerprint:fingerprint,capabilities:{concurrentClients:true}}))
    store.native.bindTaskSession('test',receipt)
    const issued=store.prepareNativeTaskEnrollment('test',room.id,r.commandId)
    store.activateNativeTaskEnrollment('test',room.id,r.commandId,issued.credentialId,issued.token,issued.hapiSessionId,'r1')
    const post=(text='@manager hello')=>store.postHumanMessage('test',room.id,1,{commandId:uuid(),text,recipientIds:[r.memberId]})
    return {db,store,room,r,receipt,issued,post}
}
function accepted(f:ReturnType<typeof fixture>) {const p=f.post();f.db.prepare("UPDATE room_deliveries SET state='accepted' WHERE id=?").run(p.deliveries[0].id);return p}
function projectedRead(f:ReturnType<typeof fixture>,event:ReturnType<ReturnType<typeof fixture>['post']>['event'],option='') {
    f.db.exec('CREATE TABLE messages(session_id TEXT,local_id TEXT,content TEXT,seq INTEGER,created_at INTEGER); CREATE INDEX idx_test_native_messages ON messages(session_id,seq); CREATE INDEX idx_test_native_local ON messages(session_id,local_id)')
    const native=option==='child'?uuid():f.receipt.nativeSessionKey,callId='exec-call'
    const prefix=`codex:${native}:turn:${callId}:mcp_tool_call_`
    const output=(data:unknown)=>JSON.stringify({role:'agent',meta:{sentFrom:'cli'},content:{type:'codex',data}})
    if(option!=='missing')f.db.prepare('INSERT INTO messages VALUES (?,?,?,?,?)').run(f.receipt.hapiSessionId,prefix+'begin',output({type:'tool-call',callId,name:option==='wrongTool'?'mcp__hapi__room_status':'mcp__hapi__room_read'}),1,Date.now())
    const body=f.store.readForWorker(f.issued.token,0,100)
    body.events=[option==='wrongText'?{...event,payload:{...event.payload,text:'wrong'}}:option==='foreignRoom'?{...event,roomId:uuid()}:event]
    if(option==='foreignMember')body.self.id=uuid()
    if(option==='oldEpoch')body.self.controlEpoch++
    f.db.prepare('INSERT INTO messages VALUES (?,?,?,?,?)').run(f.receipt.hapiSessionId,prefix+'end',output({type:'tool-call-result',callId,is_error:option==='error',output:{content:[{type:'text',text:JSON.stringify(body)}]}}),2,Date.now())
}
describe('message readers schema14 and evidence',()=> {
    it('manual owner reads survive restart and never mark another Room or human message',()=>{
        const f=fixture(),p=f.store.postWorkerMessage(f.issued.token,{commandId:uuid(),text:'@owner Report [仅通知]',recipientIds:[]}),human=f.post()
        expect(f.store.messageReaders('test',f.room.id,1,[p.event.id])).toEqual([])
        expect(()=>f.store.markMessagesRead('test',f.room.id,2,[p.event.id])).toThrow()
        expect(()=>f.store.markMessagesRead('other',f.room.id,1,[p.event.id])).toThrow()
        expect(f.store.markMessagesRead('test',f.room.id,1,[p.event.id,human.event.id,uuid()])).toEqual({marked:1})
        expect(f.store.markMessagesRead('test',f.room.id,1,[p.event.id])).toEqual({marked:0})
        expect(new RoomStore(f.db).messageReaders('test',f.room.id,1,[p.event.id])).toEqual([expect.objectContaining({memberId:'human:1',kind:'human',source:'owner-read'})])
        expect(f.store.messageReaders('test',f.room.id,1,[human.event.id])).toEqual([])
        expect(f.db.query('PRAGMA foreign_key_check').all()).toEqual([])
    })
    it('only marks visible owner messages in single and all reads, preserving historical audits',()=>{
        const f=fixture()
        const send=(text:string)=>f.store.postWorkerMessage(f.issued.token,{commandId:uuid(),text,recipientIds:[]}).event
        const owner=send('@owner Report [仅通知]'),chinese=send('@房主请看 [需处理]')
        const internal=send('@manager Internal [仅通知]'),quoted=send('@manager `@owner` [仅通知]')
        const block=send('@manager\n> @owner quote\n[仅通知]'),human=f.post().event
        const other=f.store.createRoom('test',1,{commandId:uuid(),name:'Other',directory:'/tmp',arrangement:''}).snapshot.room
        const otherEvent=f.store.postHumanMessage('test',other.id,1,{commandId:uuid(),text:'@owner other',recipientIds:[]}).event
        expect(f.store.markMessagesRead('test',f.room.id,1,[internal.id,quoted.id,block.id,human.id,otherEvent.id])).toEqual({marked:0})
        expect(f.store.markMessagesRead('test',f.room.id,1,[owner.id,owner.id])).toEqual({marked:1})
        expect(f.store.markMessagesRead('test',f.room.id,1)).toEqual({marked:1})
        expect(f.store.markMessagesRead('test',f.room.id,1)).toEqual({marked:0})
        expect(new RoomStore(f.db).ownerMentionReads('test',f.room.id,1).sort()).toEqual([owner.id,chinese.id].sort())
        expect(f.store.ownerMentionReads('test',other.id,1)).toEqual([])
        expect(()=>f.store.markMessagesRead('test',f.room.id,2)).toThrow()
        expect(()=>f.store.markMessagesRead('other',f.room.id,1)).toThrow()
        expect(f.db.query('PRAGMA foreign_key_check').all()).toEqual([])
    })
    it('adds owner only to unaddressed Manager reports and preserves exact command retry',()=>{
        const f=fixture(),body={commandId:uuid(),text:'Progress [仅通知]',recipientIds:[]}
        const first=f.store.postWorkerMessage(f.issued.token,body)
        expect(first.event.payload.text).toBe('@owner Progress [仅通知]')
        expect(first.deliveries).toEqual([])
        expect(f.store.postWorkerMessage(f.issued.token,body)).toMatchObject({inserted:false,event:{id:first.event.id}})
        expect(()=>f.store.postWorkerMessage(f.issued.token,{...body,text:'Changed [仅通知]'})).toThrow('different message')
        for(const text of ['@manager private [仅通知]','@owner explicit [仅通知]','@outsider unknown [仅通知]']) {
            expect(f.store.postWorkerMessage(f.issued.token,{...body,commandId:uuid(),text}).event.payload.text).toBe(text)
        }
        // Legacy retries remain byte-identical even though fresh unaddressed reports now gain @owner.
        f.db.prepare('UPDATE room_events SET payload_json=? WHERE id=?').run(JSON.stringify({text:body.text,replyToEventId:null}),first.event.id)
        expect(f.store.postWorkerMessage(f.issued.token,body).event.payload.text).toBe(body.text)
    })
    it('task creation reports no startup prompt, one explicit handoff and reference-only forwarding',async()=>{
        const f=fixture(),assignmentCount=f.db.query('SELECT count(*) n FROM room_assignments').get()
        const input={commandId:uuid(),provider:'codex' as const,workspace:'/tmp',displayName:'Robin',maxTokens:1000}
        let launches=0
        const engine={launchNativeRoomTask:async(binding:any)=>{
            launches++
            expect(binding).not.toHaveProperty('objective');expect(binding).not.toHaveProperty('prompt')
            const {namespace:_namespace,workspace:_workspace,...identity}=binding
            const receipt={...identity,nativeSessionKey:uuid(),providerStoreFingerprint:fingerprint,hapiSessionId:uuid(),runnerGeneration:'r1'}
            f.db.prepare('INSERT INTO sessions VALUES (?,?,?,?)').run(receipt.hapiSessionId,'test','machine',JSON.stringify({startedBy:'runner',machineId:'machine',codexSessionId:receipt.nativeSessionKey,codexStoreFingerprint:fingerprint,capabilities:{concurrentClients:true}}))
            return {state:'bound',receipt}
        },applySessionConfig:async()=>{},enrollNativeRoomTask:async(req:any)=>({hapiSessionId:req.hapiSessionId,credentialId:req.credentialId,runnerGeneration:'r1'})}
        const app=new Hono().route('/api',createRoomToolRoutes({rooms:f.store} as any,()=>null,'/tmp',undefined,undefined,undefined,undefined,()=>engine as any))
        const request=(path:string,body:any)=>app.request('/api/room-tools/'+path,{method:'POST',headers:{authorization:'Bearer '+f.issued.token,'content-type':'application/json'},body:JSON.stringify(body)})
        const response=await request('create-agent',input);if(response.status!==200)console.error(await response.clone().text());expect(response.status).toBe(200)
        const created=await response.json() as any
        expect(created.handoff).toMatchObject({startupTaskInput:'not-sent',nextAction:'send_handoff',roomHandoff:null})
        expect(created.handoff).not.toHaveProperty('assignmentId');expect(created.handoff.handle).toBe('robin')
        expect(f.db.query('SELECT count(*) n FROM room_assignments').get()).toEqual(assignmentCount)
        expect(f.db.query('SELECT count(*) n FROM room_deliveries').get()).toEqual({n:0})
        const source=f.store.postWorkerMessage(f.issued.token,{commandId:uuid(),text:'@owner Complete private specification [仅通知]',recipientIds:[]}).event
        const forward={commandId:uuid(),eventId:source.seq,to:created.handoff.handle,reason:'Read original and execute this task',intent:'action'}
        const forwarded=await request('forward',forward);expect(forwarded.status).toBe(200)
        const sent=await forwarded.json() as any
        expect(sent.event.payload.text).not.toContain('Complete private specification');expect(sent.event.causeEventId).toBe(source.id)
        expect(sent.event.assignmentId).toBeNull();expect(sent.deliveries).toHaveLength(1)
        expect((await request('forward',forward)).status).toBe(200)
        const duplicate=await (await request('create-agent',input)).json() as any
        expect(launches).toBe(1);expect(duplicate.inserted).toBe(false)
        expect(duplicate.handoff).toMatchObject({startupTaskInput:'not-sent',nextAction:'inspect_existing_handoff',roomHandoff:{eventId:sent.event.id,deliveryState:'pending',currentBinding:true}})
        f.db.prepare('UPDATE room_members SET control_epoch=control_epoch+1 WHERE id=?').run(created.handoff.memberId)
        expect(f.store.taskHandoffStatus(f.issued.token,input.commandId)).toMatchObject({nextAction:'inspect_existing_handoff',roomHandoff:{currentBinding:false}})
        const invalid=await request('forward',{...forward,commandId:uuid(),assignmentId:uuid()});expect(invalid.status).toBe(422)
        expect(f.db.query('SELECT count(*) n FROM room_deliveries').get()).toEqual({n:1})
        expect(()=>f.store.taskHandoffStatus(f.issued.token,uuid())).toThrow()
        expect(f.db.query('PRAGMA foreign_key_check').all()).toEqual([])
    })
    it('suppresses author self-read avatars while retaining legacy audit rows',()=>{
        const f=fixture(),p=f.store.postWorkerMessage(f.issued.token,{commandId:uuid(),text:'@owner testing [仅通知]',recipientIds:[]})
        const proof=f.store.createMessageReadProof(f.issued.token,[p.event],'self')!
        const responseHash=require('node:crypto').createHash('sha256').update('self').digest('hex')
        expect(f.store.confirmMessageRead(f.issued.token,{nativeSessionKey:f.receipt.nativeSessionKey,proof,responseHash}).marked).toBe(0)
        f.db.prepare(`INSERT INTO room_message_readers(room_id,event_id,member_id,session_id,native_session_key,control_epoch,source,read_at) VALUES (?,?,?,?,?,0,'mcp-result',?)`).run(f.room.id,p.event.id,f.r.memberId,f.receipt.hapiSessionId,f.receipt.nativeSessionKey,Date.now())
        expect(f.store.messageReaders('test',f.room.id,1,[p.event.id])).toEqual([])
        expect(f.db.query('SELECT count(*) n FROM room_message_readers').get()).toEqual({n:1})
    })

    it('exposes the owner provider selection to the exact enrolled Manager read context',async()=>{
        const f=fixture()
        const policy=f.store.native.getDelegationPolicy('test',f.room.id)
        f.store.native.setDelegationPolicy('test',f.room.id,1,policy.revision,{...policy.policy,allowedProviders:['claude']})
        expect(f.store.readForWorker(f.issued.token,0,100).taskDelegation?.policy.allowedProviders).toEqual(['claude'])
        const app=new Hono().route('/api',createRoomToolRoutes({rooms:f.store} as any,()=>null,'/tmp'))
        const result=await app.request('/api/room-tools/members',{headers:{authorization:'Bearer '+f.issued.token}})
        expect((await result.json() as any).taskDelegation.policy.allowedProviders).toEqual(['claude'])
    })

    it('does not backfill accepted; exact provider input is idempotent and preserves owner unread',()=>{
        const f=fixture(),p=accepted(f)
        expect(f.store.messageReaders('test',f.room.id,1,[p.event.id])).toEqual([])
        const evidence={nativeSessionKey:f.receipt.nativeSessionKey,deliveryIds:[p.deliveries[0].id]}
        expect(f.store.confirmMessageRead(f.issued.token,evidence).marked).toBe(1)
        expect(f.store.confirmMessageRead(f.issued.token,evidence).marked).toBe(0)
        expect(f.store.messageReaders('test',f.room.id,1,[p.event.id])[0]).toMatchObject({memberId:f.r.memberId,source:'native-input'})
        expect(f.store.ownerMentionReads('test',f.room.id,1)).toEqual([])
        expect(f.db.query('PRAGMA foreign_key_check').all()).toEqual([])
    })
    it('fetch only does not mark, exact tool result confirms only its page and rejects hash/expiry/crossRoom',()=>{
        const f=fixture(),p=accepted(f),original=f.post('@manager original text'),text='result'
        const proof=f.store.createMessageReadProof(f.issued.token,[original.event],text)!
        expect(f.store.messageReaders('test',f.room.id,1,[original.event.id])).toEqual([])
        const responseHash=require('node:crypto').createHash('sha256').update(text).digest('hex')
        expect(()=>f.store.confirmMessageRead(f.issued.token,{nativeSessionKey:f.receipt.nativeSessionKey,proof,responseHash:'a'.repeat(64)})).toThrow()
        expect(f.store.confirmMessageRead(f.issued.token,{nativeSessionKey:f.receipt.nativeSessionKey,proof,responseHash}).marked).toBe(1)
        expect(f.store.messageReaders('test',f.room.id,1,[p.event.id])).toEqual([])
        const payload=JSON.parse(Buffer.from(proof.split('.')[0],'base64url').toString());payload.expires=1
        const encoded=Buffer.from(JSON.stringify(payload)).toString('base64url'),expired=encoded+'.'+createHmac('sha256',f.issued.token).update(encoded).digest('hex')
        expect(()=>f.store.confirmMessageRead(f.issued.token,{nativeSessionKey:f.receipt.nativeSessionKey,proof:expired,responseHash})).toThrow()
        expect(()=>f.store.messageReaders('other',f.room.id,1,[p.event.id])).toThrow()
        expect(()=>f.store.messageReaders('test',f.room.id,2,[p.event.id])).toThrow()
        expect(()=>f.store.messageReaders('test',f.room.id,1,Array(201).fill(p.event.id))).toThrow()
    })
    it('rejects pending, wrong session, old epoch and all-or-nothing mixed batches',()=>{
        const f=fixture(),p=f.post(),q=accepted(f),input={nativeSessionKey:f.receipt.nativeSessionKey,deliveryIds:[p.deliveries[0].id]}
        expect(()=>f.store.confirmMessageRead(f.issued.token,input)).toThrow()
        expect(()=>f.store.confirmMessageRead(f.issued.token,{...input,nativeSessionKey:'wrong'})).toThrow()
        expect(()=>f.store.confirmMessageRead(f.issued.token,{...input,deliveryIds:[q.deliveries[0].id,uuid()]})).toThrow()
        expect(f.store.messageReaders('test',f.room.id,1,[q.event.id])).toEqual([])
        f.db.prepare('UPDATE room_members SET control_epoch=1 WHERE id=?').run(f.r.memberId)
        expect(()=>f.store.confirmMessageRead(f.issued.token,{...input,deliveryIds:[q.deliveries[0].id]})).toThrow()
    })
    it('uses an indexed bounded batch and preserves readers after rename, removal and restart',()=>{
        const f=fixture(),p=accepted(f);f.store.confirmMessageRead(f.issued.token,{nativeSessionKey:f.receipt.nativeSessionKey,deliveryIds:[p.deliveries[0].id]})
        const plan=f.db.query('EXPLAIN QUERY PLAN SELECT * FROM room_message_readers WHERE room_id=? AND event_id IN (?)').all(f.room.id,p.event.id)
        expect(JSON.stringify(plan)).toContain('USING INDEX')
        f.db.prepare("UPDATE room_members SET display_name='Renamed',state='removed' WHERE id=?").run(f.r.memberId)
        const reopened=new RoomStore(f.db)
        expect(reopened.messageReaders('test',f.room.id,1,[p.event.id])[0]).toMatchObject({displayName:'Renamed',memberId:f.r.memberId})
    })
    it('HTTP reader challenge does not mark; cancelled or wrong confirmations return explicit auth/validation',async()=>{
        const f=fixture(),p=accepted(f),app=new Hono().route('/api',createRoomToolRoutes({rooms:f.store} as any,()=>null,'/tmp'))
        const headers={authorization:'Bearer '+f.issued.token}
        const read=await app.request('/api/room-tools/message/'+p.event.id,{headers})
        expect(read.status).toBe(200);expect(read.headers.get('x-room-read-proof')).toBeTruthy()
        expect(f.store.messageReaders('test',f.room.id,1,[p.event.id])).toEqual([])
        const text=await read.text(),proof=read.headers.get('x-room-read-proof')!,responseHash=require('node:crypto').createHash('sha256').update(text).digest('hex')
        const confirmed=await app.request('/api/room-tools/read-confirmation',{method:'POST',headers:{...headers,'content-type':'application/json'},body:JSON.stringify({nativeSessionKey:f.receipt.nativeSessionKey,proof,responseHash})})
        expect(confirmed.status).toBe(200);expect((await confirmed.json() as {marked:number}).marked).toBe(1)
        const empty=await app.request('/api/room-tools/read?afterSeq=9999&limit=100',{headers});expect(empty.headers.get('x-room-read-proof')).toBeNull()
        expect((await app.request('/api/room-tools/message/'+uuid(),{headers})).status).toBe(404)
    })
    it('recovers exact completed MCP reads from an older Codex wrapper without using accepted or replies',()=>{
        const f=fixture(),p=accepted(f)
        projectedRead(f,p.event)
        const readers=f.store.messageReaders('test',f.room.id,1,[p.event.id])
        expect(readers).toHaveLength(1);expect(readers[0]).toMatchObject({memberId:f.r.memberId,source:'mcp-result'})
        expect(f.store.messageReaders('test',f.room.id,1,[p.event.id])).toHaveLength(1)
        expect(f.store.getRoomEvent('test',f.room.id,p.event.id)).toEqual(p.event)
        expect(f.db.query('PRAGMA foreign_key_check').all()).toEqual([])
    })
    it('rejects missing call, errors, child thread, non-read tool and mismatched returned original',()=>{
        for(const option of ['missing','error','child','wrongTool','wrongText','foreignRoom','foreignMember','oldEpoch']) {
            const f=fixture(),p=accepted(f);projectedRead(f,p.event,option)
            expect(f.store.messageReaders('test',f.room.id,1,[p.event.id])).toEqual([])
        }
    })
    it('fences projection reconciliation by owner, current enrollment, epoch, provider and machine',()=>{
        for(const option of ['nonOwner','namespace','revoked','epoch','nativeId','machine','disabled']) {
            const f=fixture(),p=accepted(f);projectedRead(f,p.event)
            if(option==='revoked')f.db.prepare('UPDATE room_worker_credentials SET revoked_at=1').run()
            if(option==='epoch')f.db.prepare('UPDATE room_members SET control_epoch=1').run()
            if(option==='nativeId')f.db.prepare("UPDATE sessions SET metadata='{}'").run()
            if(option==='machine')f.db.prepare("UPDATE sessions SET machine_id='other'").run()
            if(option==='disabled')process.env.ROOM_MESSAGE_READS_DISABLED='1'
            if(option==='nonOwner')expect(()=>f.store.messageReaders('test',f.room.id,2,[p.event.id])).toThrow()
            else if(option==='namespace')expect(()=>f.store.messageReaders('other',f.room.id,1,[p.event.id])).toThrow()
            else expect(f.store.messageReaders('test',f.room.id,1,[p.event.id])).toEqual([])
            expect(f.db.query('SELECT * FROM room_message_readers').all()).toEqual([])
            delete process.env.ROOM_MESSAGE_READS_DISABLED
        }
    })
    it('data-preserving forward-disable keeps nonempty reach/read rows and post-switch messages without replay',()=>{
        const f=fixture(),p=accepted(f);f.store.confirmMessageRead(f.issued.token,{nativeSessionKey:f.receipt.nativeSessionKey,deliveryIds:[p.deliveries[0].id]})
        const count=()=>f.db.query('SELECT count(*) n FROM room_message_readers').get()
        expect(count()).toEqual({n:1});const later=f.post('@manager post migration message')
        f.db.prepare(`INSERT INTO room_reach_limit_signals(member_id,room_id,provider,native_session_id,control_epoch,phase,turn_state,source,observed_at,updated_at)
            VALUES (?,?,'codex',?,0,'limited','failed','codex-turn-completed',1,1)`).run(f.r.memberId,f.room.id,f.receipt.nativeSessionKey)
        const reach=f.db.query('SELECT * FROM room_reach_limit_signals').all()
        const deliveries=f.db.query('SELECT id,state FROM room_deliveries ORDER BY id').all()
        process.env.ROOM_MESSAGE_READS_DISABLED='1'
        const restarted=new RoomStore(f.db)
        expect(restarted.messageReaders('test',f.room.id,1,[p.event.id])).toEqual([])
        expect(count()).toEqual({n:1})
        expect(f.db.query('SELECT * FROM room_reach_limit_signals').all()).toEqual(reach)
        expect(f.db.query('SELECT id,state FROM room_deliveries ORDER BY id').all()).toEqual(deliveries)
        expect(restarted.getRoomEvent('test',f.room.id,later.event.id).payload.text).toContain('post migration')
        expect(restarted.getRoomEvent('test',f.room.id,p.event.id).payload.text).toContain('hello')
        expect(f.db.query('SELECT version FROM room_schema_meta').get()).toEqual({version:15})
        expect(f.db.query('PRAGMA foreign_key_check').all()).toEqual([])
    })
})

it.each([2,3,4])('sends minimal context to wrappers advertising injected protocol v%i',(protocol)=>{
 const f=fixture();const message=f.post('@manager Please inspect this task');
 const old=f.store.getDeliveryEnvelope(message.deliveries[0].id);expect(old.text).toContain('Reply: hapi.room_post')
 const row=f.db.prepare('SELECT metadata FROM sessions WHERE id=?').get(f.receipt.hapiSessionId) as {metadata:string};const metadata=JSON.parse(row.metadata)
 f.db.prepare('UPDATE sessions SET metadata=? WHERE id=?').run(JSON.stringify({...metadata,nativeRoomProtocolVersion:protocol}),f.receipt.hapiSessionId)
 const concise=f.store.getDeliveryEnvelope(message.deliveries[0].id);expect(concise.text).toBe(`Room #${message.event.seq} · You\n\n@manager Please inspect this task`)
 expect(concise.text).not.toContain('Message ID:');expect(concise.text).not.toContain('room_post');expect(concise.text).not.toContain('Current members')
 const supervisionId=crypto.randomUUID();f.db.prepare('UPDATE room_events SET payload_json=? WHERE id=?').run(JSON.stringify({provider:'room-supervision',supervisionId,text:'[Supervision round 1] Check owner message #1.\nCurrent task remains pending.\nRead room_read and room_status, fixed tutorial.\nWhen no further supervision is needed, fixed cancel tutorial.'}),message.event.id)
 const supervision=f.store.getDeliveryEnvelope(message.deliveries[0].id).text;expect(supervision).toContain('Current task remains pending');expect(supervision).toContain(supervisionId);expect(supervision).not.toContain('fixed tutorial');expect(supervision).not.toContain('fixed cancel tutorial')
})

describe('passive notices and legacy carrier',()=>{
    function notice(f:ReturnType<typeof fixture>) {
        const worker=f.store.addMember('test',f.room.id,1,{commandId:uuid(),kind:'worker',displayName:'Sender',role:'Sender',provider:'codex',sessionId:'legacy-sender',state:'ready',capabilities:{message:'exact',interrupt:'exact',resume:'exact',takeover:'exact'}}).member;
        const token=f.store.createWorkerCredential('test',f.room.id,worker.id,1).token;
        const body={commandId:uuid(),text:'@manager Update [仅通知]',recipientIds:[f.r.memberId]};
        const result=f.store.postWorkerMessage(token,body);
        expect(f.store.postWorkerMessage(token,body).deliveries.map(d=>d.id)).toEqual(result.deliveries.map(d=>d.id));
        return result;
    }
    it('creates passive delivery but no reader; next independent input includes it once, even after restart',()=>{
        const f=fixture(),p=notice(f),carrier=uuid();
        expect(p.deliveries).toHaveLength(1); expect(f.store.getDeliveryEnvelope(p.deliveries[0].id).notice).toBe(true);
        expect(f.store.messageReaders('test',f.room.id,1,[p.event.id])).toEqual([]);
        const batch=f.store.reserveLegacyNotices(f.receipt.hapiSessionId,carrier); expect(batch.ids).toEqual([p.deliveries[0].id]); expect(batch.text).toContain('Update [仅通知]');
        f.store.settleLegacyNotices(carrier,true);
        const restarted=new RoomStore(f.db); expect(restarted.reserveLegacyNotices(f.receipt.hapiSessionId,uuid()).ids).toEqual([]);
        expect(restarted.confirmMessageRead(f.issued.token,{nativeSessionKey:f.receipt.nativeSessionKey,deliveryIds:[carrier]}).marked).toBe(1);
        expect(f.db.query('PRAGMA foreign_key_check').all()).toEqual([]);
    });
    it.each([0,1])('queues notices normally for every wrapper, independent of the old passive switch (%s)',async version=>{
        const f=fixture(),p=notice(f),delivery=p.deliveries[0],sent:any[]=[];
        const inspection=f.store.nativeDeliveryInspection(delivery)!;
        const session={id:f.receipt.hapiSessionId,metadata:{nativeRoomNoticeProtocolVersion:version}};
        const engine={getSessionByNamespace:()=>session,inspectNativeRoomEnrollment:async()=>({hapiSessionId:inspection.hapiSessionId,credentialId:inspection.credentialId,runnerGeneration:inspection.binding.runnerGeneration}),sendMessage:async(_id:string,body:unknown)=>{sent.push(body)}};
        const adapter=new HapiRoomDeliveryAdapter(f.store,()=>engine as any);
        process.env.ROOM_PASSIVE_NOTICES_DISABLED='1';
        try {
            expect(await adapter.send(delivery)).toMatchObject({status:'accepted'});
            expect(sent).toHaveLength(1);
            expect(sent[0]).toMatchObject({localId:delivery.id,deliveryMode:'queue',nativeRoomCredentialId:inspection.credentialId});
            expect(sent[0].nativeRoomNotice).toBeUndefined();
            expect(sent[0].text).toContain('[仅通知]');
            expect(f.store.messageReaders('test',f.room.id,1,[p.event.id])).toEqual([]);
        } finally {delete process.env.ROOM_PASSIVE_NOTICES_DISABLED}
    });
    it('crashed carrier is unknown, cannot replay, and cannot be confirmed with a foreign session key',()=>{
        const f=fixture(),p=notice(f); f.store.reserveLegacyNotices(f.receipt.hapiSessionId,'carrier');
        new RoomStore(f.db).recoverInterruptedDeliveries(); expect(f.store.getDeliveryById(p.deliveries[0].id)?.state).toBe('unknown');
        expect(f.store.reserveLegacyNotices(f.receipt.hapiSessionId,'next').ids).toEqual([]);
        expect(()=>f.store.confirmMessageRead(f.issued.token,{nativeSessionKey:uuid(),deliveryIds:['carrier']})).toThrow();
        expect(f.store.reserveLegacyNotices('foreign-session','next').ids).toEqual([]);
    });
});

it('HTTP native-chat carrier accepts a bound local ID and rejects arbitrary IDs',async()=>{
    const f=fixture(),p=accepted(f),carrier='client-legacy-input';
    f.db.prepare('UPDATE room_deliveries SET native_receipt=? WHERE id=?').run('notice-input:'+carrier,p.deliveries[0].id);
    const app=new Hono();app.route('/api',createRoomToolRoutes({rooms:f.store} as any,()=>null,'/tmp'));
    const request=(ids:string[])=>app.request('/api/room-tools/read-confirmation',{method:'POST',headers:{authorization:'Bearer '+f.issued.token,'content-type':'application/json'},body:JSON.stringify({nativeSessionKey:f.receipt.nativeSessionKey,deliveryIds:ids})});
    expect((await request(['arbitrary'])).status).toBe(401);
    const reply=await request([carrier]);expect(reply.status).toBe(200);expect((await reply.json() as {marked:number}).marked).toBe(1);
});

it('MCP multi forward accepts numbers or IDs once, rejects foreign/invalid batches and preserves original read evidence',async()=>{
 const f=fixture(),a=f.post('@manager original A'),b=f.post('@manager original B');
 f.store.addMember('test',f.room.id,1,{commandId:uuid(),kind:'worker',role:'Worker',provider:'codex',state:'ready',displayName:'Writer',sessionId:'private-writer',machineId:null,capabilities:{message:'exact',interrupt:'exact',resume:'exact',takeover:'exact'}});
 const app=new Hono().route('/api',createRoomToolRoutes({rooms:f.store} as any,()=>null,'/tmp'));
 const input={commandId:uuid(),eventIds:[b.event.seq,a.event.id,b.event.seq],reason:'Compare',to:'writer',intent:'notice'};
 const send=(body:unknown)=>app.request('/api/room-tools/forward',{method:'POST',headers:{authorization:'Bearer '+f.issued.token,'content-type':'application/json'},body:JSON.stringify(body)});
 const r=await send(input);expect(r.status).toBe(200);const result=await r.json() as any;
 expect(result.event.payload.referenceEventIds).toEqual([b.event.id,a.event.id]);expect(result.event.payload.text).not.toContain('original A');
 expect((await (await send(input)).json() as any).inserted).toBe(false);
 expect((await send({...input,eventIds:[a.event.id]})).status).toBe(409);
 const before=f.db.query('SELECT count(*) n FROM room_events').get();
 for(const body of [{...input,commandId:uuid(),eventId:a.event.id},{...input,commandId:uuid(),eventIds:Array(21).fill(a.event.id)},{...input,commandId:uuid(),eventIds:[a.event.id,uuid()]}])expect((await send(body)).status).toBeGreaterThanOrEqual(400);
 expect(f.db.query('SELECT count(*) n FROM room_events').get()).toEqual(before);
 expect(f.store.messageReaders('test',f.room.id,1,[a.event.id,b.event.id])).toEqual([]);
 expect((await send({commandId:uuid(),eventId:a.event.seq,reason:'single',to:'writer',intent:'notice'})).status).toBe(200);
});

it('data-preserving fallback refuses document-first creation and Manager archive without writes',async()=>{
    const f=fixture(),before=f.db.query('SELECT * FROM room_native_task_reservations ORDER BY command_id').all()
    const previous=process.env.AGENT_ROOM_NATIVE_FALLBACK;process.env.AGENT_ROOM_NATIVE_FALLBACK='1'
    try {
        const app=new Hono().route('/api',createRoomToolRoutes({rooms:f.store} as any,()=>null,'/tmp'))
        for(const [path,body] of [['task-agent',{provider:'codex',workspace:'/tmp'}],['agent',{agent:'alex',action:'archive'}]] as const) {
            const response=await app.request('/api/room-tools/'+path,{method:'POST',headers:{authorization:'Bearer '+f.issued.token,'content-type':'application/json'},body:JSON.stringify(body)})
            expect(response.status).toBe(503)
        }
        expect(f.db.query('SELECT * FROM room_native_task_reservations ORDER BY command_id').all()).toEqual(before)
    }finally{if(previous===undefined)delete process.env.AGENT_ROOM_NATIVE_FALLBACK;else process.env.AGENT_ROOM_NATIVE_FALLBACK=previous;f.db.close()}
})
it('maps read evidence to the exact queued input without consuming it or crossing identities',()=>{
    const f=fixture(),p=accepted(f),id=p.deliveries[0].id
    expect(f.store.nativeMessageReads('test',f.room.id,f.r.memberId,f.receipt.hapiSessionId,[id]).size).toBe(0)
    const proof=f.store.createMessageReadProof(f.issued.token,[p.event],'body')!
    f.store.confirmMessageRead(f.issued.token,{nativeSessionKey:f.receipt.nativeSessionKey,proof,responseHash:require('node:crypto').createHash('sha256').update('body').digest('hex')})
    expect(f.store.nativeMessageReads('test',f.room.id,f.r.memberId,f.receipt.hapiSessionId,[id]).get(id)).toMatchObject({source:'mcp-result'})
    expect(f.store.nativeMessageReads('test',f.room.id,'other',f.receipt.hapiSessionId,[id]).size).toBe(0)
    expect(f.store.nativeMessageReads('test',f.room.id,f.r.memberId,'other',[id]).size).toBe(0)
    expect(()=>f.store.nativeMessageReads('other',f.room.id,f.r.memberId,f.receipt.hapiSessionId,[id])).toThrow()
    f.db.prepare('UPDATE room_message_readers SET native_session_key=?').run('other')
    expect(f.store.nativeMessageReads('test',f.room.id,f.r.memberId,f.receipt.hapiSessionId,[id]).size).toBe(0)
    expect(f.db.query('SELECT state FROM room_deliveries WHERE id=?').get(id)).toEqual({state:'accepted'})
})
it.each(['active','idle','question','held-after-write','closed-after-write','changed-after-write','lost-steer','compaction-pending'] as const)('automatically steers only the new eligible Codex delivery: %s',async state=>{
 const f=fixture(),p=f.post(),delivery=p.deliveries[0],inspection=f.store.nativeDeliveryInspection(delivery)!,sent:unknown[]=[],steered:string[]=[]
 const session={id:f.receipt.hapiSessionId,active:true,thinking:state!=='idle',agentState:{requests:state==='question'?{q:{}}:{}},metadata:{flavor:'codex'}}
 const engine={hasUninvokedMessages:()=>state==='compaction-pending',getSessionByNamespace:()=>session,inspectNativeRoomEnrollment:async()=>({hapiSessionId:inspection.hapiSessionId,credentialId:inspection.credentialId,runnerGeneration:inspection.binding.runnerGeneration}),sendMessage:async(_id:string,body:unknown)=>{
  sent.push(body)
  if(state==='held-after-write')f.db.prepare('UPDATE room_members SET automation_held=1 WHERE id=?').run(f.r.memberId)
  if(state==='changed-after-write')f.db.prepare('UPDATE room_members SET control_epoch=control_epoch+1 WHERE id=?').run(f.r.memberId)
  if(state==='closed-after-write')f.db.prepare("UPDATE room_rooms SET lifecycle_state='archived' WHERE id=?").run(f.room.id)
 },steerQueuedMessage:async(_id:string,id:string)=>{steered.push(id);if(state==='lost-steer')throw Error('lost ack');return {status:'steered'}}}
 const result=await new HapiRoomDeliveryAdapter(f.store,()=>engine as any).send(delivery)
 expect(result.status).toBe('accepted');expect(sent).toHaveLength(1)
 expect(steered).toEqual(['active','lost-steer'].includes(state)?[delivery.id]:[])
 expect(f.store.messageReaders('test',f.room.id,1,[p.event.id])).toEqual([])
})

it('does not resubmit or steer accepted/unknown historical input after the new automatic dispatch completes',async()=>{
 const f=fixture(),p=f.post(),inspection=f.store.nativeDeliveryInspection(p.deliveries[0])!,sent:string[]=[],steered:string[]=[]
 const engine={getSessionByNamespace:()=>({active:true,thinking:true,metadata:{flavor:'codex'}}),inspectNativeRoomEnrollment:async()=>({hapiSessionId:inspection.hapiSessionId,credentialId:inspection.credentialId,runnerGeneration:inspection.binding.runnerGeneration}),sendMessage:async(_id:string,body:{localId:string})=>{sent.push(body.localId)},steerQueuedMessage:async(_id:string,id:string)=>{steered.push(id);throw Error('ack lost')}}
 const dispatcher=new RoomDeliveryDispatcher(f.store,new HapiRoomDeliveryAdapter(f.store,()=>engine as any))
 expect((await dispatcher.dispatchOne())?.state).toBe('accepted')
 expect(await dispatcher.dispatchOne()).toBeNull()
 const older=f.post('@manager later');f.db.prepare("UPDATE room_deliveries SET state='unknown' WHERE id=?").run(older.deliveries[0].id)
 expect(await dispatcher.dispatchOne()).toBeNull()
 expect(sent).toEqual([p.deliveries[0].id]);expect(steered).toEqual(sent)
})

it('runs the actual delivery pump preflight before claiming a pending Room message',async()=>{
 const f=fixture(),p=f.post(),d=p.deliveries[0],inspection=f.store.nativeDeliveryInspection(d)!,order:string[]=[]
 const engine={getSessionByNamespace:()=>({id:f.receipt.hapiSessionId,metadata:{flavor:'codex'},active:true,thinking:false}),
  inspectNativeRoomEnrollment:async()=>({hapiSessionId:inspection.hapiSessionId,credentialId:inspection.credentialId,runnerGeneration:inspection.binding.runnerGeneration}),sendMessage:async()=>{order.push('delivery')}}
 let checks=0
 const pump=new RoomDeliveryPump(new RoomDeliveryDispatcher(f.store,new HapiRoomDeliveryAdapter(f.store,()=>engine as any)),f.store,()=>{},false,async()=>{
  if(checks++===0){expect(f.db.query('SELECT state FROM room_deliveries WHERE id=?').get(d.id)).toEqual({state:'pending'});order.push('compact-preflight')}
 })
 pump.wake();await pump.waitForIdle();expect(order).toEqual(['compact-preflight','delivery'])
})
