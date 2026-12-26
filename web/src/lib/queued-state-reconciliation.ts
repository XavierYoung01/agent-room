import type { ApiClient } from '@/api/client'
import { getQueuedReconcileCandidateLocalIds, markMessagesConsumed } from './message-window-store'

// Local ids are UUIDs, so a batch stays far below the Hub's 64 KiB request limit.
const QUEUED_STATE_BATCH_SIZE = 500

const inFlight = new Map<string, Promise<void>>()

/**
 * Repairs rows that still look queued after the Hub already recorded their receipt.
 *
 * The private chat learns that an input left the queue only from the live
 * `messages-consumed` event. Polling cannot substitute for it: an incremental page is keyed by
 * created_at and the pending set lists only rows that are still uninvoked, so a row that has left
 * the queue is never returned again. The event is lost when the SSE connection reconnects past the
 * Hub's small replay buffer, and it is ignored when it overtakes the page that first delivers the
 * row (no row exists yet to update). Either way the row would read "Queued for session" for as
 * long as the Agent was already answering it.
 *
 * Only the Hub's recorded receipt (`invoked_at`) is applied. Polls already carry every other
 * transition for rows that are still queued, and nothing is ever removed or resent here: unknown
 * stays unknown, and a failed request simply leaves the row for the next poll.
 *
 * Concurrent callers for one session share one request.
 */
export function reconcileQueuedState(api: ApiClient, sessionId: string): Promise<void> {
    const running = inFlight.get(sessionId)
    if (running) return running
    const run: Promise<void> = reconcileOnce(api, sessionId).finally(() => {
        if (inFlight.get(sessionId) === run) inFlight.delete(sessionId)
    })
    inFlight.set(sessionId, run)
    return run
}

async function reconcileOnce(api: ApiClient, sessionId: string): Promise<void> {
    const candidateLocalIds = getQueuedReconcileCandidateLocalIds(sessionId)
    if (candidateLocalIds.length === 0) return
    try {
        const invokedByTimestamp = new Map<number, string[]>()
        for (let index = 0; index < candidateLocalIds.length; index += QUEUED_STATE_BATCH_SIZE) {
            const state = await api.getQueuedState(sessionId, candidateLocalIds.slice(index, index + QUEUED_STATE_BATCH_SIZE))
            for (const { localId, invokedAt } of state.invokedLocalMessages) {
                const localIds = invokedByTimestamp.get(invokedAt) ?? []
                localIds.push(localId)
                invokedByTimestamp.set(invokedAt, localIds)
            }
        }
        for (const [invokedAt, localIds] of invokedByTimestamp) {
            markMessagesConsumed(sessionId, localIds, invokedAt)
        }
    } catch {
        // Best effort: the next poll asks again. A paused hub, a changed binding or a
        // network error must not surface as a chat error or an unhandled rejection.
    }
}
