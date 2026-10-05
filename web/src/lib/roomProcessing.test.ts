import { describe, expect, it } from 'vitest'
import type { RoomEvent } from '@hapi/protocol/rooms'
import { roomProcessingByEvent } from './roomProcessing'

const actor = { id: 'human:1', kind: 'human' as const, displayName: 'You' }
function event(id: string, seq: number, kind: RoomEvent['kind'], payload: Record<string, unknown>, causeEventId: string | null = null): RoomEvent {
    return { id, roomId: 'room', seq, commandId: id, externalEventId: null, actor, kind,
        recipientIds: [], assignmentId: null, causeEventId, payload, createdAt: seq, schemaVersion: 8 }
}

describe('room processing projection', () => {
    it('keeps older history untracked and derives one durable status from linked audit events', () => {
        const old = event('old', 1, 'message', { text: 'old request' })
        const source = event('source', 2, 'message', { text: 'new request', processingStatus: 'received', processingVersion: 1 })
        const receipt = event('receipt', 3, 'delivery_updated', { state: 'accepted' }, 'source')
        const claim = event('claim', 4, 'message', { text: 'I completed it' })
        const queued = event('queued', 5, 'processing_updated', { state: 'queued', version: 2, expectedVersion: 1, reason: 'Assigned' }, 'source')
        const done = event('done', 6, 'processing_updated', { state: 'completed', version: 3, expectedVersion: 2, reason: 'Verified' }, 'source')
        expect(roomProcessingByEvent([done, old, source, claim, receipt, queued]).get('source')).toMatchObject({
            state: 'completed', version: 3, reason: 'Verified'
        })
        expect(roomProcessingByEvent([old, source, claim, receipt]).get('source')?.state).toBe('received')
        expect(roomProcessingByEvent([old, source, claim, receipt]).has('old')).toBe(false)
    })
})
