import { RoomValidationError } from '../store'

const marker = 'ROOM_SUPERVISION_V1'
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

// The Manager's own way to end Manager supervision (#2362/#2368). Never inferred from prose.
export function parseSupervisionCommand(text: string): { action: 'cancel'; supervisionId: string } | null {
    if (!text.startsWith(marker)) return null
    if (!text.startsWith(`${marker} `)) throw new RoomValidationError('Malformed ROOM_SUPERVISION_V1 command')
    let body: unknown
    try { body = JSON.parse(text.slice(marker.length + 1)) }
    catch { throw new RoomValidationError('Malformed ROOM_SUPERVISION_V1 JSON') }
    const value = body as { action?: unknown; supervisionId?: unknown }
    if (!body || typeof body !== 'object' || Object.keys(body).sort().join(',') !== 'action,supervisionId'
        || value.action !== 'cancel' || typeof value.supervisionId !== 'string' || !uuid.test(value.supervisionId)) {
        throw new RoomValidationError('ROOM_SUPERVISION_V1 needs exactly {"action":"cancel","supervisionId":"<uuid>"}')
    }
    return { action: 'cancel', supervisionId: value.supervisionId }
}
