import { RoomProcessingUpdateRequestSchema, type RoomProcessingUpdateRequest } from '@hapi/protocol/rooms'
import { RoomValidationError } from '../store'

const marker = 'ROOM_STATUS_V1'

// This is a compatibility command for already-running Manager MCP sessions.
// It is never inferred from conversational text.
export function parseProcessingCommand(text: string): Omit<RoomProcessingUpdateRequest, 'commandId'> | null {
    if (!text.startsWith(marker)) return null
    if (!text.startsWith(`${marker} `)) throw new RoomValidationError('Malformed ROOM_STATUS_V1 command')
    let body: unknown
    try { body = JSON.parse(text.slice(marker.length + 1)) }
    catch { throw new RoomValidationError('Malformed ROOM_STATUS_V1 JSON') }
    const parsed = RoomProcessingUpdateRequestSchema.omit({ commandId: true }).safeParse(body)
    if (!parsed.success) throw new RoomValidationError('Invalid ROOM_STATUS_V1 fields')
    return parsed.data
}
