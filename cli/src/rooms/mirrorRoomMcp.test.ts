import {it,expect} from 'vitest'
import {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js'
import {Client} from '@modelcontextprotocol/sdk/client/index.js'
import {InMemoryTransport} from '@modelcontextprotocol/sdk/inMemory.js'
import {ToolListChangedNotificationSchema} from '@modelcontextprotocol/sdk/types.js'
import {z} from 'zod'
import {mirrorRoomMcpTools} from './mirrorRoomMcp'
import {registerLiveRoomMcpTools} from './liveRoomMcp'
import Ajv from 'ajv'

it('lists the complete bootstrap Room catalog through both MCP hops without a Hub catalog response',async()=>{
 const source=new McpServer({name:'complete-source',version:'1'}),proxy=new McpServer({name:'complete-proxy',version:'1'})
 const upstream=new Client({name:'upstream',version:'1'}),downstream=new Client({name:'downstream',version:'1'})
 const [a,b]=InMemoryTransport.createLinkedPair(),[c,d]=InMemoryTransport.createLinkedPair()
 try{
  await registerLiveRoomMcpTools(source,'http://unavailable',()=>null,{fetcher:async()=>{throw Error('offline')}})
  await Promise.all([source.connect(a),upstream.connect(b)])
  const original=await upstream.listTools()
  expect(original.tools.some(tool=>tool.name==='room_invoke')).toBe(true)
  await mirrorRoomMcpTools(proxy,upstream)
  await Promise.all([proxy.connect(c),downstream.connect(d)])
  const mirrored=await downstream.listTools()
  expect(mirrored.tools.map(tool=>tool.name)).toEqual(original.tools.map(tool=>tool.name))
  const ajv=new Ajv({strict:false,validateFormats:false})
  for(const tool of original.tools){
   const copy=mirrored.tools.find(entry=>entry.name===tool.name)!
   expect(copy.annotations).toEqual(tool.annotations)
   const validate=ajv.compile(tool.inputSchema),validateCopy=ajv.compile(copy.inputSchema)
   for(const args of [{},{to:'owner',text:'Hello'},{name:'room_agent',arguments:{agent:'alex',action:'delete'}},
    {agent:'alex',action:'delete',commandId:'not-a-uuid'},{agent:'alex',action:'delete',commandId:'4275ad49-b002-4c4c-ad36-9b2a783ec3e3'}]){
    expect(validateCopy(args),tool.name).toBe(validate(args))
   }
  }
  expect((await downstream.callTool({name:'room_post',arguments:{}})).isError).toBe(true)
 }finally{await downstream.close();await proxy.close();await upstream.close();await source.close()}
})
it('propagates live schema and tool changes through the Codex/Pi bridge without restarting it',async()=>{
 const source=new McpServer({name:'source',version:'1'}),proxy=new McpServer({name:'proxy',version:'1'})
 const upstream=new Client({name:'upstream',version:'1'}),downstream=new Client({name:'downstream',version:'1'})
 const registered=source.registerTool<any,any>('room_agent',{inputSchema:z.object({action:z.enum(['archive'])})},async(args:any)=>({content:[{type:'text' as const,text:args.action}]}))
 const [a,b]=InMemoryTransport.createLinkedPair(),[c,d]=InMemoryTransport.createLinkedPair()
 try{
  await Promise.all([source.connect(a),upstream.connect(b)]);await mirrorRoomMcpTools(proxy,upstream)
  let notifications=0;downstream.setNotificationHandler(ToolListChangedNotificationSchema,async()=>{notifications++})
  await Promise.all([proxy.connect(c),downstream.connect(d)]);await downstream.listTools()
  expect((await downstream.callTool({name:'room_agent',arguments:{action:'delete'}})).isError).toBe(true)
  registered.update({paramsSchema:{action:z.enum(['archive','delete'])} as any})
  for(let i=0;i<100&&notifications===0;i++)await new Promise(r=>setTimeout(r,5))
  expect(notifications).toBeGreaterThan(0);await downstream.listTools()
  const result=await downstream.callTool({name:'room_agent',arguments:{action:'delete'}});expect(result.isError).toBeFalsy();expect((result.content as any)[0].text).toBe('delete')
  registered.remove()
  for(let i=0;i<100&&(await downstream.listTools()).tools.length;i++)await new Promise(r=>setTimeout(r,5))
  expect((await downstream.listTools()).tools).toHaveLength(0)
 }finally{await downstream.close();await proxy.close();await source.close()}
})
