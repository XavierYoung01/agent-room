import {describe,it,expect} from 'bun:test'
import {NativeRoomContextScheduler} from './nativeContextScheduler'
import type {RoomStore} from './store'
import type {SyncEngine} from '../sync/syncEngine'
function fixture() {
 const ledger=new Map<string,string>(),sent:string[]=[]
 const member={id:'member',sessionId:'session',automationHeld:false,controlEpoch:3}
 const session={active:true,thinking:false,agentState:{requests:{}},metadata:{nativeRoomContext:{nativeSessionId:'thread',usedTokens:80000,windowTokens:100000,measurementId:'one',observedAt:Date.now()}}}
 const reservation={roomId:'room',memberId:'member',state:'active',nativeSessionKey:'thread',hapiSessionId:'session',runnerGeneration:'runner'}
 const snapshot={room:{lifecycleState:'active',ownerUserId:1},members:[member],pendingDeliveries:[] as any[]}
 const store={listManagerRooms:()=>[{namespace:'n',roomId:'room'}],getSnapshot:()=>snapshot,
 nativeOwnerSession:()=>({member,reservation,credentialId:'credential'}),native:{getAgentProfile:()=>({lifecycle:'permanent',revision:1,contextPolicy:{mode:'automatic',triggerPercent:75,reserveTokens:10000}}),listReservations:()=>[reservation],reserveOwnerInput:(_:string,key:string)=>{if(ledger.has(key))return {inserted:false};ledger.set(key,'unknown');return {inserted:true}},acceptOwnerInput:(_:string,key:string)=>ledger.set(key,'accepted')}} as unknown as RoomStore
 const engine={getSessionByNamespace:()=>session,getSession:()=>session,inspectNativeRoomEnrollment:async()=>{},sendMessage:async(_:string,input:any)=>{sent.push(input.text)}} as unknown as SyncEngine
 return {ledger,sent,member,session,snapshot,engine,scheduler:new NativeRoomContextScheduler(store,()=>engine)}
}
describe('native context dispatch',()=>{
 it('uses one exact measurement once and preserves unknown after a lost reply',async()=>{
  const f=fixture();f.engine.sendMessage=async()=>{f.sent.push('/compact');throw Error('lost reply')}
  await f.scheduler.sweep();await f.scheduler.sweep();expect(f.sent).toEqual(['/compact']);expect([...f.ledger.values()]).toEqual(['unknown'])
 })
 it('never compacts while owner holds, native turn runs, approvals wait or delivery settles',async()=>{
  const f=fixture();f.member.automationHeld=true;await f.scheduler.sweep();f.member.automationHeld=false
  f.session.thinking=true;await f.scheduler.sweep();f.session.thinking=false
  f.session.agentState.requests={request:{}};await f.scheduler.sweep();f.session.agentState.requests={}
  f.snapshot.pendingDeliveries=[{memberId:'member',state:'sending'}];await f.scheduler.sweep();f.snapshot.pendingDeliveries=[]
  expect(f.sent).toEqual([]);await f.scheduler.sweep();expect(f.sent).toEqual(['/compact'])
 })
 it('rechecks control after asynchronous identity proof and ignores stale native measurements',async()=>{
  const f=fixture();f.session.metadata.nativeRoomContext.observedAt=0;await f.scheduler.sweep();expect(f.sent).toEqual([])
  f.session.metadata.nativeRoomContext.observedAt=Date.now();f.engine.inspectNativeRoomEnrollment=async()=>{f.member.automationHeld=true;return {} as any}
  await f.scheduler.sweep();expect(f.sent).toEqual([])
 })
})
