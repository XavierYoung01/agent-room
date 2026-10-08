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
    it('lists and executes room_complete without a model-supplied nativeTurnId', async () => {
        const seen: Record<string, unknown>[] = []
        const server = createRoomMcpServer('http://private', 'room_fixture', false, async (_url, init) => {
            seen.push(JSON.parse(String(init?.body)))
            return Response.json({ completion: 'reported' })
        })
        const client = new Client({ name: 'completion-test', version: '1.0.0' })
        const [a, b] = InMemoryTransport.createLinkedPair()
        try {
            await Promise.all([server.connect(a), client.connect(b)])
            const tool = (await client.listTools()).tools.find(tool => tool.name === 'room_complete')!
            expect(tool.inputSchema.required).not.toContain('nativeTurnId')
            expect(tool.inputSchema.properties).not.toHaveProperty('nativeTurnId')
            const result = await client.callTool({ name: 'room_complete', arguments: {
                assignmentId: crypto.randomUUID(), status: 'completed', outcome: 'Done; evidence in worklog.'
            } })
            expect(result.isError).toBeFalsy()
            expect(seen).toHaveLength(1)
            expect(seen[0]).not.toHaveProperty('nativeTurnId')
        } finally { await client.close(); await server.close() }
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
it('allows an unknown native turn without inventing an ID in completion',()=>{
 const input={assignmentId:crypto.randomUUID(),status:'completed',outcome:'Done; worklog has evidence.'}
 expect(ROOM_TOOL_SCHEMAS.room_complete.parse(input)).not.toHaveProperty('nativeTurnId')
 expect(ROOM_TOOL_SCHEMAS.room_complete.parse({...input,nativeTurnId:'delivery-id'})).not.toHaveProperty('nativeTurnId')
})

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
