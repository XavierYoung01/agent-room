import { z } from 'zod'

export const ROOM_TOOL_SCHEMAS = {
    room_operations: z.object({}),
    room_tools: z.object({}),
    room_invoke: z.object({name:z.string().regex(/^room_[a-z_]+$/),arguments:z.object({}).catchall(z.unknown())}),
    room_agent: z.object({commandId:z.string().uuid().optional(),retry:z.string().optional(),agent:z.string().min(1),action:z.enum(['archive','restore','resume','delete']),expectedControlEpoch:z.number().int().nonnegative().optional(),expectedArchivedAt:z.number().int().positive().optional()}),
    room_create_agent: z.object({commandId:z.string().uuid().optional(),retry:z.string().optional(),provider:z.enum(['codex','claude']),workspace:z.string().min(1),displayName:z.string().min(1).max(80).optional().describe('Legacy hint only; Room assigns a short English name. Use the returned handle.'),objective:z.string().min(1).optional(),maxTokens:z.number().int().positive().optional(),
        model:z.string().trim().min(1).max(256).optional().describe('Exact model id from room_models for this provider. Omit for the Room default.'),
        effort:z.string().trim().min(1).max(64).optional().describe('Reasoning effort from room_models for the chosen model (Claude effort or Codex reasoning effort). Omit for the default.')}).strict(),
    room_models: z.object({provider:z.enum(['codex','claude']).optional().describe('Limit the answer to one provider.'),agent:z.string().min(1).optional().describe('Handle of an existing Agent from room_members: returns that Agent\'s own live model list and its current model and effort.')}).strict(),
    room_message: z.object({eventId:z.union([z.string().uuid(),z.number().int().positive()])}),
    room_forward: z.object({commandId:z.string().uuid().optional(),retry:z.string().optional(),eventId:z.union([z.string().uuid(),z.number().int().positive()]).optional(),eventIds:z.array(z.union([z.string().uuid(),z.number().int().positive()])).min(1).max(20).optional(),reason:z.string().min(1),to:z.union([z.string().min(1),z.array(z.string().min(1)).min(1).max(32)]).optional(),recipientIds:z.array(z.string().uuid()).min(1).optional(),intent:z.enum(['action','notice'])}),
    room_read: z.object({ afterSeq: z.number().int().nonnegative().default(0), limit: z.number().int().min(1).max(200).default(100) }),
    room_image: z.object({ roomId: z.string().uuid().optional(), imageId: z.string().uuid() }),
    room_members: z.object({}),
    room_status: z.object({}),
    room_post: z.object({ text: z.string().min(1), to: z.union([z.string().min(1),z.array(z.string().min(1)).min(1).max(32)]).optional(), replyTo: z.number().int().positive().optional(), retry:z.string().optional(),
            commandId:z.string().uuid().optional(),recipientIds:z.array(z.string().uuid()).optional(),externalEventId:z.string().uuid().optional(),replyToEventId:z.string().uuid().nullable().optional() }),
    room_answer_question: z.object({ commandId: z.string().uuid().optional(), retry: z.string().optional(), requestId: z.string().uuid(), answer: z.string().min(1) }),

} as const

const details = {
    room_agent: ['Manage an Agent', 'Manager only. Archive stops execution and preserves the conversation. Delete stops and removes a temporary Agent delegated in this Room by the current or a previous Manager, including an archived Agent or failed setup; preserve provider files and Room history. Restore keeps the same session but does not start its process. Resume starts the stopped native process of a restored delegated Agent as the SAME session (same conversation and identity); it refuses an archived Agent (restore it first), an Agent that is not stopped, permanent Agents and the Manager, and it respects taskDelegation and provider limits. A resume can take up to two minutes: if the call returns uncertain, repeat it with the SAME commandId and retry handle, which never starts a second process; an earlier attempt with an unknown outcome is checked automatically first. After repeated failures report to the owner. Unknown outcomes must be inspected, never repeated as new operations.'],
    room_create_agent: ['Create an Agent', 'Native Manager only, within taskDelegation policy from room_members. Room assigns a short English name; use the returned handle. Optional model and effort choose the new Agent\'s model and reasoning effort: call room_models first and use its exact ids. An unknown model or an effort the model does not support is rejected with the valid choices, never ignored, and the result reports the model and effort actually applied. Omit both for the Room defaults. If creation is interrupted and the owner later recovers it, the defaults apply; verify with room_models(agent). Creation sends NO task prompt: inspect handoff, then send exactly one room_post with goals and real document paths, or room_forward an existing specification. No task registry, artifact submission or completion call is needed. Never repeat an uncertain creation as a new operation.'],
    room_models: ['List available models', 'Native Manager only, read-only. Lists the native model catalog for each provider: exact model ids, supported reasoning efforts, the default model, and whether the list is live or from startup, plus the defaults Room applies when room_create_agent omits model and effort. Pass provider to limit the answer, or agent (a handle from room_members) for that Agent\'s own live catalog and its current model and effort. Only native responses are shown; when a catalog is unavailable the reason is stated and nothing is guessed.'],
    room_forward: ['Forward message references', 'Forward eventId or up to 20 eventIds, never both, with a reason and explicit to handles. Recipients fetch originals using room_message. Both action and notice enter the native queue; intent only indicates whether a reply is needed.'],
    room_message: ['Read one Room message', 'Read an exact same-Room message by its number or event ID, including forward references.'],
    room_read: ['Read Room messages', 'Read the bound Room in sequence. Use nextAfterSeq for continuation; the response includes current Manager delegation and lifecycle capabilities.'],
    room_image: ['Read a Room image', 'Read a verified image in the bound Room when authorized.'],
    room_members: ['List Room coworkers', 'List coworkers including archived Agents and current lifecycle capabilities. Read this before choosing to restore an existing collaborator or create a new one.'],
    room_status: ['Observe Room agents', 'Read bound native connection, turn and approval state. Connection and idle are not proof of completion.'],
    room_post: ['Post to Room', 'Post within your bound Room with to handles (owner is the human), text and optional replyTo. End ordinary messages with [需处理] or [仅通知]; both enter the same native queue. Mention only actual recipients. No Room or command ID is needed. After uncertainty inspect room_operations and explicitly retry the same operation. For legacy ROOM_AGENT_V1 commands omit to and use recipientIds:[]; never use to:[].'],
    room_answer_question: ['Answer a Claude Room question', 'Manager only. Answer the exact pending requestId using a safe, reversible listed choice. Never approve permissions, payments, deletion or other irreversible actions for the owner.']
} as const
export type RemoteRoomToolName = keyof typeof details
const readOnly = new Set(['room_message', 'room_read', 'room_image', 'room_members', 'room_status', 'room_models'])
export function roomToolDefinitions(allowImage: boolean) {
    return (Object.keys(details) as RemoteRoomToolName[]).filter(name => allowImage || name !== 'room_image').map(name => ({
        name, title: details[name][0], description: details[name][1], annotations: { readOnlyHint: readOnly.has(name) },
        inputSchema: z.toJSONSchema(ROOM_TOOL_SCHEMAS[name], { target: 'draft-7' })
    }))
}
export const RoomToolCatalogSchema = z.object({
    protocol: z.literal(1), revision: z.string().regex(/^[a-f0-9]{64}$/),
    tools: z.array(z.object({name: z.string().regex(/^room_[a-z_]+$/),title:z.string(),description:z.string(),
        annotations:z.object({readOnlyHint:z.boolean()}),inputSchema:z.record(z.string(),z.unknown())}).strict()).max(100)
}).strict()
export type RoomToolCatalog = z.infer<typeof RoomToolCatalogSchema>

/** Only Hub-owned, authenticated routes, never a caller-supplied URL. */
export function roomToolRequest(name: RemoteRoomToolName, args: Record<string, unknown>) {
    if (!Object.hasOwn(details, name)) throw new Error('Unknown Room tool')
    const parsed = ROOM_TOOL_SCHEMAS[name].parse(args) as Record<string, unknown>
    const {retry: _retry, ...body} = parsed
    if (readOnly.has(name)) {
        let path = name === 'room_message' ? '/message/' + encodeURIComponent(String(body.eventId))
            : name === 'room_read' ? '/read?afterSeq=' + body.afterSeq + '&limit=' + body.limit
            : name === 'room_image' ? '/image?' + new URLSearchParams(body as Record<string,string>).toString()
            : name === 'room_models' ? '/models' + (query => query ? '?' + query : '')(new URLSearchParams(Object.entries(body).filter((entry): entry is [string, string] => typeof entry[1] === 'string')).toString())
            : name === 'room_members' ? '/members' : '/status'
        return {path:'/room-tools'+path, method:'GET' as const}
    }
    const path = name === 'room_agent' ? '/agent' : name === 'room_create_agent' ? '/create-agent'
        : name === 'room_forward' ? '/forward' : name === 'room_answer_question' ? '/answer-question'
        : body.to ? '/post-short' : '/post'
    return {path:'/room-tools'+path,method:'POST' as const,body}
}
