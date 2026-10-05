import { describe, expect, it } from 'vitest'
import type { RoomEvent } from '@hapi/protocol/rooms'
import { supervisionPresentation } from './roomSupervision'
const event = { kind: 'reminder_received', payload: { provider: 'room-supervision', cycle: 1, wakeState: 'queued', text: `@manager [Supervision round 1] Owner message #15 is under supervision until you cancel it.
- @manager (manager): Room member state ready; last Room message #13 8 min ago; deliveries pending 0, sending 0, unknown 0; bound native session limit unknown
- @worker (worker): Room member state held; no Room message recorded; deliveries pending 2, sending 0, unknown 1; bound native session limit limited
ROOM_SUPERVISION_V1 {"action":"cancel"}` } } as unknown as RoomEvent
describe('supervision presentation', () => {
    it('shows source and observed membership facts, not a guessed native turn', () => {
        expect(supervisionPresentation(event)).toEqual({ round: 1, sourceSeq: 15, wake: 'Queued', wakeDescription: 'Manager check queued', members: [
            { name: 'manager', state: 'ready', lastMessage: '8 min ago', pending: 0, sending: 0, uncertain: 0, limited: false },
            { name: 'worker', state: 'Owner control', lastMessage: 'No message yet', pending: 2, sending: 0, uncertain: 1, limited: true }
        ] })
    })
    it('preserves machine instructions and handles cancellation separately', () => {
        supervisionPresentation(event)
        expect(event.payload.text).toContain('ROOM_SUPERVISION_V1')
        expect(supervisionPresentation({ ...event, payload: { ...event.payload, action: 'cancelled' } })).toBeNull()
        expect(supervisionPresentation({ ...event, kind: 'message' })).toBeNull()
    })
})

it('explains deferred wakes and retains sending counters without changing source text',()=>{
 const deferred={...event,payload:{...event.payload,wakeState:'deferred',text:String(event.payload.text).replace('sending 0','sending 3')+'\nManager wake: deferred; prior supervision delivery is pending, sending or unknown'}}
 expect(supervisionPresentation(deferred)?.wakeDescription).toBe('Waiting for the previous check to be delivered')
 expect(supervisionPresentation(deferred)?.members[0].sending).toBe(3)
 expect(supervisionPresentation({...deferred,payload:{...deferred.payload,text:String(event.payload.text)}})?.wakeDescription).toBe('Manager unavailable or under owner control')
})
