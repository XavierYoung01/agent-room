import {afterEach,it,expect,vi} from 'vitest'
import {cleanup,fireEvent,render,screen} from '@testing-library/react'
import type {RoomEvent} from '@hapi/protocol/rooms'
import {RoomSupervision} from './RoomSupervision'
afterEach(cleanup)
it('groups round/source/wake/member observations, hides ready and retains raw details',()=>{
 const text='[Supervision round 4] Owner message #15 is under supervision.\n- @manager (manager): Room member state ready; last Room message #13 8 min ago; deliveries pending 0, sending 0, unknown 0; bound native session limit unknown\n- @worker (worker): Room member state held; no Room message recorded; deliveries pending 2, sending 1, unknown 1; bound native session limit limited\nROOM_SUPERVISION_V1 secret-operation-id'
 const event:RoomEvent={id:'check',seq:16,roomId:'room',kind:'reminder_received',actor:{id:'system',kind:'system',displayName:'Supervision'},createdAt:Date.now(),commandId:null,externalEventId:null,assignmentId:null,causeEventId:null,recipientIds:[],schemaVersion:1,payload:{provider:'room-supervision',cycle:4,wakeState:'queued',text}}
 const source:RoomEvent={...event,id:'original',seq:15,kind:'message',payload:{text:'Owner request'}},onJump=vi.fn()
 const {rerender}=render(<RoomSupervision event={event} events={[source]} onJump={onJump}/>)
 expect(screen.getByRole('region',{name:'Supervision round 4'})).toBeTruthy()
 expect(screen.getByText('Manager check queued')).toBeTruthy()
 expect(screen.queryByText('Room: ready')).toBeNull()
 expect(screen.getByText('Last message 8 min ago')).toBeTruthy()
 expect(screen.getByText('2 queued')).toBeTruthy()
 expect(screen.getByText('1 sending')).toBeTruthy()
 expect(screen.getByText('1 need checking')).toBeTruthy()
 expect(screen.getByText('Owner control')).toBeTruthy()
 fireEvent.click(screen.getByRole('button',{name:'Following #15'}));expect(onJump).toHaveBeenCalledWith('original')
 const details=screen.getByText('Details').closest('details')!
 expect(details.open).toBe(false)
 fireEvent.click(screen.getByText('Details'))
 expect(details.querySelector('pre')?.textContent).toBe(text)
 expect(event.payload.text).toBe(text)
 rerender(<RoomSupervision event={event} events={[]} onJump={onJump}/>)
 fireEvent.click(screen.getByRole('button',{name:'Following #15'}))
 expect(onJump).toHaveBeenLastCalledWith('15')
})
