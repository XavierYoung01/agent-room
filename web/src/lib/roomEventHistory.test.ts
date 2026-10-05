import { describe, expect, it } from 'vitest'
import type { RoomEvent } from '@hapi/protocol/rooms'
import { loadRoomEventHistory, mergeRoomEventHistory, type RoomEventHistory } from './roomEventHistory'

describe('room event history', () => {
    it('loads events beyond the first 200 and fetches only new events afterward', async () => {
        const events = Array.from({ length: 255 }, (_, index) => ({ id: String(index + 1), seq: index + 1 } as RoomEvent))
        const cursors: number[] = []
        const read = async (afterSeq: number) => {
            cursors.push(afterSeq)
            const remaining = events.filter(event => event.seq > afterSeq)
            const page = remaining.slice(0, 200)
            return { events: page, nextAfterSeq: page.at(-1)?.seq ?? afterSeq, hasMore: remaining.length > 200 }
        }
        const first = await loadRoomEventHistory(read)
        expect(first.events.map(event => event.seq)).toContain(254)
        expect(first.events.map(event => event.seq)).toContain(255)
        expect(cursors).toEqual([0, 200])
        events.push({ id: '256', seq: 256 } as RoomEvent)
        const second = await loadRoomEventHistory(read, first)
        expect(cursors).toEqual([0, 200, 255])
        expect(second.events).toHaveLength(256)
        expect(second.events.at(-1)?.seq).toBe(256)
    })

    it('rejects a non-advancing page so a broken server cannot spin forever', async () => {
        await expect(loadRoomEventHistory(async () => ({ events: [], nextAfterSeq: 0, hasMore: true })))
            .rejects.toThrow('did not advance')
    })

    it('deduplicates an event fetched by ID while ordinary pages load', async () => {
        const source = { id: 'source', seq: 1 } as RoomEvent
        const reply = { id: 'reply', seq: 2 } as RoomEvent
        const history = await loadRoomEventHistory(async () => ({ events: [source, reply], nextAfterSeq: 2,
            hasMore: false }), { events: [source], nextAfterSeq: 0, hasMore: false })
        expect(history.events.map(event => event.id)).toEqual(['source', 'reply'])
    })

    it('preserves an out-of-page target fetched during a pending refresh', async () => {
        const source = { id: 'source', seq: 1 } as RoomEvent
        const reply = { id: 'reply', seq: 2 } as RoomEvent
        const update = { id: 'update', seq: 3 } as RoomEvent
        const initial: RoomEventHistory = { events: [reply], nextAfterSeq: 2, hasMore: false }
        let finish!: (value: { events: RoomEvent[]; nextAfterSeq: number; hasMore: false }) => void
        const pending = loadRoomEventHistory(() => new Promise(resolve => { finish = resolve }), initial)
        const concurrentlyFetched = mergeRoomEventHistory(initial, { events: [source], nextAfterSeq: 2,
            hasMore: false })
        finish({ events: [update], nextAfterSeq: 3, hasMore: false })
        const loaded = await pending
        const merged = mergeRoomEventHistory(loaded, concurrentlyFetched)
        expect(merged.events.map(event => event.id)).toEqual(['source', 'reply', 'update'])
        expect(merged.nextAfterSeq).toBe(3)
    })
})
