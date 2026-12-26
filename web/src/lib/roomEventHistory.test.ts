import { describe, expect, it, vi } from 'vitest'
import type { RoomEvent } from '@hapi/protocol/rooms'
import { loadRoomEventHistory, mergeRoomEventHistory, type RoomEventHistory } from './roomEventHistory'

const event = (seq: number) => ({ id: String(seq), seq } as RoomEvent)
const latest = (): RoomEventHistory => ({ events: [event(2000), event(2001)], nextBeforeSeq: 2000, nextAfterSeq: 2001 })

describe('room event history', () => {
    it('opens at the latest page and only follows the forward cursor on refresh', async () => {
        const api = {
            getRoomEventHistory: vi.fn(async () => latest()),
            getRoomEvents: vi.fn(async (_room: string, after: number) =>
                ({ events: [event(after + 1)], nextAfterSeq: after + 1, hasMore: after < 2002 }))
        }
        const first = await loadRoomEventHistory(api, 'room', () => undefined)
        expect(first).toEqual(latest())
        expect(api.getRoomEvents).not.toHaveBeenCalled()
        const second = await loadRoomEventHistory(api, 'room', () => first)
        expect(api.getRoomEventHistory).toHaveBeenCalledTimes(1)
        expect(api.getRoomEvents.mock.calls).toEqual([['room', 2001], ['room', 2002]])
        expect(second.events.map(e => e.seq)).toEqual([2000, 2001, 2002, 2003])
        expect(second.nextBeforeSeq).toBe(2000)
        expect(second.nextAfterSeq).toBe(2003)
    })

    it('rejects a non-advancing page so a broken server cannot spin forever', async () => {
        const api = { getRoomEventHistory: vi.fn(), getRoomEvents: async () =>
            ({ events: [], nextAfterSeq: 2001, hasMore: true }) }
        await expect(loadRoomEventHistory(api, 'room', latest)).rejects.toThrow('did not advance')
    })

    it('keeps both cursors when a reference or a posted message is inserted out of order', () => {
        const history = mergeRoomEventHistory(latest(), { events: [event(1), event(2000), event(2004)] })
        expect(history.events.map(e => e.seq)).toEqual([1, 2000, 2001, 2004])
        expect(history.nextBeforeSeq).toBe(2000)
        expect(history.nextAfterSeq).toBe(2001)
    })

    it('retains backfill, jumps and live events in either response order', async () => {
        let cached = mergeRoomEventHistory(latest(), { events: [event(3)] })
        const older = { events: [event(3), event(1999)], nextBeforeSeq: null, nextAfterSeq: 1999 }
        const api = { getRoomEventHistory: vi.fn(), getRoomEvents: async () =>
            ({ events: [event(2002)], nextAfterSeq: 2002, hasMore: false }) }
        const pending = loadRoomEventHistory(api, 'room', () => cached)
        cached = mergeRoomEventHistory(cached, older)
        const first = await pending
        expect(first.events.map(e => e.seq)).toEqual([3, 1999, 2000, 2001, 2002])
        expect(first.nextBeforeSeq).toBeNull()
        expect(first.nextAfterSeq).toBe(2002)
        const refreshed = await loadRoomEventHistory(api, 'room', latest)
        expect(mergeRoomEventHistory(refreshed, older)).toEqual(first)
    })
})
