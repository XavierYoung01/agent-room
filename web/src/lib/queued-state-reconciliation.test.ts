import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ApiClient } from '@/api/client'
import type { DecryptedMessage } from '@/types/api'
import { clearMessageWindow, getMessageWindowState, ingestIncomingMessages } from '@/lib/message-window-store'
import { reconcileQueuedState } from '@/lib/queued-state-reconciliation'

const touched = new Set<string>()
function sessionId(name: string): string {
    const id = `queued-reconcile-${name}`
    touched.add(id)
    return id
}

function userRow(localId: string, seq: number, invokedAt: number | null): DecryptedMessage {
    return {
        id: `row-${localId}`, seq, localId, createdAt: 1_000 + seq, invokedAt,
        content: { role: 'user', content: { type: 'text', text: localId } }, originalText: localId,
    } as DecryptedMessage
}

const state = (queuedLocalIds: string[], invoked: Array<[string, number]> = []) => ({
    queuedLocalIds, indeterminateLocalIds: [] as string[],
    invokedLocalMessages: invoked.map(([localId, invokedAt]) => ({ localId, invokedAt })),
})
const apiWith = (getQueuedState: ApiClient['getQueuedState']) => ({ getQueuedState }) as unknown as ApiClient
const row = (id: string, localId: string) => getMessageWindowState(id).messages.find(message => message.localId === localId)

afterEach(() => {
    for (const id of touched) clearMessageWindow(id)
    touched.clear()
    sessionStorage.clear()
    vi.restoreAllMocks()
})

describe('reconcileQueuedState', () => {
    it('asks about the queued rows only and marks acknowledged rows consumed at the Hub timestamp', async () => {
        const id = sessionId('apply')
        ingestIncomingMessages(id, [
            userRow('acked-early', 1, null), userRow('acked-late', 2, null), userRow('waiting', 3, null),
            userRow('already-consumed', 4, 1_500),
        ])
        const getQueuedState = vi.fn().mockResolvedValue(state(['waiting'], [['acked-early', 2_000], ['acked-late', 2_500]]))

        await reconcileQueuedState(apiWith(getQueuedState), id)

        expect(getQueuedState).toHaveBeenCalledTimes(1)
        expect(getQueuedState).toHaveBeenCalledWith(id, ['acked-early', 'acked-late', 'waiting'])
        expect(row(id, 'acked-early')).toMatchObject({ invokedAt: 2_000, status: 'sent' })
        expect(row(id, 'acked-late')).toMatchObject({ invokedAt: 2_500, status: 'sent' })
        expect(row(id, 'waiting')?.invokedAt).toBeNull()
        expect(row(id, 'already-consumed')?.invokedAt).toBe(1_500)
        // Receipt time never moves a row: chronology stays createdAt/seq.
        expect(getMessageWindowState(id).messages.map(message => message.localId))
            .toEqual(['acked-early', 'acked-late', 'waiting', 'already-consumed'])
    })

    it('does not contact the Hub when no row is queued', async () => {
        const id = sessionId('none')
        ingestIncomingMessages(id, [userRow('consumed', 1, 1_100)])
        const getQueuedState = vi.fn()

        await reconcileQueuedState(apiWith(getQueuedState), id)

        expect(getQueuedState).not.toHaveBeenCalled()
    })

    it('never removes or alters a row the Hub does not report as invoked', async () => {
        const id = sessionId('unknown-rows')
        ingestIncomingMessages(id, [userRow('known', 1, null), userRow('unlisted', 2, null)])
        const before = getMessageWindowState(id).messages.map(message => ({ ...message }))
        // The Hub lists neither row: unknown never proves delivery, completion or removal.
        const getQueuedState = vi.fn().mockResolvedValue(state([]))

        await reconcileQueuedState(apiWith(getQueuedState), id)

        expect(getMessageWindowState(id).messages).toEqual(before)
    })

    it('splits a large candidate set into bounded requests', async () => {
        const id = sessionId('batches')
        ingestIncomingMessages(id, Array.from({ length: 501 }, (_, index) => userRow(`local-${index}`, index + 1, null)))
        const getQueuedState = vi.fn().mockImplementation(async (_id: string, localIds: string[]) => state(localIds))

        await reconcileQueuedState(apiWith(getQueuedState), id)

        expect(getQueuedState.mock.calls.map(call => call[1].length)).toEqual([500, 1])
    })

    it('shares one request between concurrent callers for the same session', async () => {
        const id = sessionId('single-flight')
        ingestIncomingMessages(id, [userRow('local-1', 1, null)])
        let release!: (value: ReturnType<typeof state>) => void
        const getQueuedState = vi.fn().mockReturnValue(new Promise<ReturnType<typeof state>>(resolve => { release = resolve }))
        const api = apiWith(getQueuedState)

        const first = reconcileQueuedState(api, id)
        const second = reconcileQueuedState(api, id)
        expect(getQueuedState).toHaveBeenCalledTimes(1)
        release(state([], [['local-1', 3_000]]))
        await Promise.all([first, second])

        expect(row(id, 'local-1')?.invokedAt).toBe(3_000)
        // Settled: the next poll is free to ask again.
        ingestIncomingMessages(id, [userRow('local-2', 2, null)])
        getQueuedState.mockResolvedValue(state(['local-2']))
        await reconcileQueuedState(api, id)
        expect(getQueuedState).toHaveBeenCalledTimes(2)
    })

    it('treats a failed request as best effort: rows stay queued and the next poll retries', async () => {
        const id = sessionId('failure')
        ingestIncomingMessages(id, [userRow('local-1', 1, null)])
        const getQueuedState = vi.fn().mockRejectedValueOnce(new Error('Native lifecycle is paused'))
            .mockResolvedValueOnce(state([], [['local-1', 4_000]]))
        const api = apiWith(getQueuedState)

        await expect(reconcileQueuedState(api, id)).resolves.toBeUndefined()
        expect(row(id, 'local-1')?.invokedAt).toBeNull()

        await reconcileQueuedState(api, id)
        expect(row(id, 'local-1')?.invokedAt).toBe(4_000)
    })

    it('keeps sessions independent', async () => {
        const first = sessionId('independent-a'), second = sessionId('independent-b')
        ingestIncomingMessages(first, [userRow('local-a', 1, null)])
        ingestIncomingMessages(second, [userRow('local-b', 1, null)])
        const getQueuedState = vi.fn().mockImplementation(async (id: string) =>
            id === first ? state([], [['local-a', 5_000]]) : state(['local-b']))
        const api = apiWith(getQueuedState)

        await Promise.all([reconcileQueuedState(api, first), reconcileQueuedState(api, second)])

        expect(getQueuedState).toHaveBeenCalledTimes(2)
        expect(row(first, 'local-a')?.invokedAt).toBe(5_000)
        expect(row(second, 'local-b')?.invokedAt).toBeNull()
    })
})
