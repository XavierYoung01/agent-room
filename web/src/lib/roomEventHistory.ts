import type { RoomEvent, RoomEventHistoryPage } from '@hapi/protocol/rooms'
import type { ApiClient } from '@/api/client'

export type RoomEventHistory = RoomEventHistoryPage

/** References and post responses carry no cursor. They never close a gap in either direction. */
export function mergeRoomEventHistory(
    current: RoomEventHistory,
    incoming: { events: RoomEvent[]; nextAfterSeq?: number; nextBeforeSeq?: number | null }
): RoomEventHistory {
    const byId = new Map(current.events.map(event => [event.id, event]))
    for (const event of incoming.events) byId.set(event.id, event)
    const before = current.nextBeforeSeq
    return {
        events: [...byId.values()].sort((a, b) => a.seq - b.seq || a.id.localeCompare(b.id)),
        nextAfterSeq: Math.max(current.nextAfterSeq, incoming.nextAfterSeq ?? 0),
        nextBeforeSeq: before === null || incoming.nextBeforeSeq === null
            ? null : Math.min(before, incoming.nextBeforeSeq ?? before)
    }
}

/** Only the initial request reads backwards. Live refresh starts at the last confirmed forward cursor. */
export async function loadRoomEventHistory(
    api: Pick<ApiClient, 'getRoomEventHistory' | 'getRoomEvents'>,
    roomId: string,
    getCurrent: () => RoomEventHistory | undefined
): Promise<RoomEventHistory> {
    const previous = getCurrent()
    if (!previous) return api.getRoomEventHistory(roomId)

    const events: RoomEvent[] = []
    let cursor = previous.nextAfterSeq
    for (;;) {
        const page = await api.getRoomEvents(roomId, cursor)
        if (page.nextAfterSeq < cursor || (page.hasMore && page.nextAfterSeq === cursor)) {
            throw new Error('Room event pagination did not advance')
        }
        for (const event of page.events) {
            if (event.seq > cursor) events.push(event)
        }
        cursor = page.nextAfterSeq
        if (!page.hasMore) {
            // A jump, send or "show earlier" may have completed while awaiting the network.
            const current = getCurrent() ?? previous
            if (!events.length && cursor === current.nextAfterSeq) return current
            return mergeRoomEventHistory(current, { events, nextAfterSeq: cursor })
        }
    }
}
