import { describe, expect, it } from 'vitest'
import type { RoomEvent } from '@hapi/protocol/rooms'
import { parseMessageIntent, pendingReplyMessages, unreadOwnerMessages, isOwnerAddressedMessage, roomMessagePreview } from './roomMessageIntent'
const message = (id: string, seq: number, actor = 'manager', text = 'Please decide [需处理]', extra: Partial<RoomEvent> = {}): RoomEvent => ({
    id, roomId: 'room', seq, kind: 'message', actor: { id: actor, kind: actor === 'owner' ? 'human' : 'worker', displayName: actor },
    payload: { text }, recipientIds: [], causeEventId: null, ...extra
} as RoomEvent)
describe('message intent and pending replies', () => {
    it('parses final tags and preserves embedded tags', () => {
        expect(parseMessageIntent('你好 [需要回复] ')).toEqual({ text: '你好', intent: 'reply' })
        expect(parseMessageIntent('完成 [仅通知]')).toEqual({ text: '完成', intent: 'notice' })
        expect(parseMessageIntent('The tag [需处理] means something').intent).toBeNull()
    })
    it('excludes Agent-to-Agent requests from the owner list', () => {
        const request = message('a', 1, 'manager', 'Review [需处理]', { recipientIds: ['one', 'two'] })
        const reply = message('b', 2, 'one', 'Reviewed', { causeEventId: 'a' })
        const other = message('c', 3, 'two', 'Reviewed', { causeEventId: 'a', roomId: 'elsewhere' })
        expect(pendingReplyMessages([request, reply, other], 'room')).toEqual([])
        expect(pendingReplyMessages([request, reply, { ...other, roomId: 'room' }], 'room')).toEqual([])
    })
    it('excludes receipts, self-replies and unrelated messages', () => {
        const request = message('a', 2, 'manager', '@owner please decide [需处理]')
        const candidates = [message('self', 3, 'manager', 'Note', { causeEventId: 'a' }),
            message('early', 1, 'other', 'Earlier', { causeEventId: 'a' }), message('unrelated', 4, 'other', 'Accepted'),
            message('receipt', 4, 'other', 'Accepted', { causeEventId: 'a', kind: 'delivery_state_changed' as RoomEvent['kind'] })]
        expect(pendingReplyMessages([request, ...candidates], 'room')).toEqual([request])
    })
    it('keeps requests until explicitly dismissed, including after a human reply', () => {
        const request = message('a', 1, 'manager', '@owner please decide [需要回复]')
        const reply = message('b', 2, 'worker', 'I agree', { causeEventId: 'a' })
        expect(pendingReplyMessages([request, reply, message('notice', 3, 'worker', 'FYI [仅通知]')], 'room')).toEqual([request])
        expect(pendingReplyMessages([request, reply, message('c', 3, 'owner', 'Approved', { causeEventId: 'a' })], 'room')).toEqual([request])
        expect(pendingReplyMessages([request], 'room',new Set(['a']))).toEqual([])
    })
})

describe('owner reply scope', () => {
    it('keeps mixed requests until manual clearing and ignores quoted mentions', () => {
        const request = message('a', 1, 'manager', '@owner @worker please decide [需处理]', {recipientIds:['worker']})
        const worker = message('b', 2, 'worker', 'Done', {causeEventId:'a'})
        const otherRoom = message('c', 3, 'owner', 'Yes', {causeEventId:'a',roomId:'other'})
        const read = message('read', 4, 'owner', '', {causeEventId:'a',kind:'delivery_state_changed' as RoomEvent['kind']})
        expect(pendingReplyMessages([request,worker,otherRoom,read], 'room')).toEqual([request])
        expect(pendingReplyMessages([request,worker,message('d',5,'owner','Yes',{causeEventId:'a'})],'room')).toEqual([request])
        for(const text of ['`@owner` [需处理]','> @owner\n[需处理]','@owner [仅通知]','Unaddressed [需处理]']) {
            expect(pendingReplyMessages([message('e',6,'manager',text)],'room')).toEqual([])
        }
    })
})

describe('owner addressed unread',()=>{
    it('uses the same scope for the sidebar, red dot and manual read button',()=>{
        const owner=message('a',1,'manager','@owner Report [仅通知]')
        const chinese=message('b',2,'worker','@房主请看 [需处理]')
        const others=['@worker action [需处理]','Unaddressed [仅通知]','`@owner` [需处理]','> @owner\n[需处理]','```\n@owner\n```']
            .map((text,i)=>message('x'+i,3+i,'worker',text))
        const foreign={...owner,id:'foreign',roomId:'other'},human=message('human',9,'owner','@owner'),system={...owner,id:'system',kind:'member_added' as RoomEvent['kind']}
        const events=[owner,chinese,...others,foreign,human,system]
        expect(unreadOwnerMessages(events,'room',new Set())).toEqual([owner,chinese])
        expect(unreadOwnerMessages(events,'room',new Set(['a']))).toEqual([chinese])
        expect(events.filter(event=>isOwnerAddressedMessage(event,'room'))).toEqual([owner,chinese])
    })
})

it('bounds Unicode previews, removes only display syntax and preserves the full source',()=>{
 const text='@owner **Result** [report](https://example.org): '+ '中😀'.repeat(100)+' [需处理]'
 const event=message('preview',1,'manager',text)
 const preview=roomMessagePreview(event)
 expect(Array.from(preview)).toHaveLength(100)
 expect(preview.startsWith('Result report:')).toBe(true)
 expect(preview.endsWith('…')).toBe(true)
 expect(preview).not.toContain('https://')
 expect(event.payload.text).toBe(text)
 expect(roomMessagePreview(message('zh',1,'manager','@房主：你好 [仅通知]'))).toBe('你好')
 expect(roomMessagePreview(message('keep',1,'manager','@ownership must stay'))).toBe('@ownership must stay')
 expect(roomMessagePreview(message('img',1,'manager',''))).toBe('Image message')
})
