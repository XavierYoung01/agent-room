import { z } from 'zod'

export const ROOM_TOOL_SCHEMAS = {
    room_operations: z.object({}),
    room_tools: z.object({}),
    room_invoke: z.object({name:z.string().regex(/^room_[a-z_]+$/),arguments:z.object({}).catchall(z.unknown())}),
    room_agent: z.object({commandId:z.string().uuid().optional(),retry:z.string().optional(),agent:z.string().min(1),action:z.enum(['archive','restore','delete']),expectedControlEpoch:z.number().int().nonnegative().optional(),expectedArchivedAt:z.number().int().positive().optional()}),
    room_create_agent: z.object({commandId:z.string().uuid().optional(),retry:z.string().optional(),provider:z.enum(['codex','claude']),workspace:z.string().min(1),displayName:z.string().min(1).max(80).optional().describe('Legacy hint only; Room assigns a short English name. Use the returned handle.'),objective:z.string().min(1).optional(),maxTokens:z.number().int().positive().optional()}),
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
    room_agent: ['Manage an Agent', 'Manager only. Archive stops execution and preserves the conversation. Delete stops and removes a temporary Agent delegated in this Room by the current or a previous Manager, including an archived Agent or failed setup; preserve provider files and Room history. Restore keeps the same session but does not restart an offline process or release owner control; inspect room_status and request owner Resume if offline. Unknown outcomes must be inspected, never repeated as new operations.'],
    room_create_agent: ['Create an Agent', 'Native Manager only, within taskDelegation policy from room_members. Room assigns a short English name; use the returned handle. Creation sends NO task prompt: inspect handoff, then send exactly one room_post with goals and real document paths, or room_forward an existing specification. No task registry, artifact submission or completion call is needed. Never repeat an uncertain creation as a new operation.'],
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
const readOnly = new Set(['room_message', 'room_read', 'room_image', 'room_members', 'room_status'])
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
            : name === 'room_members' ? '/members' : '/status'
        return {path:'/room-tools'+path, method:'GET' as const}
    }
    const path = name === 'room_agent' ? '/agent' : name === 'room_create_agent' ? '/create-agent'
        : name === 'room_forward' ? '/forward' : name === 'room_answer_question' ? '/answer-question'
        : body.to ? '/post-short' : '/post'
    return {path:'/room-tools'+path,method:'POST' as const,body}
}
