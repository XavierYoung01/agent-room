import {describe,expect,it} from 'bun:test'
import {Database} from 'bun:sqlite'
import {Hono} from 'hono'
import {RoomStore} from './store'
import {createRoomsRoutes} from '../web/routes/rooms'
import {roomMentionedMembers} from './mentions'

const id=()=>crypto.randomUUID(),fingerprint='a'.repeat(64)
function fixture() {
    const db=new Database(':memory:')
    db.exec("PRAGMA foreign_keys=ON; CREATE TABLE sessions(id TEXT PRIMARY KEY,namespace TEXT,machine_id TEXT,metadata TEXT); CREATE TABLE machines(id TEXT PRIMARY KEY,namespace TEXT,active INTEGER); INSERT INTO machines VALUES ('machine','test',1)")
    const store=new RoomStore(db)
    const room=store.createRoom('test',1,{commandId:id(),name:'Transfer',directory:'/tmp',arrangement:'Work',native:true}).snapshot.room
    const enroll=(role:'manager'|'worker',name:string,temporary=false)=>{
        const input={commandId:id(),role,displayName:name,provider:'codex' as const,workspace:'/tmp',machineId:'machine',contextPolicy:{mode:'off' as const}}
        const r=(temporary?store.native.reserveOwnerTaskAgent('test',room.id,1,{commandId:input.commandId,displayName:name,provider:input.provider,workspace:input.workspace,machineId:input.machineId,objective:'Temporary'}):store.native.reservePermanentAgent('test',room.id,1,input)).reservation
        store.native.markLaunchStarted(room.id,r.commandId)
        const receipt={roomId:room.id,commandId:r.commandId,memberId:r.memberId,launchNonce:r.launchNonce,provider:'codex' as const,
            nativeSessionKey:id(),providerStoreFingerprint:fingerprint,hapiSessionId:id(),machineId:'machine',runnerGeneration:'runner'}
        db.prepare('INSERT INTO sessions VALUES (?,?,?,?)').run(receipt.hapiSessionId,'test','machine',JSON.stringify({startedBy:'runner',machineId:'machine',codexSessionId:receipt.nativeSessionKey,codexStoreFingerprint:fingerprint,capabilities:{concurrentClients:true}}))
        store.native.bindTaskSession('test',receipt)
        const issue=store.prepareNativeTaskEnrollment('test',room.id,r.commandId)
        const member=store.activateNativeTaskEnrollment('test',room.id,r.commandId,issue.credentialId,issue.token,issue.hapiSessionId,'runner')
        return {member,issue,receipt}
    }
    const manager=enroll('manager','Manager'),next=enroll('worker','Robin')
    const request=()=>({commandId:id(),expectedManagerId:store.getSnapshot('test',room.id).room.managerMemberId,
        expectedRosterVersion:store.getSnapshot('test',room.id).room.rosterVersion,memberId:next.member.id,expectedControlEpoch:next.member.controlEpoch})
    const fixed=()=>db.prepare('SELECT id,session_id,machine_id,provider,control_epoch,automation_held FROM room_members ORDER BY id').all()
    const stop=(memberId:string)=>{
        const commandId=id(),epoch=store.getSnapshot('test',room.id).members.find(m=>m.id===memberId)!.controlEpoch
        store.native.reserveMemberStop('test',room.id,1,memberId,{commandId,expectedControlEpoch:epoch,action:'stop'})
        expect(store.native.beginMemberStop(room.id,commandId)).toBe(true)
        store.native.finishMemberStop(room.id,commandId,'stopped')
        return epoch+1
    }
    return {db,store,room,manager,next,enroll,request,fixed,stop}
}

describe('owner transfers Manager to an existing standing Agent',()=>{
    it('atomically changes authority, @manager and default recipients while preserving native identities and old queues',()=>{
        const f=fixture()
        try {
            const oldMessage=f.store.postHumanMessage('test',f.room.id,1,{commandId:id(),text:'Existing request',recipientIds:[]})
            const before=f.fixed(),delivery=f.store.listDeliveriesForEvent(oldMessage.event.id)
            const input=f.request(),result=f.store.transferManager('test',f.room.id,1,input)
            expect(result.snapshot.room.managerMemberId).toBe(f.next.member.id)
            expect(result.snapshot.members.find(m=>m.id===f.manager.member.id)).toMatchObject({kind:'worker',displayName:'Previous Manager'})
            expect(f.fixed()).toEqual(before)
            expect(f.store.listDeliveriesForEvent(oldMessage.event.id)).toEqual(delivery)
            expect(()=>f.store.nativeManagerContext(f.manager.issue.token)).toThrow('Only the enrolled native Manager')
            expect(f.store.readForWorker(f.manager.issue.token,0,100).snapshot.room.managerMemberId).toBe(f.next.member.id)
            expect(f.store.nativeManagerContext(f.next.issue.token).memberId).toBe(f.next.member.id)
            const delegated={commandId:id(),provider:'codex' as const,workspace:'/tmp',objective:'Read the brief',expectedOutput:'Report',maxTokens:100}
            expect(f.store.native.reserveTaskAgent('test',f.room.id,f.next.issue.credentialId,delegated,'available').inserted).toBe(true)
            expect(()=>f.store.native.reserveTaskAgent('test',f.room.id,f.manager.issue.credentialId,{...delegated,commandId:id()},'available')).toThrow('Manager')
            expect(f.store.messageRecipients('test',f.room.id,1).memberIds).toEqual([f.next.member.id])
            const post=f.store.postHumanMessage('test',f.room.id,1,{commandId:id(),text:'New request',recipientIds:[]})
            expect(post.deliveries.map(d=>d.memberId)).toEqual([f.next.member.id])
            expect(post.event.payload.text).toContain('@manager')
            for(const handle of ['@manager','@robin'])expect(roomMentionedMembers(handle,result.snapshot.members).map(m=>m.id)).toEqual([f.next.member.id])
            expect(f.store.getDeliveryEnvelope(post.deliveries[0]!.id).text).toContain('[Room role: Manager]')
            expect(f.store.listDeliveriesForEvent(result.event.id)).toHaveLength(2)
            expect(f.store.transferManager('test',f.room.id,1,input).inserted).toBe(false)
            expect(f.store.listDeliveriesForEvent(result.event.id)).toHaveLength(2)
            expect(f.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
        }finally{f.db.close()}
    })
    it('does not need the outgoing Manager online or a new inference turn',()=>{
        const f=fixture();try{f.stop(f.manager.member.id);expect(f.store.transferManager('test',f.room.id,1,f.request()).snapshot.room.managerMemberId).toBe(f.next.member.id)}finally{f.db.close()}
    })
    it('keeps unknown deliveries unchanged, preserves explicit other recipients and cancels the old supervision',()=>{
        const f=fixture();try{
            const other=f.enroll('worker','Avery')
            f.store.updateRoomSettings('test',f.room.id,1,{commandId:id(),expectedRevision:f.store.roomSettings('test',f.room.id,1).revision,autoSupervision:true})
            const posted=f.store.postHumanMessage('test',f.room.id,1,{commandId:id(),text:'Request',recipientIds:[]})
            f.db.prepare("UPDATE room_deliveries SET state='unknown',native_receipt='uncertain-provider-receipt' WHERE event_id=?").run(posted.event.id)
            const unknown=f.store.listDeliveriesForEvent(posted.event.id)
            expect(f.db.prepare("SELECT count(*) count FROM room_manager_supervisions WHERE state='active'").get()).toEqual({count:1})
            f.store.updateMessageRecipients('test',f.room.id,1,{commandId:id(),expectedRevision:0,memberIds:[f.manager.member.id,other.member.id]})
            f.store.transferManager('test',f.room.id,1,f.request())
            expect(f.store.listDeliveriesForEvent(posted.event.id)).toEqual(unknown)
            expect(f.store.messageRecipients('test',f.room.id,1).memberIds).toEqual([f.next.member.id,other.member.id])
            expect(f.db.prepare("SELECT count(*) count FROM room_manager_supervisions WHERE state='active'").get()).toEqual({count:0})
        }finally{f.db.close()}
    })
    it('preserves private control and updates the new lease without granting the old Manager authority',()=>{
        const f=fixture();try{
            f.store.setNativeOwnerControl('test',f.room.id,1,f.next.member.id,0,true)
            const before=f.fixed();f.store.transferManager('test',f.room.id,1,f.request())
            expect(f.fixed()).toEqual(before)
            expect(f.store.nativeManagerContext(f.next.issue.token).memberId).toBe(f.next.member.id)
            expect(f.db.prepare('SELECT member_id,state FROM room_native_manager_leases').get()).toEqual({member_id:f.next.member.id,state:'held'})
        }finally{f.db.close()}
    })
    it('resumes each Agent in its current role, not the role from its old launch',()=>{
        const f=fixture();try{
            f.store.transferManager('test',f.room.id,1,f.request())
            for(const [agent,role] of [[f.manager,'worker'],[f.next,'manager']] as const){
                const epoch=f.stop(agent.member.id)
                const resumed=f.store.native.reservePermanentResume('test',f.room.id,1,agent.member.id,id(),epoch).reservation
                expect(resumed.agentRole).toBe(role);expect(resumed.resume?.nativeSessionId).toBe(agent.receipt.nativeSessionKey)
                f.store.native.markLaunchStarted(f.room.id,resumed.commandId)
                const receipt={...agent.receipt,commandId:resumed.commandId,launchNonce:resumed.launchNonce,runnerGeneration:'runner-2'}
                f.store.native.bindTaskSession('test',receipt)
                const issue=f.store.prepareNativeTaskEnrollment('test',f.room.id,resumed.commandId)
                const restored=f.store.activateNativeTaskEnrollment('test',f.room.id,resumed.commandId,issue.credentialId,issue.token,issue.hapiSessionId,'runner-2')
                expect(restored.kind).toBe(role)
                if(role==='manager')expect(f.store.nativeManagerContext(issue.token).memberId).toBe(agent.member.id)
                else expect(()=>f.store.nativeManagerContext(issue.token)).toThrow('Manager')
            }
        }finally{f.db.close()}
    })
    it('rejects another owner, namespace, temporary or archived Agent, stale roster/control, self and changed command',()=>{
        const f=fixture();try{
            expect(()=>f.store.transferManager('test',f.room.id,2,f.request())).toThrow('owner')
            expect(()=>f.store.transferManager('foreign',f.room.id,1,f.request())).toThrow('not found')
            const temp=f.enroll('worker','Temp',true)
            expect(()=>f.store.transferManager('test',f.room.id,1,{...f.request(),memberId:temp.member.id})).toThrow('standing')
            expect(()=>f.store.transferManager('test',f.room.id,1,{...f.request(),memberId:f.manager.member.id})).toThrow('standing')
            expect(()=>f.store.transferManager('test',f.room.id,1,{...f.request(),expectedRosterVersion:1})).toThrow('changed')
            expect(()=>f.store.transferManager('test',f.room.id,1,{...f.request(),expectedControlEpoch:3})).toThrow('not connected')
            f.db.prepare('UPDATE room_native_agent_profiles SET archived_at=1 WHERE member_id=?').run(f.next.member.id)
            expect(()=>f.store.transferManager('test',f.room.id,1,f.request())).toThrow('standing')
            f.db.prepare('UPDATE room_native_agent_profiles SET archived_at=NULL WHERE member_id=?').run(f.next.member.id)
            const input=f.request();f.store.transferManager('test',f.room.id,1,input)
            expect(()=>f.store.transferManager('test',f.room.id,1,{...input,memberId:f.manager.member.id})).toThrow('different request')
        }finally{f.db.close()}
    })
    it('enforces the HTTP owner, origin and request contract and broadcasts only a new transfer',async()=>{
        const f=fixture();try{
            let userId=1,namespace='test',broadcasts=0,wakes=0
            const app=new Hono<any>();app.use('*',async(c,next)=>{c.set('userId',userId);c.set('namespace',namespace);await next()})
            app.route('/api',createRoomsRoutes({rooms:f.store} as never,()=>({broadcast:()=>broadcasts++}) as never,undefined,undefined,()=>null,()=>{wakes++}))
            const input=f.request(),post=(body:unknown=input,origin='http://localhost')=>app.request(`http://localhost/api/rooms/${f.room.id}/manager`,{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body:JSON.stringify(body)})
            expect((await post(input,'https://foreign')).status).toBe(403)
            userId=2;expect((await post()).status).toBe(403)
            userId=1;namespace='foreign';expect((await post()).status).toBe(404)
            namespace='test';expect((await post({...input,memberId:'invalid'})).status).toBe(400)
            expect((await post()).status).toBe(200);expect((await post()).status).toBe(200)
            expect(broadcasts).toBe(1);expect(wakes).toBe(1)
        }finally{f.db.close()}
    })
})
