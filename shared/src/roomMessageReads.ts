import type { RoomEvent } from './rooms'

export type RoomMessageReader = {
    eventId: string; memberId: string; displayName: string; provider: string;
    kind: 'manager' | 'worker' | 'human'; readAt: number; source: 'native-input' | 'mcp-result' | 'owner-read'
}
export function isRoomConversationMessage(event: Pick<RoomEvent, 'kind' | 'payload'>): boolean {
    return event.kind === 'message' || event.kind === 'reminder_received'
}
export function isRoomSystemNotice(event: Pick<RoomEvent, 'kind' | 'payload'>): boolean {
    return ['room_created', 'room_deleted', 'room_restored', 'room_renamed', 'room_settings_updated', 'room_recipients_updated', 'member_added',
        'member_removed', 'member_renamed', 'member_controlled', 'manager_transferred', 'arrangement_amended', 'assignment_created', 'assignment_updated'].includes(event.kind)
        || (event.payload.provider === 'room-supervision' && ['created', 'cancelled'].includes(String(event.payload.action)))
}
