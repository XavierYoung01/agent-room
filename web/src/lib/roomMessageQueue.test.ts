import { describe, expect, it } from 'vitest'
import type { RoomEvent, RoomMember } from '@hapi/protocol/rooms'
import type { RoomMessageReader } from '@hapi/protocol/roomMessageReads'
import { queuedRoomRecipients } from './roomMessageQueue'

describe('visible Room queue', () => {
    const event = { id:'message',roomId:'room',kind:'message',actor:{kind:'human'},recipientIds:['agent'] } as RoomEvent
    const members = [{id:'agent',executionBackend:'native-hapi'}] as RoomMember[]
    const receipt = (state:string, seq=1, roomId='room') => ({...event,roomId,causeEventId:event.id,seq,recipientIds:['agent'],payload:{state}} as RoomEvent)
    it('stays queued through transport acceptance and clears only on the same message reader proof', () => {
        for (const state of ['pending','sending','accepted']) expect(queuedRoomRecipients(event,members,[receipt(state)],[])).toEqual(members)
        const read = {eventId:event.id,memberId:'agent'} as RoomMessageReader
        expect(queuedRoomRecipients(event,members,[receipt('accepted')],[read])).toEqual([])
        expect(queuedRoomRecipients(event,members,[receipt('accepted')],[{...read,eventId:'other'}])).toEqual(members)
    })
    it('does not call failed, canceled or unknown deliveries queued, or use another Room receipt', () => {
        for (const state of ['failed','canceled','unknown']) expect(queuedRoomRecipients(event,members,[receipt('pending'),receipt(state,2)],[])).toEqual([])
        expect(queuedRoomRecipients(event,members,[receipt('accepted',1,'other')],[])).toEqual([])
        expect(queuedRoomRecipients({...event,actor:{...event.actor,kind:'worker'}},members,[receipt('accepted')],[])).toEqual([])
    })
})
