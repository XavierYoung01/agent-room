import type { RoomEvent, RoomMember } from '@hapi/protocol/rooms'
import type { RoomMessageReader } from '@hapi/protocol/roomMessageReads'

/** Hub acceptance is not native consumption. Only a reader proof clears an
 * accepted queued delivery; failures/unknown outcomes retain their own UI. */
export function queuedRoomRecipients(event: RoomEvent, members: RoomMember[],
    receipts: RoomEvent[], readers: RoomMessageReader[]): RoomMember[] {
    if (event.kind !== 'message' || event.actor.kind !== 'human') return []
    const read = new Set(readers.filter(reader => reader.eventId === event.id).map(reader => reader.memberId))
    const states = new Map<string, string>()
    for (const receipt of receipts.filter(value => value.roomId === event.roomId && value.causeEventId === event.id)
        .sort((a, b) => a.seq - b.seq)) {
        for (const id of receipt.recipientIds) states.set(id, String(receipt.payload.state))
    }
    return members.filter(member => event.recipientIds.includes(member.id) && member.executionBackend === 'native-hapi'
        && !read.has(member.id) && ['pending', 'sending', 'accepted'].includes(states.get(member.id) ?? ''))
}
