import type { RoomEvent } from '@hapi/protocol/rooms'

export type RoomEventHistory = { events: RoomEvent[]; nextAfterSeq: number; hasMore: false }
type EventPage = { events: RoomEvent[]; nextAfterSeq: number; hasMore: boolean }

/** Keep a source fetched by ID when it races with the ordinary page refresh. */
export function mergeRoomEventHistory(...histories: Array<RoomEventHistory | undefined>): RoomEventHistory {
    const byId = new Map<string, RoomEvent>()
    let nextAfterSeq = 0
    for (const history of histories) {
        if (!history) continue
        nextAfterSeq = Math.max(nextAfterSeq, history.nextAfterSeq)
        for (const event of history.events) byId.set(event.id, event)
    }
    return { events: [...byId.values()].sort((a, b) => a.seq - b.seq || a.id.localeCompare(b.id)),
        nextAfterSeq, hasMore: false }
}

/** Read every durable page, then continue from the cached cursor on refresh. */
export async function loadRoomEventHistory(
    readPage: (afterSeq: number) => Promise<EventPage>,
    previous?: RoomEventHistory
): Promise<RoomEventHistory> {
    const events = [...(previous?.events ?? [])]
    const seenIds = new Set(events.map(event => event.id))
    let cursor = previous?.nextAfterSeq ?? 0
    for (;;) {
        const page = await readPage(cursor)
        if (page.nextAfterSeq < cursor || (page.hasMore && page.nextAfterSeq === cursor)) {
            throw new Error('Room event pagination did not advance')
        }
        for (const event of page.events) {
            if (event.seq <= cursor || seenIds.has(event.id)) continue
            seenIds.add(event.id)
            events.push(event)
        }
        cursor = page.nextAfterSeq
        if (!page.hasMore) return mergeRoomEventHistory({ events, nextAfterSeq: cursor, hasMore: false })
    }
}
