import {afterEach,expect,it} from 'vitest'
import {cleanup,render,screen} from '@testing-library/react'
import type {RoomEvent} from '@hapi/protocol/rooms'
import {RoomCompletionNotice} from './RoomCompletionNotice'
afterEach(cleanup)
const event:RoomEvent={id:'report',roomId:'room',seq:12,kind:'completion_reported',actor:{id:'worker',kind:'worker',displayName:'Task Agent'},payload:{status:'completed',outcome:'Repeated full report and raw tool details <script>bad()</script>'},commandId:null,externalEventId:null,assignmentId:null,causeEventId:null,recipientIds:[],createdAt:Date.now(),schemaVersion:1}
it('presents completion as a folded record while preserving original outcome',()=>{
 render(<RoomCompletionNotice event={event}/>)
 const details=screen.getByLabelText('Task report record') as HTMLDetailsElement
 expect(details.open).toBe(false)
 expect(details.querySelector('summary')?.textContent).toContain('Task Agent reported task completion.')
 expect(details.querySelector('summary')?.textContent).not.toContain('Repeated full report')
 expect(details.querySelector('pre')).not.toBeVisible()
 expect(details.querySelector('pre')?.textContent).toBe(event.payload.outcome)
 expect(document.querySelector('script')).toBeNull()
 expect(screen.getByText('Submitted for Manager review.')).toBeTruthy()
})
it('distinguishes blocked and partial without claiming closure or acceptance',()=>{
 const {rerender}=render(<RoomCompletionNotice event={{...event,payload:{...event.payload,status:'blocked'}}}/>)
 expect(screen.getByText(/reported a task blocker/)).toBeTruthy()
 rerender(<RoomCompletionNotice event={{...event,payload:{...event.payload,status:'partial'}}}/>)
 expect(screen.getByText(/submitted a partial task report/)).toBeTruthy()
 expect(screen.queryByText(/accepted|closed/i)).toBeNull()
})
