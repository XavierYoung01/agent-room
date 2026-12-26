import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import type { ApiClient } from '@/api/client'
import { clearMessageWindow, markMessagesConsumed } from '@/lib/message-window-store'
import { useMessages } from './useMessages'

const ids = ['private-empty-history', 'private-other-history', 'private-failed-history',
    'private-missed-consumed', 'private-early-consumed', 'private-still-queued']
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

// Regression: a Room private-chat input stayed "Queued for session" after the
// Agent had consumed it and was already answering. The row arrives by REST; the
// only live signal that it left the queue is the SSE `messages-consumed` event,
// and incremental polling cannot repair a lost one (the Hub's page is keyed by
// created_at, and its pending set only lists rows that are STILL uninvoked).
describe('queued input reconciliation', () => {
    const user = (invokedAt: number | null) => ({
        id: 'm-user', seq: 1, localId: 'local-1', createdAt: 1_000, invokedAt,
        content: { role: 'user', content: { type: 'text', text: 'ask' } }, originalText: 'ask',
    })
    const reply = { id: 'm-reply', seq: 2, localId: null, createdAt: 2_000, invokedAt: 2_000,
        content: { role: 'agent', content: { type: 'codex', data: { type: 'message', message: 'answer' } } } }
    const first = { messages: [user(null)], page: { direction: 'latest', limit: 20, epoch: 1, reset: false,
        nextBeforeAt: null, nextBeforeSeq: null, nextAfterAt: null, nextAfterSeq: null,
        snapshotHeadAt: 1_000, snapshotHeadSeq: 1, hasMore: false } }
    // What the Hub returns once the row is acked: only newer rows; the acked row is neither
    // after the cursor nor in the uninvoked set, so it is absent from the page.
    const replyPage = { messages: [reply], page: { direction: 'after', limit: 200, epoch: 1, reset: false,
        nextBeforeAt: null, nextBeforeSeq: null, nextAfterAt: 2_000, nextAfterSeq: 2,
        snapshotHeadAt: 2_000, snapshotHeadSeq: 2, hasMore: false } }

    it('marks a queued row consumed from the Hub when the consumed event was never delivered', async () => {
        const getMessages = vi.fn().mockResolvedValueOnce(first).mockResolvedValue(replyPage)
        const getQueuedState = vi.fn().mockResolvedValue({
            queuedLocalIds: [], indeterminateLocalIds: [], invokedLocalMessages: [{ localId: 'local-1', invokedAt: 1_800 }] })
        const api = { getMessages, getQueuedState } as unknown as ApiClient
        const { result } = renderHook(() => useMessages(api, 'private-missed-consumed'))
        await waitFor(() => expect(result.current.hasLoadedMessages).toBe(true))
        expect(result.current.messages.find(m => m.id === 'm-user')?.invokedAt).toBeNull()
        await act(async () => { await result.current.refetch() })
        // The Agent's reply arrives through the poll, as in production.
        await waitFor(() => expect(result.current.messages.map(m => m.id)).toEqual(['m-user', 'm-reply']))
        // The queued row must be repaired from the Hub's recorded receipt.
        await waitFor(() => expect(result.current.messages.find(m => m.id === 'm-user')?.invokedAt).toBe(1_800))
        expect(result.current.messages.find(m => m.id === 'm-user')?.status).toBe('sent')
        expect(getQueuedState).toHaveBeenCalledWith('private-missed-consumed', ['local-1'])
    })
    it('repairs a row whose consumed event arrived before the poll that delivered the row', async () => {
        // The private chat has no optimistic row: the user's input is first seen in a REST page.
        // A fast acknowledgement can reach the client over SSE before that page is merged, in
        // which case `markMessagesConsumed` has nothing to update and the later page is stale.
        const emptyLatest = { ...first, messages: [], page: { ...first.page, snapshotHeadAt: null, snapshotHeadSeq: null } }
        const rowPage = { ...replyPage, messages: [user(null), reply] }
        const getMessages = vi.fn().mockResolvedValueOnce(emptyLatest).mockResolvedValue(rowPage)
        const getQueuedState = vi.fn().mockResolvedValue({
            queuedLocalIds: [], indeterminateLocalIds: [], invokedLocalMessages: [{ localId: 'local-1', invokedAt: 1_300 }] })
        const api = { getMessages, getQueuedState } as unknown as ApiClient
        const { result } = renderHook(() => useMessages(api, 'private-early-consumed'))
        await waitFor(() => expect(result.current.hasLoadedMessages).toBe(true))
        markMessagesConsumed('private-early-consumed', ['local-1'], 1_300) // event first: no row yet
        await act(async () => { await result.current.refetch() })
        await waitFor(() => expect(result.current.messages.find(m => m.id === 'm-user')?.invokedAt).toBe(1_300))
        expect(result.current.messages.find(m => m.id === 'm-user')?.status).toBe('sent')
    })

    it('leaves a row queued when the Hub still reports it queued, and never asks when nothing is queued', async () => {
        const getMessages = vi.fn().mockResolvedValueOnce(first).mockResolvedValue({ ...replyPage, messages: [user(null)] })
        const getQueuedState = vi.fn().mockResolvedValue({
            queuedLocalIds: ['local-1'], indeterminateLocalIds: [], invokedLocalMessages: [] })
        const api = { getMessages, getQueuedState } as unknown as ApiClient
        const { result } = renderHook(() => useMessages(api, 'private-still-queued'))
        await waitFor(() => expect(result.current.hasLoadedMessages).toBe(true))
        await act(async () => { await result.current.refetch() })
        await waitFor(() => expect(getQueuedState).toHaveBeenCalledTimes(1))
        await act(async () => { await Promise.resolve() })
        const row = result.current.messages.find(m => m.id === 'm-user')
        expect(row?.invokedAt).toBeNull()
        expect(result.current.messages.map(m => m.id)).toContain('m-user')

        // Once the row is consumed locally (e.g. by the live event) there is nothing left to ask about.
        act(() => { markMessagesConsumed('private-still-queued', ['local-1'], 1_900) })
        getQueuedState.mockClear()
        await act(async () => { await result.current.refetch() })
        await act(async () => { await Promise.resolve() })
        expect(getQueuedState).not.toHaveBeenCalled()
    })
})
