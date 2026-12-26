import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { configuration } from '@/configuration'
import { RoomMcpOperations } from './mcpOperations'
import { registerLiveRoomMcpTools } from './liveRoomMcp'

type ToolResult = { content: Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }>; isError?: boolean }

/** Keep the Codex stdio allowlist aligned with the registered HTTP tools. */
export const NATIVE_ROOM_MCP_TOOL_NAMES = ['room_message', 'room_forward', 'room_agent', 'room_create_agent', 'room_models',
    'room_operations', 'room_read', 'room_image', 'room_members', 'room_status', 'room_post', 'room_answer_question',
    'room_tools', 'room_invoke'] as const

export { ROOM_TOOL_SCHEMAS } from '@hapi/protocol/roomToolCatalog'
import { ROOM_TOOL_SCHEMAS } from '@hapi/protocol/roomToolCatalog'

export async function fetchRoomImageMcp(baseUrl: string, credential: string, args: { roomId?: string; imageId: string },
    fetcher: (url: string, init?: RequestInit) => Promise<Response> = fetch): Promise<ToolResult> {
    try {
        const response = await fetcher(`${baseUrl}/api/room-tools/image?${args.roomId ? `roomId=${encodeURIComponent(args.roomId)}&` : ''}imageId=${encodeURIComponent(args.imageId)}`, {
            headers: { authorization: `Bearer ${credential}` }, cache: 'no-store'
        })
        if (!response.ok) return { content: [{ type: 'text', text: 'Room image unavailable or access revoked.' }], isError: true }
        const mimeType = response.headers.get('content-type')
        const expectedHash = response.headers.get('x-room-image-sha256')
        const bytes = Buffer.from(await response.arrayBuffer())
        if (!['image/png', 'image/jpeg'].includes(mimeType ?? '') || !expectedHash
            || createHash('sha256').update(bytes).digest('hex') !== expectedHash) {
            return { content: [{ type: 'text', text: 'Room image integrity check failed.' }], isError: true }
        }
        return { content: [
            { type: 'text', text: `Verified Room image ${args.imageId}; ${response.headers.get('x-room-image-width')}×${response.headers.get('x-room-image-height')} pixels; SHA-256 ${expectedHash}. Describe only what you actually see.` },
            { type: 'image', data: bytes.toString('base64'), mimeType: mimeType! }
        ] }
    } catch { return { content: [{ type: 'text', text: 'Room image unavailable.' }], isError: true } }
}

export async function fetchRoomImageCapability(baseUrl: string, credential: string,
    fetcher: (url: string, init?: RequestInit) => Promise<Response> = fetch): Promise<boolean> {
    try {
        const response = await fetcher(`${baseUrl}/api/room-tools/capabilities`, {
            headers: { authorization: `Bearer ${credential}` }, cache: 'no-store', signal: AbortSignal.timeout(2_000)
        })
        if (!response.ok) return false
        const body = await response.json() as { roomImage?: unknown }
        return body.roomImage === true
    } catch { return false }
}

export function createRoomMcpServer(baseUrl: string, credential: string, allowRoomImage: boolean,
    fetcher: (url: string, init?: RequestInit) => Promise<Response> = fetch): McpServer {
    const server = new McpServer({ name: 'Agent Working Room', version: '1.0.0' })
    registerRoomMcpTools(server, baseUrl, () => credential, allowRoomImage, fetcher)
    return server
}

/** The native HAPI bridge supplies this credential from its session-local
 * vault. A pending enrollment exposes tool definitions but no Room data. */
export function registerRoomMcpTools(server: McpServer, baseUrl: string,
    credentialProvider: () => string | null, allowRoomImage: boolean,
    fetcher: (url: string, init?: RequestInit) => Promise<Response> = fetch,
    onReadResponse?: (text: string, proof: string) => void, journalPath?: string): string[] {
    const journal = new RoomMcpOperations(journalPath ?? join(configuration.happyHomeDir, 'room-operations', `standalone-${createHash('sha256').update(credentialProvider() ?? 'pending').digest('hex')}.json`))
    const request = async (path: string, init?: RequestInit): Promise<ToolResult> => {
        let operation: ReturnType<RoomMcpOperations['begin']> | undefined
        try {
            const credential = credentialProvider()
            if (!credential) return { content: [{ type: 'text', text: 'Room session is not enrolled.' }], isError: true }
            if (init?.body) {
                const { retry, ...body } = JSON.parse(String(init.body)) as Record<string, unknown>
                if (!body.commandId) {
                    operation = journal.begin(path, body, credential, typeof retry === 'string' ? retry : undefined)
                    if (operation.state === 'settled') return { content: [{ type: 'text', text: operation.result! }], ...(operation.isError ? {isError:true} : {}) }
                    init = { ...init, body: JSON.stringify({ ...body, commandId: operation.commandId }) }
                }
            }
            const response = await fetcher(`${baseUrl}${path}`, {
                ...init, signal: AbortSignal.timeout(20_000),
                headers: { authorization: `Bearer ${credential}`, ...(init?.body ? { 'content-type': 'application/json' } : {}), ...init?.headers }
            })
            const rawText = await response.text()
            const text = operation ? `${rawText}\nOperation: ${operation.retry}${response.status >= 500 ? ' (unsettled; query or explicitly retry this operation)' : ''}` : rawText
            if (operation && response.status < 500) journal.settle(operation.commandId, response.ok ? text : `Room API ${response.status}: ${text}`, !response.ok)
            const proof = response.headers.get('x-room-read-proof')
            if (response.ok && proof && (path.startsWith('/api/room-tools/read?') || path.startsWith('/api/room-tools/message/')))
                onReadResponse?.(text, proof)
            return { content: [{ type: 'text', text: response.ok ? text : `Room API ${response.status}: ${text}` }], ...(response.ok ? {} : { isError: true }) }
        } catch (error) {
            return { content: [{ type: 'text', text: (error instanceof Error ? error.message : String(error)) + (operation ? `; operation ${operation.retry} is unsettled. Use room_operations; do not create a new operation.` : '') }], isError: true }
        }
    }
    server.registerTool<any, any>('room_operations', {
        title: 'Inspect Room operations', description: 'Inspect recent operation retry handles. A pending result is uncertain; never repeat it as a new call. Retry explicitly with the same arguments and retry handle.',
        annotations: {readOnlyHint:true}, inputSchema: ROOM_TOOL_SCHEMAS.room_operations as any
    }, async () => { try { if(!credentialProvider())throw Error('Room session is not enrolled');return {content:[{type:'text' as const,text:JSON.stringify(journal.list())}]} } catch(error) { return {content:[{type:'text' as const,text:String(error)}],isError:true} } })
    server.registerTool<any, any>('room_agent', {
        title: 'Manage an Agent', description: "Manager only. Use archive after visibly accepting the work; it stops native execution and preserves the conversation. Use delete to stop and remove a temporary Agent delegated in this Room by the current or a previous Manager, including an archived Agent or failed setup. Delete never removes provider files or Room message history. Restore an archived delegated Agent by its stable handle to continue unfinished work. Restore versus create is your choice. Both preserve its conversation; restore does not replay input or start a stopped process. Inspect room_status; to start an offline delegated Agent's process as the SAME session call this tool with action resume (it can take up to two minutes; if uncertain repeat with the same commandId and retry handle, which never starts a second process; after repeated failures report to the owner). Sending, unsettled stops and concurrency limits can block operations; permanent Agents and Manager are owner-managed. No task registration or completion call is needed.",
        inputSchema: ROOM_TOOL_SCHEMAS.room_agent as any
    }, (args:Record<string,unknown>)=>request('/api/room-tools/agent',{method:'POST',body:JSON.stringify(args)}))
    server.registerTool<any, any>('room_create_agent', {
        title: 'Create an Agent', description: 'Native Manager only, within owner delegation and budget. Use the provider allowed by taskDelegation.policy.allowedProviders from room_members or room_read; the owner selection overrides your preference. Creates an independent native session with a Room-assigned short English name; use the returned handle, do not choose displayName. Standing Agents are owner-created. No task registry or assignment ID is needed. Launch/enrollment sends NO task prompt; objective is optional metadata. Optional model and effort choose the new Agent\'s model and reasoning effort: call room_models first and use its exact ids; an unknown model or an unsupported effort is rejected with the valid choices, never ignored, and the result reports what was actually applied (omit both for the Room defaults). Inspect handoff, then send exactly one room_post to the returned worker handle with its goal and any relevant real document paths, or room_forward an existing specification. Never speculate about a startup prompt or send a duplicate after an uncertain result. After uncertainty use room_operations and the SAME retry handle and arguments; never create another task as a retry.',
        inputSchema: ROOM_TOOL_SCHEMAS.room_create_agent as any
    }, (args:Record<string,unknown>)=>request('/api/room-tools/create-agent',{method:'POST',body:JSON.stringify(args)}))
    server.registerTool<any, any>('room_models', {
        title: 'List available models', description: 'Native Manager only, read-only. Lists the native model catalog for each provider: exact model ids, supported reasoning efforts, the default model, and whether the list is live or from startup, plus the defaults Room applies when room_create_agent omits model and effort. Pass provider to limit the answer, or agent (a handle from room_members) for that Agent\'s own live catalog and its current model and effort. Only native responses are shown; when a catalog is unavailable the reason is stated and nothing is guessed.',
        annotations: { readOnlyHint: true }, inputSchema: ROOM_TOOL_SCHEMAS.room_models as any
    }, (args: { provider?: string; agent?: string }) => {
        const query = new URLSearchParams(Object.entries(args).filter((entry): entry is [string, string] => typeof entry[1] === 'string')).toString()
        return request('/api/room-tools/models' + (query ? '?' + query : ''))
    })
    server.registerTool<any, any>('room_message', {
        title:'Read a referenced message',description:'Read a message by its Room number (eventId: 36), including a forwarded reference. Fetching the exact original is required before claiming to have read it.',annotations:{readOnlyHint:true},inputSchema:ROOM_TOOL_SCHEMAS.room_message as any
    },(args:{eventId:string|number})=>request('/api/room-tools/message/'+encodeURIComponent(String(args.eventId))))
    server.registerTool<any, any>('room_forward', {
        title:'Forward a message reference',description:'Use eventId for one original or eventIds for up to 20 same-Room message numbers, never both. Forward only references plus your reason; use explicit to handles, not UUIDs. Do not duplicate the original details. Both action and notice enter the named recipients’ native queue and may wake idle Agents; intent only indicates whether a reply is needed.',
        inputSchema:ROOM_TOOL_SCHEMAS.room_forward as any
    },(args:Record<string,unknown>)=>request('/api/room-tools/forward',{method:'POST',body:JSON.stringify(args)}))
    server.registerTool<any, any>('room_read', {
        title: 'Read room', description: 'Read the durable room arrangement, coworkers, and ordered events after a cursor.',
        annotations: { readOnlyHint: true },
        inputSchema: ROOM_TOOL_SCHEMAS.room_read as any
    }, (args: { afterSeq: number; limit: number }) => request(`/api/room-tools/read?afterSeq=${args.afterSeq}&limit=${args.limit}`))
    if (allowRoomImage) server.registerTool<any, any>('room_image', {
        title: 'Read a posted Room image', description: 'Read an attached image from the current active room by its imageId; the Room is derived from your session. Returns verified image pixels directly to the model; never guess from its filename or metadata.',
        annotations: { readOnlyHint: true },
        inputSchema: ROOM_TOOL_SCHEMAS.room_image as any
    }, (args: { roomId?: string; imageId: string }) => {
        const credential = credentialProvider()
        return credential ? fetchRoomImageMcp(baseUrl, credential, args, fetcher) :
            Promise.resolve({ content: [{ type: 'text' as const, text: 'Room session is not enrolled.' }], isError: true })
    })
    server.registerTool<any, any>('room_members', {
        title: 'List room coworkers', description: 'List coworkers including archived Agents and current lifecycle capabilities. Read this before deciding whether to restore an existing collaborator or create a new one.', annotations: { readOnlyHint: true }, inputSchema: ROOM_TOOL_SCHEMAS.room_members as any
    }, () => request('/api/room-tools/members'))
    server.registerTool<any, any>('room_status', {
        title: 'Observe room agents', description: 'Read bound native connection, turn and approval state. Connection and idle are not proof of task completion.', annotations: { readOnlyHint: true }, inputSchema: ROOM_TOOL_SCHEMAS.room_status as any
    }, () => request('/api/room-tools/status'))
    server.registerTool<any, any>('room_post', {
        title: 'Post to room', description: `Post within your bound Room: {to:'manager',replyTo:36,text:'Done [仅通知]'}. Use stable handles from room_members (owner is the human). No Room or command ID needed. After uncertainty inspect room_operations and use the same retry handle; never blindly resubmit. End every message with [需处理] or [仅通知]; these labels only indicate reply intent; both enter the native queue and may wake idle recipients. Mention other people by name without @. Legacy recipient IDs must come from room_members.`,
        inputSchema: ROOM_TOOL_SCHEMAS.room_post as any
    }, (args: Record<string, unknown>) => request(args.to ? '/api/room-tools/post-short' : '/api/room-tools/post', { method: 'POST', body: JSON.stringify(args) }))
    server.registerTool<any, any>('room_answer_question', {
        title: 'Answer a Claude room question', description: 'Post one visible, attributed Manager answer to the exact pending Claude requestId. Only use for a safe, reversible listed choice; never confirm permissions, payment, deletion, or irreversible actions.',
        inputSchema: ROOM_TOOL_SCHEMAS.room_answer_question as any
    }, (args: Record<string, unknown>) => request('/api/room-tools/answer-question', { method: 'POST', body: JSON.stringify(args) }))
    return NATIVE_ROOM_MCP_TOOL_NAMES.filter(name => name !== 'room_tools' && name !== 'room_invoke' && (allowRoomImage || name !== 'room_image'))
}

export async function runRoomMcp(): Promise<void> {
    const baseUrl = process.env.ROOM_API_URL?.replace(/\/$/, '')
    const credential = process.env.ROOM_WORKER_TOKEN
    if (!baseUrl || !credential) {
        process.stderr.write('[room-mcp] ROOM_API_URL and ROOM_WORKER_TOKEN are required\n')
        process.exitCode = 2
        return
    }
    const server = new McpServer({name:'Agent Room',version:'1.0.0'})
    await registerLiveRoomMcpTools(server,baseUrl,()=>credential)
    await server.connect(new StdioServerTransport())
}
