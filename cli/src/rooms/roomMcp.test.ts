import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { createRoomMcpServer, fetchRoomImageCapability, fetchRoomImageMcp, registerRoomMcpTools } from './roomMcp'

describe('room_image MCP result', () => {
    const bytes = Buffer.from('fixture-image-bytes')
    const hash = createHash('sha256').update(bytes).digest('hex')
    const args = { roomId: '11111111-1111-4111-8111-111111111111', imageId: '22222222-2222-4222-8222-222222222222' }
    it('returns image content to the model without a path or base64 in text', async () => {
        const result = await fetchRoomImageMcp('http://127.0.0.1:3900', 'room_fixture', args, (async (url, init) => {
            expect(String(url)).toContain(args.imageId)
            expect((init?.headers as Record<string, string>).authorization).toBe('Bearer room_fixture')
            return new Response(bytes, { headers: { 'content-type': 'image/png', 'x-room-image-sha256': hash,
                'x-room-image-width': '2', 'x-room-image-height': '3' } })
        }))
        expect(result.isError).toBeUndefined()
        expect(result.content[1]).toEqual({ type: 'image', mimeType: 'image/png', data: bytes.toString('base64') })
        expect(JSON.stringify(result.content[0])).not.toContain(bytes.toString('base64'))
        expect(JSON.stringify(result.content[0])).not.toContain('/private/')
    })
    it('fails closed if the transferred bytes do not match the server hash', async () => {
        const result = await fetchRoomImageMcp('http://127.0.0.1:3900', 'room_fixture', args, (async () =>
            new Response(bytes, { headers: { 'content-type': 'image/png', 'x-room-image-sha256': 'f'.repeat(64) } })))
        expect(result.isError).toBe(true)
        expect(result.content.some(item => item.type === 'image')).toBe(false)
    })
})

describe('room_image tool registration', () => {
    const url = 'http://127.0.0.1:3900'
    it('fails closed when capability lookup is denied or unavailable', async () => {
        expect(await fetchRoomImageCapability(url, 'room_worker', async () => new Response('{"roomImage":false}'))).toBe(false)
        expect(await fetchRoomImageCapability(url, 'room_worker', async () => new Response('{}', { status: 403 }))).toBe(false)
        expect(await fetchRoomImageCapability(url, 'room_worker', async () => { throw new Error('offline') })).toBe(false)
        expect(await fetchRoomImageCapability(url, 'room_manager', async (_url, init) => {
            expect((init?.headers as Record<string, string>).authorization).toBe('Bearer room_manager')
            return Response.json({ roomImage: true })
        })).toBe(true)
    })
    it.each([[false, false], [true, true]])('lists room_image only when the Hub authorizes the current Manager (%s)', async (allowed, expected) => {
        const server = createRoomMcpServer(url, 'room_fixture', allowed)
        const client = new Client({ name: 'room-test', version: '1.0.0' })
        const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair()
        try {
            await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])
            const tools = await client.listTools()
            expect(tools.tools.some(tool => tool.name === 'room_image')).toBe(expected)
            expect(tools.tools.some(tool => tool.name === 'room_read')).toBe(true)
        } finally { await client.close(); await server.close() }
    })
})

describe('native session-bound Room tools', () => {
    it('exposes document-first creation and lifecycle without task bookkeeping tools', async () => {
        const seen:Record<string,unknown>[]=[]
        const server=createRoomMcpServer('http://private','room_fixture',false,async(_url,init)=>{
            seen.push(JSON.parse(String(init?.body)));return Response.json({member:{handle:'alex'}})
        })
        const client=new Client({name:'document-test',version:'1'});const [a,b]=InMemoryTransport.createLinkedPair()
        try {
            await Promise.all([server.connect(a),client.connect(b)])
            const tools=(await client.listTools()).tools
            for (const retired of ['room_task','room_task_close','room_complete','room_artifact'])
                expect(tools.some(tool=>tool.name===retired)).toBe(false)
            const create=tools.find(tool=>tool.name==='room_create_agent')!
            expect(create.inputSchema.properties).not.toHaveProperty('assignmentId')
            expect((await client.callTool({name:'room_create_agent',arguments:{provider:'codex',workspace:'/tmp',displayName:'Alex'}})).isError).toBeFalsy()
            expect((await client.callTool({name:'room_agent',arguments:{agent:'alex',action:'archive'}})).isError).toBeFalsy()
            expect(seen[0]).not.toHaveProperty('assignmentId');expect(seen[1]).toMatchObject({agent:'alex',action:'archive'})
            expect((await client.callTool({name:'room_agent',arguments:{agent:'alex',action:'restore'}})).isError).toBeFalsy()
            expect(seen[2]).toMatchObject({agent:'alex',action:'restore'})
            expect((await client.callTool({name:'room_agent',arguments:{agent:'alex',action:'delete'}})).isError).toBeFalsy()
            expect(seen.pop()).toMatchObject({agent:'alex',action:'delete'})
            const compatible='ROOM_AGENT_V1 {\"action\":\"restore\",\"agent\":\"alex\"}'
            expect((await client.callTool({name:'room_post',arguments:{text:compatible}})).isError).toBeFalsy()
            expect(seen[3]).toMatchObject({text:compatible})
            expect(tools.find(tool=>tool.name==='room_agent')?.description).not.toContain('Only the owner can restore')
        } finally {await client.close();await server.close()}
    })
    it('returns no Room data before enrollment and uses only the latest in-memory credential', async () => {
        const server = new McpServer({ name: 'hapi-native-room', version: '1.0.0' })
        const client = new Client({ name: 'room-test', version: '1.0.0' })
        const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair()
        let credential: string | null = null
        const seen: string[] = []
        registerRoomMcpTools(server, 'http://127.0.0.1:3900', () => credential, false,
            async (_url, init) => {
                seen.push((init?.headers as Record<string, string>).authorization)
                return Response.json({ room: 'only-this-room' })
            })
        try {
            await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])
            const pending = await client.callTool({ name: 'room_read', arguments: { afterSeq: 0, limit: 1 } })
            expect(pending.isError).toBe(true)
            expect(seen).toEqual([])
            credential = 'room_first'
            const active = await client.callTool({ name: 'room_read', arguments: { afterSeq: 0, limit: 1 } })
            expect(active.isError).toBeFalsy()
            credential = 'room_rotated'
            await client.callTool({ name: 'room_read', arguments: { afterSeq: 0, limit: 1 } })
            expect(seen).toEqual(['Bearer room_first', 'Bearer room_rotated'])
        } finally { await client.close(); await server.close() }
    })
})

describe('short Room writes and recovery',()=>{
    it('retains operation identity across MCP restarts and explicit retries without duplicate HTTP calls',async()=>{
        const dir=mkdtempSync(join(tmpdir(),'room-mcp-write-')),seen:Array<Record<string,unknown>>=[]
        let loseResponse=true
        const fetcher=async(_url:string,init?:RequestInit)=>{const body=JSON.parse(String(init?.body));seen.push(body);if(loseResponse){loseResponse=false;throw Error('Response lost after server commit')}return Response.json({event:{id:'retained-event'}})}
        async function open(){const server=new McpServer({name:'private',version:'1'}),client=new Client({name:'private-client',version:'1'});const [a,b]=InMemoryTransport.createLinkedPair();registerRoomMcpTools(server,'http://private',()=> 'room_fixture',false,fetcher,undefined,join(dir,'ops.json'));await Promise.all([server.connect(a),client.connect(b)]);return {server,client}}
        let pair=await open()
        const args={to:'owner',replyTo:36,text:'Done [仅通知]'}
        try{
            expect((await pair.client.callTool({name:'room_post',arguments:args})).isError).toBe(true)
            await pair.client.close();await pair.server.close();pair=await open()
            const list=await pair.client.callTool({name:'room_operations',arguments:{}})
            const retry=JSON.parse((list.content as Array<{text:string}>)[0].text)[0].retry
            expect((await pair.client.callTool({name:'room_post',arguments:args})).isError).toBe(true);expect(seen).toHaveLength(1)
            expect((await pair.client.callTool({name:'room_post',arguments:{...args,retry}})).isError).toBeFalsy();expect(seen[1].commandId).toBe(seen[0].commandId)
            await pair.client.callTool({name:'room_post',arguments:{...args,retry}});expect(seen).toHaveLength(2)
            await pair.client.callTool({name:'room_post',arguments:args});expect(seen).toHaveLength(3);expect(seen[2].commandId).not.toBe(seen[0].commandId)
        }finally{await pair.client.close();await pair.server.close();rmSync(dir,{recursive:true,force:true})}
    })
})

import {ROOM_TOOL_SCHEMAS} from './roomMcp'
it('exposes multiple forward references through the real MCP schema and request',async()=>{
 const server=new McpServer({name:'private-forward',version:'1'}),client=new Client({name:'private-client',version:'1'});
 const [a,b]=InMemoryTransport.createLinkedPair();const bodies:Array<Record<string,unknown>>=[];
 registerRoomMcpTools(server,'http://private',()=> 'room_fixture',false,async(_url,init)=>{bodies.push(JSON.parse(String(init?.body)));return Response.json({event:{id:'forward'}})});
 try{
  await Promise.all([server.connect(a),client.connect(b)]);
  expect((await client.callTool({name:'room_forward',arguments:{commandId:crypto.randomUUID(),eventIds:[12,14],reason:'Combine',to:'manager',intent:'notice'}})).isError).toBeFalsy();
  expect(bodies[0]).toMatchObject({eventIds:[12,14],reason:'Combine'});expect(bodies[0]).not.toHaveProperty('eventId');
  expect(ROOM_TOOL_SCHEMAS.room_forward.safeParse({eventIds:Array(21).fill(12),reason:'bad',intent:'notice'}).success).toBe(false);
 }finally{await client.close();await server.close()}
});

it('posts an independent report after create timeout, retaining the exact creation retry fence',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'room-mcp-independent-'))
 const server=new McpServer({name:'private-independent',version:'1'}),client=new Client({name:'private-client',version:'1'})
 const [a,b]=InMemoryTransport.createLinkedPair(),requests:Array<{url:string;body:Record<string,unknown>}>=[]
 registerRoomMcpTools(server,'http://private',()=> 'fixture',false,async(url,init)=>{
  requests.push({url,body:JSON.parse(String(init?.body))})
  if(url.endsWith('/create-agent'))throw Error('Response lost')
  return Response.json({event:{id:'report-once'}})
 },undefined,join(dir,'ops.json'))
 try {
  await Promise.all([server.connect(a),client.connect(b)])
  const creation={provider:'claude',workspace:'/tmp'}
  expect((await client.callTool({name:'room_create_agent',arguments:creation})).isError).toBe(true)
  const post=await client.callTool({name:'room_post',arguments:{to:'owner',text:'Creation needs inspection [仅通知]'}})
  expect(post.isError).toBeFalsy()
  expect(requests.map(r=>r.url.split('/').pop())).toEqual(['create-agent','post-short'])
  const ops=await client.callTool({name:'room_operations',arguments:{}})
  const pending=JSON.parse((ops.content as Array<{text:string}>)[0].text).find((op:{state:string})=>op.state==='pending')
  expect((await client.callTool({name:'room_create_agent',arguments:creation})).isError).toBe(true)
  expect(requests).toHaveLength(2)
  await client.callTool({name:'room_create_agent',arguments:{...creation,retry:pending.retry}})
  expect(requests[2].body.commandId).toBe(requests[0].body.commandId)
 }finally{await client.close();await server.close();rmSync(dir,{recursive:true,force:true})}
})

describe('Room tools for choosing a model and effort (T-189)', () => {
 const open = async (seen:Array<{url:string;body:any}>) => {
  const server=createRoomMcpServer('http://private','room_fixture',false,async(url,init)=>{seen.push({url:String(url),body:init?.body?JSON.parse(String(init.body)):null});return Response.json({ok:true})})
  const client=new Client({name:'models-test',version:'1'});const [a,b]=InMemoryTransport.createLinkedPair()
  await Promise.all([server.connect(a),client.connect(b)])
  return {server,client}
 }
 const outcome=(client:Client,name:string,args:Record<string,unknown>)=>client.callTool({name,arguments:args}).then(result=>result.isError?'error':'ok',()=>'error')
 it('lists room_models and sends model and effort to the Hub through room_create_agent',async()=>{
  const seen:Array<{url:string;body:any}>=[];const {server,client}=await open(seen)
  try {
   const tools=(await client.listTools()).tools
   expect(tools.some(tool=>tool.name==='room_models')).toBe(true)
   expect(Object.keys(tools.find(tool=>tool.name==='room_create_agent')!.inputSchema.properties!)).toEqual(expect.arrayContaining(['model','effort']))
   expect(await outcome(client,'room_models',{provider:'codex'})).toBe('ok')
   expect(seen[0]!.url).toBe('http://private/api/room-tools/models?provider=codex')
   expect(await outcome(client,'room_models',{})).toBe('ok')
   expect(seen[1]!.url).toBe('http://private/api/room-tools/models')
   expect(await outcome(client,'room_create_agent',{provider:'claude',workspace:'/tmp',model:'opus',effort:'max'})).toBe('ok')
   expect(seen[2]!.body).toMatchObject({provider:'claude',model:'opus',effort:'max'})
  } finally { await client.close(); await server.close() }
 })
 it('refuses an unknown room_create_agent argument instead of silently dropping it',async()=>{
  const seen:Array<{url:string;body:any}>=[];const {server,client}=await open(seen)
  try {
   expect(await outcome(client,'room_create_agent',{provider:'claude',workspace:'/tmp',reasoningEffort:'high'})).toBe('error')
   expect(await outcome(client,'room_models',{model:'opus'})).toBe('error')
   expect(seen).toEqual([])
  } finally { await client.close(); await server.close() }
 })
})
