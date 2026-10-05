import type { Database } from 'bun:sqlite'
import { decodeMessageContent } from '../store/contentCodec'

const object = (v: unknown): Record<string, any> | null => v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, any> : null
const data = (v: unknown) => { const m=object(v);return m?.role==='agent'&&m.meta?.sentFrom==='cli'&&m.content?.type==='codex' ? object(m.content.data) : null }

/** The old Codex wrapper already persists the actual native MCP completion.
 * Pair it with its exact parent-thread call, never a submitted Room input or a reply. */
export function projectedRoomReadEvents(db: Database, sessionId: string, nativeId: string,
    localId: string, value: unknown): unknown[] {
    const prefix=`codex:${nativeId}:`
    if(!localId.startsWith(prefix)||!localId.endsWith(':mcp_tool_call_end'))return []
    const result=data(value)
    if(result?.type!=='tool-call-result'||result.is_error!==false||typeof result.callId!=='string'||result.output?.isError)return []
    const beginId=localId.slice(0,-'mcp_tool_call_end'.length)+'mcp_tool_call_begin'
    const row=db.prepare('SELECT content FROM messages WHERE session_id=? AND local_id=? LIMIT 1').get(sessionId,beginId) as {content:string|Uint8Array}|undefined
    const call=row?data(decodeMessageContent(row.content)):null
    if(call?.type!=='tool-call'||call.callId!==result.callId||!['mcp__hapi__room_read','mcp__hapi__room_message'].includes(call.name))return []
    const bodies:unknown[]=[]
    if(object(result.output?.structuredContent))bodies.push(result.output.structuredContent)
    for(const block of Array.isArray(result.output?.content)?result.output.content.slice(0,20):[]) {
        if(block.type!=='text'||typeof block.text!=='string'||block.text.length>1_000_000)continue
        try{bodies.push(JSON.parse(block.text))}catch{}
    }
    return bodies.flatMap(value=>{
        const body=object(value)
        return call.name==='mcp__hapi__room_read'&&object(body?.self)&&object(body?.snapshot?.room)&&Array.isArray(body?.events)
            ? body.events.slice(0,200).map((event:unknown)=>({event,self:body.self,room:body.snapshot?.room}))
            : call.name==='mcp__hapi__room_message'&&object(body?.event)?[{event:body!.event}]:[]
    })
}
