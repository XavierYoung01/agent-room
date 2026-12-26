import { z } from 'zod'
import { RoomValidationError } from './errors'

export const AgentLifecycleActionSchema = z.object({
    agent: z.string().trim().min(1).max(120),
    action: z.enum(['archive', 'restore', 'resume', 'delete']),
    expectedControlEpoch: z.number().int().nonnegative().optional(),
    expectedArchivedAt: z.number().int().positive().optional()
}).strict()

/** Existing session wrappers can use their already-loaded room_post tool. */
export const MANAGER_AGENT_LIFECYCLE = {
    actions: ['archive', 'restore', 'resume', 'delete'], tool: 'room_agent', archivedMembersIncluded: true,
    compatibility: { tool: 'room_post', text: 'ROOM_AGENT_V1 {"action":"restore","agent":"<handle>"}', recipientIds: [] },
    liveTools: { catalog: 'room_tools', invoke: 'room_invoke', example: {name:'room_agent',arguments:{agent:'<handle>',action:'delete'}} },
    guidance: 'If room_tools is available, use it for current definitions and room_invoke to execute a newly added action even when the native tool schema is cached. Archive stops the exact native process before completion. Delete stops and removes a delegated Agent in this Room, including one created by a previous Manager or a failed setup; standing/owner-created Agents and Manager cannot be deleted. Older tools can use ROOM_AGENT_V1 {"action":"delete","agent":"<handle>"} through room_post. The owner authorizes the current Manager to restore archived delegated Agents in this Room. Restore or create is your decision; inspect existing context and unfinished work. Restore preserves session identity and does not replay old input or start a stopped process. Inspect room_status: if the Agent is offline, call room_agent with action resume to start the same session (it checks an earlier unknown attempt first and never starts a second process; repeat an uncertain call with the SAME commandId), then send one explicit follow-up. Older loaded room_agent tools may accept archive only; use the compatibility room_post command for restore and resume.'
} as const

export function parseAgentLifecycleCommand(text: string): z.infer<typeof AgentLifecycleActionSchema> | null {
    const marker = 'ROOM_AGENT_V1'
    if (!text.startsWith(marker)) return null
    if (!text.startsWith(marker + ' ')) throw new RoomValidationError('Malformed ROOM_AGENT_V1 command')
    try {
        return AgentLifecycleActionSchema.parse(JSON.parse(text.slice(marker.length + 1).replace(/\s*\[(需处理|仅通知)\]\s*$/, '')))
    } catch { throw new RoomValidationError('ROOM_AGENT_V1 requires an Agent handle and archive, restore, resume or delete action') }
}
