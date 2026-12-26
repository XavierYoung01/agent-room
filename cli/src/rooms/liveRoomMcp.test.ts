import {afterEach,describe,it,expect} from 'vitest'
import {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js'
import {Client} from '@modelcontextprotocol/sdk/client/index.js'
import {InMemoryTransport} from '@modelcontextprotocol/sdk/inMemory.js'
import {ToolListChangedNotificationSchema} from '@modelcontextprotocol/sdk/types.js'
import {createHash} from 'node:crypto'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {registerLiveRoomMcpTools} from './liveRoomMcp'
import {RoomMcpOperations} from './mcpOperations'
import {roomToolDefinitions} from '@hapi/protocol/roomToolCatalog'
const cleanups:Array<()=>Promise<void>>=[]
afterEach(async()=>{for(const cleanup of cleanups.splice(0))await cleanup()})
async function fixture() {
 const dir=mkdtempSync(join(tmpdir(),'live-room-tools-')),server=new McpServer({name:'live-room',version:'1'}),client=new Client({name:'fixture',version:'1'})
 let credential:string|null='room_fixture',actions=['archive'],available=true,deny=false,lose=false,notifications=0
 let tools:any[]=[],calls:any[]=[],proofs:any[]=[]
 const fetcher=async(input:string,init?:RequestInit)=>{
  if(String(input).endsWith('/catalog')) {
   if(deny)return new Response('{}',{status:401})
   if(!available)throw Error('unavailable')
   const entries=[{name:'room_agent',title:'Agent',description:'Current schema',annotations:{readOnlyHint:false},inputSchema:{type:'object',properties:{agent:{type:'string'},action:{type:'string',enum:actions},retry:{type:'string'}},required:['agent','action'],additionalProperties:false}},...tools]
   return Response.json({protocol:1,revision:createHash('sha256').update(JSON.stringify(entries)).digest('hex'),tools:entries})
  }
  const body=JSON.parse(String(init?.body));calls.push(body)
  if(lose){lose=false;throw Error('lost after commit')}
  return Response.json({content:[{type:'text',text:'{"accepted":true}'}]},{headers:{'x-room-read-proof':'fixture-proof'}})
 }
 const live=await registerLiveRoomMcpTools(server,'http://private',()=>credential,{fetcher,journalPath:join(dir,'ops.json'),onReadResponse:(...args)=>proofs.push(args),intervalMs:60000})
 const [a,b]=InMemoryTransport.createLinkedPair();client.setNotificationHandler(ToolListChangedNotificationSchema,async()=>{notifications++})
 await Promise.all([server.connect(a),client.connect(b)])
 cleanups.push(async()=>{await client.close();await server.close();rmSync(dir,{recursive:true,force:true})})
 return {journalPath:join(dir,'ops.json'),client,server,live,calls,proofs,notifications:()=>notifications,actions:(x:string[])=>actions=x,tools:(x:any[])=>tools=x,offline:()=>available=false,deny:()=>deny=true,restore:()=>deny=false,credential:(x:string|null)=>credential=x,lose:()=>lose=true}
}
describe('independent Room tool service',()=>{
 it('changes a loaded schema, adds/removes tools and notifies without restarting the MCP connection',async()=>{
  const f=await fixture();await f.client.listTools();expect((await f.client.callTool({name:'room_agent',arguments:{agent:'alex',action:'delete'}})).isError).toBe(true);expect(f.calls).toHaveLength(0)
  f.actions(['archive','delete']);f.tools([{name:'room_new_read',title:'Read',description:'New read',annotations:{readOnlyHint:true},inputSchema:{type:'object',properties:{}}}]);await f.live.refresh();await new Promise(r=>setTimeout(r,5))
  expect(f.notifications()).toBeGreaterThan(0);expect((await f.client.listTools()).tools.some(t=>t.name==='room_new_read')).toBe(true)
  expect((await f.client.callTool({name:'room_agent',arguments:{agent:'alex',action:'delete'}})).isError).toBeFalsy();expect(f.calls[0].arguments.action).toBe('delete')
  f.tools([]);await f.live.refresh();expect((await f.client.listTools()).tools.some(t=>t.name==='room_new_read')).toBe(false)
 })
 it('keeps last definitions on outage, removes authorization on denial, and reacquires on recovery',async()=>{
  const f=await fixture();const revision=f.live.revision();f.offline();await f.live.refresh();expect(f.live.revision()).toBe(revision);expect((await f.client.listTools()).tools.some(t=>t.name==='room_agent')).toBe(true)
  f.deny();await f.live.refresh();expect((await f.client.listTools()).tools.some(t=>t.name==='room_agent')).toBe(false)
  f.credential(null);expect((await f.client.callTool({name:'room_operations',arguments:{}})).isError).toBe(true)
 })
 it('never repeats an uncertain write as a fresh operation and retains its command on explicit retry',async()=>{
  const f=await fixture();f.lose();const args={agent:'alex',action:'archive'}
  expect((await f.client.callTool({name:'room_agent',arguments:args})).isError).toBe(true)
  expect((await f.client.callTool({name:'room_agent',arguments:args})).isError).toBe(true);expect(f.calls).toHaveLength(1)
  const result=await f.client.callTool({name:'room_operations',arguments:{}});const retry=JSON.parse((result.content as any)[0].text)[0].retry
  expect((await f.client.callTool({name:'room_agent',arguments:{...args,retry}})).isError).toBeFalsy();expect(f.calls).toHaveLength(2);expect(f.calls[1].arguments.commandId).toBe(f.calls[0].arguments.commandId)
  expect(f.proofs[0]).toEqual(['{"accepted":true}','fixture-proof'])
 })
})

it('retains a legacy pending write fence and cached text across the tool-service migration',async()=>{
 const f=await fixture(),journal=new RoomMcpOperations(f.journalPath),args={agent:'alex',action:'archive'}
 const old=journal.begin('/api/room-tools/agent',args,'room_fixture')
 expect((await f.client.callTool({name:'room_agent',arguments:args})).isError).toBe(true);expect(f.calls).toHaveLength(0)
 journal.settle(old.commandId,'legacy completed result',false)
 const result=await f.client.callTool({name:'room_agent',arguments:{...args,retry:old.retry}})
 expect((result.content as any)[0].text).toBe('legacy completed result');expect(f.calls).toHaveLength(0)
})

it('uses stable discovery/invoke contracts when the native client retains the original action enum',async()=>{
 const f=await fixture();const nativeSchema=(await f.client.listTools()).tools.find(t=>t.name==='room_agent')!.inputSchema
 f.actions(['archive','delete'])
 const catalog=await f.client.callTool({name:'room_tools',arguments:{}})
 expect(JSON.stringify(catalog)).toContain('delete');expect(JSON.stringify(nativeSchema)).not.toContain('delete')
 expect((await f.client.callTool({name:'room_invoke',arguments:{name:'room_agent',arguments:{agent:'alex',action:'delete'}}})).isError).toBeFalsy()
 expect(f.calls[0].arguments.action).toBe('delete');expect(f.calls[0].arguments.commandId).toBeTruthy()
 const count=f.calls.length;expect((await f.client.callTool({name:'room_invoke',arguments:{name:'room_invoke',arguments:{}}})).isError).toBe(true);expect(f.calls).toHaveLength(count)
})

it('lets room_create_agent carry model and effort, offers room_models, and refuses unknown arguments before and after a catalog refresh (T-189)',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'live-room-models-')),server=new McpServer({name:'live-room',version:'1'}),client=new Client({name:'fixture',version:'1'})
 const calls:any[]=[];let extra=false
 const fetcher=async(input:string,init?:RequestInit)=>{
  if(String(input).endsWith('/catalog')) {
   const tools=[...roomToolDefinitions(true),...(extra?[{name:'room_extra_read',title:'Extra',description:'Extra',annotations:{readOnlyHint:true},inputSchema:{type:'object',properties:{}}}]:[])]
   return Response.json({protocol:1,revision:createHash('sha256').update(JSON.stringify(tools)).digest('hex'),tools})
  }
  calls.push(JSON.parse(String(init?.body)));return Response.json({content:[{type:'text',text:'{"ok":true}'}]})
 }
 const live=await registerLiveRoomMcpTools(server,'http://private',()=>'room_fixture',{fetcher,journalPath:join(dir,'ops.json'),intervalMs:60000})
 const [a,b]=InMemoryTransport.createLinkedPair();await Promise.all([server.connect(a),client.connect(b)])
 cleanups.push(async()=>{await client.close();await server.close();rmSync(dir,{recursive:true,force:true})})
 const create=(args:Record<string,unknown>)=>client.callTool({name:'room_create_agent',arguments:args}).then(result=>result.isError?'error':'ok',()=>'error')
 expect((await client.listTools()).tools.some(tool=>tool.name==='room_models')).toBe(true)
 expect(await create({provider:'claude',workspace:'/tmp',model:'opus',effort:'max'})).toBe('ok')
 expect(calls.at(-1).arguments).toMatchObject({model:'opus',effort:'max'})
 const sent=calls.length
 expect(await create({provider:'claude',workspace:'/tmp',reasoningEffort:'high'})).toBe('error');expect(calls).toHaveLength(sent)
 extra=true;await live.refresh()
 expect((await client.listTools()).tools.some(tool=>tool.name==='room_extra_read')).toBe(true)
 expect(await create({provider:'claude',workspace:'/tmp',reasoningEffort:'high'})).toBe('error');expect(calls).toHaveLength(sent)
 expect(await create({provider:'codex',workspace:'/tmp',model:'gpt-6-sol'})).toBe('ok')
 // read-only room_models is strict too, and forwards its query arguments
 expect(await client.callTool({name:'room_models',arguments:{provider:'codex'}}).then(result=>result.isError?'error':'ok',()=>'error')).toBe('ok')
 expect(calls.at(-1)).toMatchObject({name:'room_models',arguments:{provider:'codex'}})
 expect(await client.callTool({name:'room_models',arguments:{model:'x'}}).then(result=>result.isError?'error':'ok',()=>'error')).toBe('error')
})
