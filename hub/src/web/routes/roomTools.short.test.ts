import {describe,it,expect} from 'bun:test'
import {Hono} from 'hono'
import {Store} from '../../store'
import {createRoomToolRoutes} from './roomTools'
const caps={message:'exact',interrupt:'exact',resume:'exact',takeover:'exact'} as const
function fixture(){const store=new Store(':memory:');const room=store.rooms.createRoom('private',1,{commandId:crypto.randomUUID(),name:'Private',directory:'/tmp',arrangement:''}).snapshot.room
 const worker=store.rooms.addMember('private',room.id,1,{commandId:crypto.randomUUID(),kind:'worker',displayName:'Writer',role:'worker',provider:'codex',state:'ready',capabilities:caps,machineId:'fake-private',sessionId:null}).member
 const credential=store.rooms.createWorkerCredential('private',room.id,worker.id,1).token
 const app=new Hono();app.route('/api',createRoomToolRoutes(store,()=>null,'/tmp/unused'))
 return {store,room,worker,credential,app}}
describe('short Room MCP endpoints',()=>{
 it('binds room and author, resolves owner/manager handles and message numbers, and deduplicates a retry',async()=>{
  const f=fixture();try{
   const source=f.store.rooms.postHumanMessage('private',f.room.id,1,{commandId:crypto.randomUUID(),text:'Hello',recipientIds:[]}).event
   const body={commandId:crypto.randomUUID(),to:'owner',replyTo:source.seq,text:'Done [仅通知]'}
   const send=(b:any,token=f.credential)=>f.app.request('/api/room-tools/post-short',{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify(b)})
   const a=await send(body);expect(a.status).toBe(200);const result=await a.json() as {event:{id:string;actor:{id:string};roomId:string;causeEventId:string;payload:{text:string}};deliveries:unknown[]};expect(result.event.actor.id).toBe(f.worker.id);expect(result.event.roomId).toBe(f.room.id);expect(result.event.causeEventId).toBe(source.id);expect(result.event.payload.text).toBe('@owner Done [仅通知]');expect(result.deliveries).toEqual([])
   expect(((await (await send(body)).json()) as typeof result).event.id).toBe(result.event.id)
   const read=await f.app.request('/api/room-tools/message/'+source.seq,{headers:{authorization:'Bearer '+f.credential}});expect(read.status).toBe(200);expect(((await read.json()) as typeof result).event.id).toBe(source.id)
   for(const patch of [{to:'missing'},{to:['owner','owner']},{to:'owner',text:'@manager hidden [需处理]'},{replyTo:999999},{roomId:crypto.randomUUID()}])expect((await send({...body,commandId:crypto.randomUUID(),...patch})).status).toBe(422)
   expect((await send({...body,text:'Different [仅通知]'})).status).toBe(409)
   expect((await send(body,'room_invalid')).status).toBe(401)
  }finally{f.store.close()}
 })
})

it('adds only missing visible recipients, preserving body, aliases and strict routing',async()=>{
 const f=fixture();try{
  const manager=f.store.rooms.getSnapshot('private',f.room.id).members.find(m=>m.kind==='manager')!
  const send=async(to:string|string[],text:string)=>{
   const response=await f.app.request('/api/room-tools/post-short',{method:'POST',headers:{authorization:'Bearer '+f.credential,'content-type':'application/json'},body:JSON.stringify({commandId:crypto.randomUUID(),to,text})})
   return {status:response.status,body:await response.json() as any}
  }
  for(const [to,body,expected] of [
   ['manager','@manager Done [仅通知]','@manager Done [仅通知]'],
   ['manager','@Manager 开始 [仅通知]','@Manager 开始 [仅通知]'],
   ['owner','@房主 Done [仅通知]','@房主 Done [仅通知]'],
   [['owner','manager'],'@manager Done [仅通知]','@owner @manager Done [仅通知]'],
   ['manager','`@manager` is code [仅通知]','@manager `@manager` is code [仅通知]'],
   ['manager','> @manager quoted\nDone [仅通知]','@manager > @manager quoted\nDone [仅通知]'],
   ['manager','@manager @manager deliberate [仅通知]','@manager @manager deliberate [仅通知]'],
  ] as const){const result=await send(to as unknown as string|string[],body);expect(result.status).toBe(200);expect(result.body.event.payload.text).toBe(expected);expect(result.body.event.recipientIds).toEqual((Array.isArray(to)?to.includes('manager'):to==='manager')?[manager.id]:[])}
  expect((await send('owner','@manager unexpected [需处理]')).status).toBe(422)
 }finally{f.store.close()}
})
