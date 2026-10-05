import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import type { ApiClient } from '@/api/client'
import { clearMessageWindow } from '@/lib/message-window-store'
import { useMessages } from './useMessages'

const ids = ['private-empty-history', 'private-other-history', 'private-failed-history']
afterEach(() => { cleanup(); ids.forEach(clearMessageWindow) })
const empty = { messages: [], page: { direction: 'latest', limit: 20, epoch: 0, reset: false,
    nextBeforeAt: null, nextBeforeSeq: null, nextAfterAt: null, nextAfterSeq: null,
    snapshotHeadAt: null, snapshotHeadSeq: null, hasMore: false } }
function pending<T>() {
    let resolve!: (value: T) => void
    const promise = new Promise<T>(done => { resolve = done })
    return { promise, resolve }
}

describe('empty conversation loading state', () => {
    it('keeps confirmed empty history loaded during polling and resets for a different session', async () => {
        const first = pending<typeof empty>(), poll = pending<typeof empty>(), other = pending<typeof empty>()
        const getMessages = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(poll.promise).mockReturnValueOnce(other.promise)
        const api = { getMessages } as unknown as ApiClient
        const { result, rerender } = renderHook(({ id }) => useMessages(api, id), { initialProps: { id: ids[0] } })
        expect(result.current.hasLoadedMessages).toBe(false)
        await act(async () => first.resolve(empty))
        await waitFor(() => expect(result.current.hasLoadedMessages).toBe(true))
        let polling!: Promise<void>
        act(() => { polling = result.current.refetch() })
        await waitFor(() => expect(result.current.isSyncingTail).toBe(true))
        expect(result.current.hasLoadedMessages).toBe(true)
        expect(result.current.messages).toEqual([])
        await act(async () => { poll.resolve(empty); await polling })
        expect(result.current.hasLoadedMessages).toBe(true)
        rerender({ id: ids[1] })
        expect(result.current.hasLoadedMessages).toBe(false)
        await act(async () => other.resolve(empty))
        await waitFor(() => expect(result.current.hasLoadedMessages).toBe(true))
    })
    it('does not call a failed initial request an empty history and preserves the error', async () => {
        const api = { getMessages: vi.fn().mockRejectedValue(new Error('History unavailable')) } as unknown as ApiClient
        const { result } = renderHook(() => useMessages(api, ids[2]))
        await waitFor(() => expect(result.current.warning).toBe('History unavailable'))
        expect(result.current.hasLoadedMessages).toBe(false)
        expect(result.current.isSyncingTail).toBe(false)
    })
})
