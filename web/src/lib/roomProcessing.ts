import type { RoomActor, RoomEvent, RoomProcessingState } from '@hapi/protocol/rooms'

export type VisibleProcessing = {
    eventId: string
    state: RoomProcessingState
    version: number
    updatedBy: RoomActor
    updatedAt: number
    reason: string
}

// Historical human messages have no entry. Only explicit v8 records participate.
export function roomProcessingByEvent(events: RoomEvent[]): Map<string, VisibleProcessing> {
    const result = new Map<string, VisibleProcessing>()
    for (const event of [...events].sort((a, b) => a.seq - b.seq)) {
        if (event.kind === 'message' && event.actor.kind === 'human'
            && event.payload.processingStatus === 'received' && event.payload.processingVersion === 1) {
            result.set(event.id, { eventId: event.id, state: 'received', version: 1,
                updatedBy: event.actor, updatedAt: event.createdAt, reason: '' })
        }
        if (event.kind !== 'processing_updated' || !event.causeEventId) continue
        const prior = result.get(event.causeEventId)
        if (!prior || event.payload.expectedVersion !== prior.version) continue
        const state = event.payload.state
        if (state !== 'queued' && state !== 'processing' && state !== 'review' && state !== 'blocked' && state !== 'completed') continue
        if (typeof event.payload.version !== 'number' || event.payload.version !== prior.version + 1) continue
        result.set(event.causeEventId, { ...prior, state, version: event.payload.version,
            updatedBy: event.actor, updatedAt: event.createdAt, reason: String(event.payload.reason ?? '') })
    }
    return result
}
