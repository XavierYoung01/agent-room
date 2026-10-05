import { describe, expect, it } from 'vitest'
import { CLAUDE_AWAITING_NATIVE_TURN_REASON, type RoomEvent } from '@hapi/protocol/rooms'
import { eventText, roomReceiptPresentation } from './rooms'

const delivery = (state: string, reason: string): RoomEvent => ({
    id: 'event', roomId: 'room', seq: 2, commandId: null, externalEventId: null,
    actor: { id: 'system:delivery', kind: 'system', displayName: 'Delivery' },
    kind: 'delivery_updated', recipientIds: ['member'], assignmentId: null,
    causeEventId: 'message', payload: { deliveryId: 'delivery', state, reason },
    createdAt: 1, schemaVersion: 1
})

describe('Claude wake receipt presentation', () => {
    const members = [{ id: 'member', displayName: 'Claude Worker' }] as Parameters<typeof eventText>[1]

    it('describes an in-progress bound turn without calling it a failed delivery', () => {
        const text = eventText(delivery('unknown', CLAUDE_AWAITING_NATIVE_TURN_REASON), members)
        expect(text).toContain('waiting for the bound native turn to finish')
        expect(text).not.toContain('check the terminal before retrying')
    })

    it('keeps a native approval stall or crash visibly uncertain', () => {
        const text = eventText(delivery('unknown', 'Hub restarted while native acceptance was unresolved'), members)
        expect(text).toContain('uncertain; inspect the conversation before retrying')
    })

    it('keeps ordinary awaiting neutral, shows bound approval amber, and clears on Stop', () => {
        const awaiting = delivery('unknown', CLAUDE_AWAITING_NATIVE_TURN_REASON)
        expect(roomReceiptPresentation(awaiting)).toEqual({ tone: 'awaiting', label: 'awaiting Claude turn' })
        expect(roomReceiptPresentation(awaiting, 'native_prompt')).toEqual({ tone: 'attention', label: 'needs approval' })
        expect(roomReceiptPresentation(awaiting, 'waiting_user')).toEqual({ tone: 'attention', label: 'needs input' })
        expect(roomReceiptPresentation(awaiting, 'stalled')).toEqual({ tone: 'attention', label: 'needs review' })
        expect(roomReceiptPresentation(delivery('accepted', ''), 'native_prompt')).toEqual({ tone: 'accepted', label: 'submitted · reply pending' })
    })
})
