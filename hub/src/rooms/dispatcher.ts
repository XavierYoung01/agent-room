import type { RoomDelivery } from '@hapi/protocol/rooms'
import type { RoomStore } from './store'

export type NativeDeliveryResult =
    | { status: 'accepted'; receipt: string; rosterVersion?: number }
    | { status: 'known-failure'; error: string }
    | { status: 'deferred'; reason: string; retryAfterMs: number }
    | { status: 'unknown'; reason: string }

export interface RoomDeliveryAdapter {
    send(delivery: RoomDelivery): Promise<NativeDeliveryResult>
}

export class RoomDeliveryDispatcher {
    constructor(
        private readonly store: RoomStore,
        private readonly adapter: RoomDeliveryAdapter,
        private readonly now: () => number = Date.now,
        private readonly jitter: () => number = Math.random,
        private readonly terminalOnly = false
    ) {}

    async dispatchOne(): Promise<RoomDelivery | null> {
        const delivery = this.store.claimNextDelivery(this.now(), this.terminalOnly)
        if (!delivery || !delivery.attemptId) return null
        try {
            const canceled = this.store.cancelClaimIfRoomDeleted(delivery.id, delivery.attemptId)
            if (canceled) return canceled
            const result = await this.adapter.send(delivery)
            if (result.status === 'accepted') {
                return this.store.markDeliveryAccepted(delivery.id, delivery.attemptId, result.receipt, result.rosterVersion)
            }
            if (result.status === 'unknown') {
                return this.store.markDeliveryUnknown(delivery.id, delivery.attemptId, result.reason)
            }
            if (result.status === 'deferred') {
                return this.store.markDeliveryDeferred(delivery.id, delivery.attemptId, result.reason, this.now() + result.retryAfterMs)
            }
            const retryAt = delivery.attemptCount >= 5 ? null : this.retryAt(delivery.attemptCount)
            return this.store.markDeliveryFailed(delivery.id, delivery.attemptId, result.error, retryAt)
        } catch (error) {
            const current = this.store.getDeliveryById(delivery.id)
            if (current && current.state !== 'sending') return current
            return this.store.markDeliveryUnknown(
                delivery.id,
                delivery.attemptId,
                error instanceof Error ? error.message : 'Native send ended without a receipt'
            )
        }
    }

    private retryAt(attempt: number): number {
        const baseMs = Math.min(60_000, 1_000 * (2 ** Math.max(0, attempt - 1)))
        return this.now() + Math.round(baseMs * (0.75 + this.jitter() * 0.5))
    }
}
