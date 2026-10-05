import { describe, expect, it } from 'vitest'
import type { RoomEvent } from '@hapi/protocol/rooms'
import { roomMessageDisplayText } from './roomReplies'

const event = (id: string, seq: number, text = '', causeEventId: string | null = null) =>
    ({ id, roomId: 'room-one', seq, commandId: null, externalEventId: null,
        actor: { id: 'worker', kind: 'worker', displayName: 'Worker' }, kind: 'message',
        recipientIds: [], assignmentId: null, causeEventId, payload: { text },
        createdAt: 1, schemaVersion: 7 } satisfies RoomEvent)

describe('Room reply presentation', () => {
    it('hides only a duplicate lead-in that matches the structured target', () => {
        const target = event('source', 912)
        expect(roomMessageDisplayText(event('reply', 913, '回复 #912：结果已核对', target.id), target)).toBe('结果已核对')
        expect(roomMessageDisplayText(event('reply', 913, '回复 #912:\n结果已核对', target.id), target)).toBe('结果已核对')
        expect(roomMessageDisplayText(event('reply', 913, '回复 #911：另一项', target.id), target)).toBe('回复 #911：另一项')
        expect(roomMessageDisplayText(event('reply', 913, '正文里提到回复 #912：原文', target.id), target)).toBe('正文里提到回复 #912：原文')
        expect(roomMessageDisplayText(event('unbound', 913, '回复 #912：没有结构化引用'), target)).toBe('回复 #912：没有结构化引用')
    })
})
