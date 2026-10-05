import type { RoomEvent } from '@hapi/protocol/rooms'

/** Only removes a duplicate visible lead-in when a structured reply already names that event. */
export function roomMessageDisplayText(event: RoomEvent, target: RoomEvent | null): string {
    const text = String(event.payload.text ?? '')
    if (!target || !event.causeEventId || event.causeEventId !== target.id) return text
    const prefix = /^\s*回复\s*#?([1-9][0-9]*)\s*(?:[：:]\s*|\n)/u.exec(text)
    return prefix && Number(prefix[1]) === target.seq ? text.slice(prefix[0].length) : text
}
