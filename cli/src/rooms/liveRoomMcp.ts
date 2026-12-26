import { McpServer, type RegisteredTool } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { configuration } from '@/configuration'
import { RoomMcpOperations } from './mcpOperations'
import { roomToolDefinitions, RoomToolCatalogSchema, type RoomToolCatalog } from '@hapi/protocol/roomToolCatalog'

/** Tools that create paid Agents refuse unknown arguments (a mistyped model option) instead of silently dropping them. */
const STRICT_ARGUMENT_TOOLS = new Set(['room_create_agent', 'room_models'])

/** Transport-only bridge: tool definitions and execution belong to the Hub. */
export async function registerLiveRoomMcpTools(server: McpServer, baseUrl: string,
    credentialProvider: () => string | null, options: {
        fetcher?: (url:string,init?:RequestInit)=>Promise<Response>
        onReadResponse?: (text:string,proof:string) => void
        journalPath?: string
        intervalMs?: number
    } = {}) {
    const fetcher = options.fetcher ?? fetch
    const journal = new RoomMcpOperations(options.journalPath ?? join(configuration.happyHomeDir,'room-operations',
        `standalone-${createHash('sha256').update(credentialProvider() ?? 'pending').digest('hex')}.json`))
    const registered = new Map<string,RegisteredTool>()
    let catalog:RoomToolCatalog|null=null, catalogAvailable=false
    let revision: string | null = null, appliedCredential: string | null = null, closed = false
    let pending: Promise<void> | null = null
    const call = async (tool:RoomToolCatalog['tools'][number], supplied:Record<string,unknown>) => {
        const credential = credentialProvider()
        if (!credential) return {content:[{type:'text' as const,text:'Room session is not enrolled.'}],isError:true}
        const {retry,...args} = supplied
        let operation: ReturnType<RoomMcpOperations['begin']> | undefined
        try {
            if (!tool.annotations.readOnlyHint && !args.commandId) {
                // Keep pre-migration operation lanes and retry identities. An
                // old uncertain write cannot become a fresh call after upgrade.
                const legacyPath:Record<string,string> = {room_agent:'agent',room_create_agent:'create-agent',
                    room_post:args.to?'post-short':'post',room_forward:'forward',room_answer_question:'answer-question'}
                const path = legacyPath[tool.name] ? '/api/room-tools/'+legacyPath[tool.name] : 'room-tool:'+tool.name
                operation = journal.begin(path,args,credential,typeof retry==='string'?retry:undefined)
                if (operation.state === 'settled') {
                    try { const result=JSON.parse(operation.result!);if(Array.isArray(result.content))return result } catch {}
                    return {content:[{type:'text' as const,text:operation.result!}],...(operation.isError?{isError:true}:{})}
                }
            }
            const response = await fetcher(baseUrl+'/api/room-tools/invoke', {
                method:'POST',headers:{authorization:'Bearer '+credential,'content-type':'application/json'},
                body:JSON.stringify({name:tool.name,arguments:{...args,...(operation?{commandId:operation.commandId}:{})}}),
                signal:AbortSignal.timeout(20_000)
            })
            const data = await response.json() as {content?:Array<{type:string;text?:string}>;isError?:boolean}
            const result = Array.isArray(data.content) ? data : {content:[{type:'text',text:`Room API ${response.status}: ${JSON.stringify(data)}`}],isError:true}
            if (!response.ok) result.isError = true
            if (operation && response.status < 500) journal.settle(operation.commandId,JSON.stringify(result),Boolean(result.isError))
            if (credentialProvider() !== credential) throw new Error('Room binding changed while the tool was running; inspect its operation')
            const proof = response.headers.get('x-room-read-proof')
            const text = result.content?.find(part=>part.type==='text')?.text
            if (response.ok && proof && text) options.onReadResponse?.(text,proof)
            if (operation && result.content) result.content.push({type:'text',text:`Operation: ${operation.retry}${response.status>=500?' (unsettled; inspect before retrying)':''}`})
            return result as any
        } catch (error) {
            return {content:[{type:'text' as const,text:(error instanceof Error?error.message:String(error))+
                (operation?`; operation ${operation.retry} is unsettled. Use room_operations; do not submit a new operation.`:'')}],isError:true}
        }
    }
    server.registerTool<any,any>('room_operations', {title:'Inspect Room operations',
        description:'Inspect recent operation retry handles. A pending result is uncertain; retry only with the same arguments and retry handle.',
        annotations:{readOnlyHint:true},inputSchema:z.object({})}, async()=>credentialProvider()
        ? {content:[{type:'text' as const,text:JSON.stringify(journal.list())}]}
        : {content:[{type:'text' as const,text:'Room session is not enrolled.'}],isError:true})
    const disable = () => {for (const tool of registered.values()) tool.disable();revision=null;appliedCredential=null;catalog=null;catalogAvailable=false}
    const apply = (tools:RoomToolCatalog['tools']) => {
        if (new Set(tools.map(tool=>tool.name)).size !== tools.length ||
            tools.some(tool=>['room_operations','room_tools','room_invoke'].includes(tool.name))) throw new Error('Invalid Room tool catalog')
        const prepared = tools.map(tool=>{
            const base = z.fromJSONSchema(tool.inputSchema) as z.ZodObject
            if (!(base instanceof z.ZodObject)) throw new Error('Room tool arguments must be an object')
            const schema = STRICT_ARGUMENT_TOOLS.has(tool.name) && tool.inputSchema.additionalProperties === false ? base.strict() : base
            return {tool,schema}
        })
        for (const [name,tool] of registered) if (!prepared.some(entry=>entry.tool.name===name)) {tool.remove();registered.delete(name)}
        for (const {tool,schema} of prepared) {
            const callback = (args:Record<string,unknown>)=>call(tool,args)
            const existing = registered.get(tool.name)
            if (existing) {
                existing.update({title:tool.title,description:tool.description,annotations:tool.annotations,
                    paramsSchema:schema.shape as any,callback:callback as any,enabled:true})
                // update() rebuilds a plain (non-strict) object from the shape; keep the strict schema when one applies.
                existing.inputSchema = schema as any
            }
            else registered.set(tool.name,server.registerTool<any,any>(tool.name,{title:tool.title,
                description:tool.description,annotations:tool.annotations,inputSchema:schema as any},callback))
        }
    }
    // Startup definitions are safe before enrollment and contain no Room data.
    // They are a bootstrap snapshot, never an alternative execution authority.
    apply(roomToolDefinitions(true))
    const refresh = ():Promise<void> => {
        if (pending) return pending
        pending = (async()=>{
            const credential = credentialProvider()
            if (closed) return
            if (!credential) {if(appliedCredential)disable();return}
            try {
                const response = await fetcher(baseUrl+'/api/room-tools/catalog', {
                    headers:{authorization:'Bearer '+credential},signal:AbortSignal.timeout(2_000)
                })
                if (closed || credentialProvider() !== credential) return
                if (response.status === 401 || response.status === 403) {disable();return}
                if (!response.ok) {catalogAvailable=false;return}
                const next = RoomToolCatalogSchema.parse(await response.json())
                catalogAvailable=true
                if (closed || credentialProvider() !== credential ||
                    revision === next.revision && appliedCredential === credential) return
                apply(next.tools)
                catalog=next;revision=next.revision;appliedCredential=credential
            } catch { catalogAvailable=false /* Keep the last definitions; calls still authenticate. */ }
        })().finally(()=>{pending=null})
        return pending
    }
    await refresh()
    // These two contracts remain stable even when a native client caches its
    // original per-tool schemas (notably current Codex). They never grant more
    // authority: every execution uses the same current Hub validation.
    server.registerTool<any,any>('room_tools',{title:'Read current Room tools',
        description:'Fetch current Room tool definitions. Use this when an already-loaded tool schema is missing an action or field; then call room_invoke with the current name and arguments. No Agent restart is needed.',
        annotations:{readOnlyHint:true},inputSchema:z.object({})},async()=>{
        await refresh()
        if(!catalogAvailable||!catalog||!credentialProvider()||appliedCredential!==credentialProvider())return {content:[{type:'text' as const,text:'Current Room tool catalog is unavailable; no operation was sent.'}],isError:true}
        return {content:[{type:'text' as const,text:JSON.stringify(catalog)}]}
    })
    server.registerTool<any,any>('room_invoke',{title:'Execute a current Room tool',
        description:'Execute a tool from room_tools using its current arguments. This stable entry bypasses stale native-client schemas, not permissions. Example: name:"room_agent", arguments:{agent:"alex",action:"delete"}. Inspect room_operations after uncertainty and put the same retry handle inside arguments; never retry as a new operation.',
        inputSchema:z.object({name:z.string().regex(/^room_[a-z_]+$/),arguments:z.object({}).catchall(z.unknown())})},async(input:{name:string;arguments:Record<string,unknown>})=>{
        await refresh()
        const tool=catalog?.tools.find(tool=>tool.name===input.name)
        if(!catalogAvailable||!tool||!credentialProvider()||appliedCredential!==credentialProvider())return {content:[{type:'text' as const,text:'Tool is not in the current authorized Room catalog; no operation was sent.'}],isError:true}
        return call(tool,input.arguments)
    })
    const timer = setInterval(()=>{void refresh()},options.intervalMs ?? 15_000)
    timer.unref()
    const close = server.close.bind(server)
    server.close = async()=>{closed=true;clearInterval(timer);await close()}
    return {refresh,revision:()=>revision,names:()=>['room_operations','room_tools','room_invoke',...registered.keys()]}
}
