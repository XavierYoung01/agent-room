import { mentionsRoomOwner, requestsRoomOwnerReply, type RoomEvent } from '@hapi/protocol/rooms'

export type MessageIntent = 'reply' | 'notice' | null
/** Only a final explicit tag is metadata; quoted tags inside the message remain text. */
export function parseMessageIntent(text: string): { text: string; intent: MessageIntent } {
    const match = /\s*\[(需处理|需要回复|需回复|仅通知)\]\s*$/u.exec(text)
    return { text: match ? text.slice(0, match.index).trimEnd() : text,
        intent: match ? match[1] === '仅通知' ? 'notice' : 'reply' : null }
}

/** Only explicit owner clearing removes a request; replying/reading do not infer dismissal. */
export function pendingReplyMessages(events: RoomEvent[], roomId: string, dismissed: ReadonlySet<string> = new Set()): RoomEvent[] {
    return events.filter(event => event.roomId === roomId && event.kind === 'message'
        && event.actor.kind !== 'human' && event.actor.kind !== 'system'
        && requestsRoomOwnerReply(String(event.payload.text ?? '')) && !dismissed.has(event.id))
}

/** Human unread is directed to the owner; quoted mentions and internal traffic are excluded. */
export function isOwnerAddressedMessage(event: RoomEvent, roomId: string): boolean {
    return event.roomId === roomId && event.kind === 'message' && event.actor.kind !== 'human'
        && mentionsRoomOwner(String(event.payload.text ?? ''))
}
export function unreadOwnerMessages(events: RoomEvent[], roomId: string, seen: ReadonlySet<string>): RoomEvent[] {
    return events.filter(event => isOwnerAddressedMessage(event, roomId) && !seen.has(event.id))
}


/** A plain, bounded list preview; the original message remains the source. */
export function roomMessagePreview(event: Pick<RoomEvent, 'payload'>): string {
    const text = parseMessageIntent(String(event.payload.text ?? '')).text
        .replace(/^\s*@(?:owner|房主)(?=\s|[，,:：]|$)[，,:：]?\s*/u, '')
        .replace(/!\[([^\]]*)\]\([^)]*\)/gu, '$1')
        .replace(/\[([^\]]+)\]\([^)]*\)/gu, '$1')
        .replace(/(^|\n)\s{0,3}(?:#{1,6}|>|[-*])\s+/gu, '$1')
        .replace(/[`*_~]/gu, '')
        .replace(/\s+/gu, ' ').trim()
    const chars = Array.from(text || 'Image message')
    return chars.length > 100 ? chars.slice(0, 99).join('') + '…' : chars.join('')
}
