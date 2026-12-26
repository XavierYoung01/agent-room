import {describe,it,expect} from 'bun:test'
import {NativeRoomContextScheduler, continuationInput} from './nativeContextScheduler'
import type { Session } from '@hapi/protocol'
import type { RoomContextPolicy } from '@hapi/protocol/roomAgentPolicy'
import type {RoomStore} from './store'
import type {SyncEngine} from '../sync/syncEngine'
function fixture(lifecycle:'permanent'|'task'='permanent') {
 const ledger=new Map<string,string>(),sent:string[]=[]
 const profile:{lifecycle:'permanent'|'task';revision:number;archivedAt:number|null;contextPolicy:RoomContextPolicy}={lifecycle,revision:1,archivedAt:null,contextPolicy:{mode:'automatic',triggerPercent:75,reserveTokens:10000}}
 const member={id:'member',sessionId:'session',automationHeld:false,controlEpoch:3}
 const session={active:true,thinking:false,agentState:{requests:{}},metadata:{nativeRoomContext:{nativeSessionId:'thread',usedTokens:80000,windowTokens:100000,measurementId:'one',observedAt:Date.now()}}}
 const reservation={provider:'codex',roomId:'room',memberId:'member',state:'active',nativeSessionKey:'thread',hapiSessionId:'session',runnerGeneration:'runner'}
 const snapshot={room:{lifecycleState:'active',ownerUserId:1},members:[member],pendingDeliveries:[] as any[]}
 const store={listManagerRooms:()=>[{namespace:'n',roomId:'room'}],getSnapshot:()=>snapshot,
 nativeOwnerSession:()=>({member,reservation,credentialId:'credential'}),native:{hasOwnerInput:(_:string,id:string)=>ledger.has(id),getAgentProfile:()=>structuredClone(profile),listReservations:()=>[reservation],reserveOwnerInput:(_:string,key:string)=>{if(ledger.has(key))return {inserted:false};ledger.set(key,'unknown');return {inserted:true}},acceptOwnerInput:(_:string,key:string)=>ledger.set(key,'accepted')}} as unknown as RoomStore
 const engine={getSessionByNamespace:()=>session,getSession:()=>session,hasUninvokedMessages:()=>false,inspectNativeRoomEnrollment:async()=>({hapiSessionId:'session',credentialId:'credential',runnerGeneration:'runner'}),sendMessage:async(_:string,input:any)=>{sent.push(input.text)}} as unknown as SyncEngine
 return {ledger,sent,profile,member,session,snapshot,engine,scheduler:new NativeRoomContextScheduler(store,()=>engine)}
}
for(const lifecycle of ['permanent','task'] as const)describe(`native ${lifecycle} context dispatch`,()=>{
 it('uses one exact measurement once and preserves unknown after a lost reply',async()=>{
  const f=fixture(lifecycle);f.engine.sendMessage=async()=>{f.sent.push('/compact');throw Error('lost reply')}
  await f.scheduler.sweep();await f.scheduler.sweep();expect(f.sent).toEqual(['/compact']);expect([...f.ledger.values()]).toEqual(['unknown'])
 })
 it('never compacts while native turn runs, approvals wait or delivery settles',async()=>{
  const f=fixture(lifecycle);
  f.session.thinking=true;await f.scheduler.sweep();f.session.thinking=false
  f.session.agentState.requests={request:{}};await f.scheduler.sweep();f.session.agentState.requests={}
  f.snapshot.pendingDeliveries=[{memberId:'member',state:'sending'}];await f.scheduler.sweep();f.snapshot.pendingDeliveries=[{memberId:'member',state:'unknown'}];await f.scheduler.sweep();f.snapshot.pendingDeliveries=[]
  expect(f.sent).toEqual([]);await f.scheduler.sweep();expect(f.sent).toEqual(['/compact'])
 })
 it('rechecks control after asynchronous identity proof and ignores stale native measurements',async()=>{
  const f=fixture(lifecycle);f.session.metadata.nativeRoomContext.observedAt=0;await f.scheduler.sweep();expect(f.sent).toEqual([])
  f.session.metadata.nativeRoomContext.observedAt=Date.now();f.engine.inspectNativeRoomEnrollment=async()=>{f.session.thinking=true;return {hapiSessionId:'session',credentialId:'credential',runnerGeneration:'runner'} as any}
  await f.scheduler.sweep();expect(f.sent).toEqual([])
 })
})

it('skips an archived task Agent even if owner control was later released',async()=>{
 const f=fixture('task');f.profile.archivedAt=Date.now();await f.scheduler.sweep();expect(f.sent).toEqual([])
 f.profile.archivedAt=null;await f.scheduler.sweep();expect(f.sent).toEqual(['/compact'])
})
it('does not use a task policy changed or archived during asynchronous attestation',async()=>{
 for(const change of ['policy','archive','request','disconnect','delivery','room-close']){
  const f=fixture('task');f.engine.inspectNativeRoomEnrollment=async()=>{
   if(change==='policy'){f.profile.contextPolicy={mode:'off'};f.profile.revision++}
   if(change==='archive')f.profile.archivedAt=Date.now()
   if(change==='request')f.session.agentState.requests={newRequest:{}}
   if(change==='disconnect')f.session.active=false
   if(change==='delivery')f.snapshot.pendingDeliveries=[{memberId:'member',state:'unknown'}]
   if(change==='room-close')f.snapshot.room.lifecycleState='closed'
   return {hapiSessionId:'session',credentialId:'credential',runnerGeneration:'runner'} as any
  }
  await f.scheduler.sweep();expect(f.sent).toEqual([]);expect(f.ledger.size).toBe(0)
 }
})

it('maintains an enabled policy in private chat and compacts before undelivered Room input',async()=>{
 const f=fixture();f.member.automationHeld=true;f.snapshot.pendingDeliveries=[{memberId:'member',state:'pending'}]
 await f.scheduler.sweep();expect(f.sent).toEqual(['/compact'])
})
it('blocks on already queued native input before and after attestation',async()=>{
 for(const after of [false,true]){
  const f=fixture();let queued=!after;f.engine.hasUninvokedMessages=()=>queued
  f.engine.inspectNativeRoomEnrollment=async()=>{queued=true;return {hapiSessionId:'session',credentialId:'credential',runnerGeneration:'runner'}}
  await f.scheduler.sweep();expect(f.sent).toEqual([])
 }
})
it('does not dispatch from mismatched attestation or a changed measurement',async()=>{
 for(const change of ['ack','measurement']){
  const f=fixture();f.engine.inspectNativeRoomEnrollment=async()=>{
   if(change==='measurement')f.session.metadata.nativeRoomContext.measurementId='new'
   return {hapiSessionId:'session',credentialId:change==='ack'?'wrong':'credential',runnerGeneration:'runner'}
  }
  await f.scheduler.sweep();expect(f.sent).toEqual([]);expect(f.ledger.size).toBe(0)
 }
})
it('preflight joins an in-flight sweep instead of claiming ahead of its request',async()=>{
 const f=fixture();let release!:()=>void
 f.engine.inspectNativeRoomEnrollment=async()=>{await new Promise<void>(resolve=>{release=resolve});return {hapiSessionId:'session',credentialId:'credential',runnerGeneration:'runner'}}
 const background=f.scheduler.sweep();let preflightDone=false;const preflight=f.scheduler.sweep().then(()=>{preflightDone=true})
 await Promise.resolve();expect(preflightDone).toBe(false);release();await Promise.all([background,preflight]);expect(f.sent).toEqual(['/compact'])
})

it.each(['resume','stop','new input','failed','unconfirmed','completed work'] as const)('handles maintenance receipt and %s',async outcome=>{
    const f=fixture()
    const session=f.session as unknown as Session
    session.id='session'
    session.metadata!.nativeRoomProtocolVersion=7
    const todo = {id:'verify',priority:'medium' as const,content:'Verify remaining work',status:'in_progress' as 'in_progress'|'completed'}
    session.todos=[todo]
    session.todosUpdatedAt=123
    type Message=ReturnType<SyncEngine['getMessagesPage']>['messages'][number]
    const messages:Message[]=[]
    f.engine.getMessagesPage=()=>({messages}) as ReturnType<SyncEngine['getMessagesPage']>
    f.engine.sendMessage=async(_,input)=>{
        f.sent.push(input.text)
        messages.push({id:input.localId!,localId:input.localId!,seq:messages.length+1,createdAt:Date.now(),
            invokedAt:Date.now(),scheduledAt:null,content:{role:'user',content:{type:'text',text:input.text},meta:input}})
    }
    f.session.thinking=true
    await f.scheduler.sweep()
    expect(f.sent).toEqual([])
    f.session.thinking=false
    await f.scheduler.sweep()
    expect(f.sent).toEqual(['/compact'])
    if(outcome!=='unconfirmed')session.metadata!.nativeRoomCompaction={localId:messages[0]!.id,nativeSessionId:'thread',
        state:outcome==='failed'?'failed':'completed',observedAt:Date.now()}
    if(outcome==='stop')f.ledger.set(continuationInput(session)!.id,'unknown')
    if(outcome==='new input')messages.push({...messages[0]!,id:'new',localId:'new',seq:2,content:{role:'user',content:{type:'text',text:'New task'}}})
    if(outcome==='completed work')todo.status='completed'
    await f.scheduler.sweep()
    await f.scheduler.sweep()
    expect(f.sent).toEqual(outcome==='resume'?['/compact',expect.stringContaining('Continue the unfinished task')]:['/compact'])
})
