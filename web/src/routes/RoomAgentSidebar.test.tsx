import {afterEach,beforeEach,it,expect,vi} from 'vitest'
import {cleanup,fireEvent,render,screen,waitFor,within} from '@testing-library/react'
import {QueryClient,QueryClientProvider} from '@tanstack/react-query'
import type {RoomEvent,RoomRecord} from '@hapi/protocol/rooms'
import {RoomAgentSidebar} from './RoomAgentSidebar'
const api=vi.hoisted(()=>({getRoomReplyDismissals:vi.fn(),dismissRoomReplies:vi.fn(),getRoomMessageReads:vi.fn(),markRoomMessagesRead:vi.fn(),markAllRoomMessagesRead:vi.fn()}))
vi.mock('@/lib/app-context',()=>({useAppContext:()=>({api,user:{id:1}})}))
vi.mock('./NativeRoomAgents',()=>({NativeRoomAgents:()=>null}))
const room={id:'room',ownerUserId:1} as RoomRecord
const event=(id:string,seq:number,text:string,roomId='room')=>({id,seq,roomId,kind:'message',actor:{id:'manager',kind:'manager',displayName:'Manager'},payload:{text},createdAt:Date.now(),causeEventId:null,recipientIds:[],commandId:null,externalEventId:null,assignmentId:null,schemaVersion:1}) satisfies RoomEvent
let seen:string[]=[],dismissed:string[]=[]
beforeEach(()=>{
 seen=[];dismissed=[];vi.clearAllMocks()
 api.getRoomReplyDismissals.mockImplementation(async()=>({eventIds:[...dismissed]}))
 api.dismissRoomReplies.mockImplementation(async(_room,input:{eventIds:string[]})=>{dismissed.push(...input.eventIds);return {eventIds:[...dismissed]}})
 api.getRoomMessageReads.mockImplementation(async()=>({eventIds:[...seen]}))
 api.markRoomMessagesRead.mockImplementation(async(_room,ids:string[])=>{seen.push(...ids);return {marked:ids.length}})
})
afterEach(cleanup)
function mount(events:RoomEvent[],onJump=vi.fn()){
 const cache=new QueryClient({defaultOptions:{queries:{retry:false},mutations:{retry:false}}})
 return {...render(<QueryClientProvider client={cache}><RoomAgentSidebar room={room} events={events} onJump={onJump} onClose={()=>{}}/></QueryClientProvider>),onJump}
}
it('shows sender/time/short preview and only Agents/Unread tabs',async()=>{
 const long='@owner **Please decide** '+'中😀'.repeat(150)+' [需处理]'
 const a=event('a',1,long),b=event('b',2,'@owner Another message [仅通知]')
 const {onJump}=mount([a,b,event('internal',3,'@worker Internal'),event('foreign',4,'@owner Foreign','other')])
 fireEvent.click(await screen.findByRole('tab',{name:'Unread 2'}))
 const card=screen.getByRole('article',{name:'Message #1'})
 expect(card.querySelector('time')?.getAttribute('dateTime')).toBe(new Date(a.createdAt).toISOString())
 expect(card.textContent?.length).toBeLessThan(long.length)
 fireEvent.click(within(card).getByRole('button',{name:'Open message #1'}));expect(onJump).toHaveBeenCalledWith('a')
 fireEvent.click(within(card).getByRole('button',{name:'Mark message #1 as read'}))
 await waitFor(()=>expect(screen.queryByRole('article',{name:'Message #1'})).toBeNull())
 expect(screen.getByRole('tab',{name:'Unread 1'})).toBeTruthy()
 expect(screen.queryByRole('tab',{name:/To reply/})).toBeNull()
 expect(api.getRoomReplyDismissals).not.toHaveBeenCalled()
})
it('retains unread item and shows a failed read result',async()=>{
 api.markRoomMessagesRead.mockRejectedValueOnce(Error('Read could not be saved'))
 mount([event('a',1,'@owner Report [仅通知]')])
 fireEvent.click(await screen.findByRole('tab',{name:'Unread 1'}))
 fireEvent.click(screen.getByRole('button',{name:'Mark message #1 as read'}))
 expect(await screen.findByRole('alert')).toHaveTextContent('Read could not be saved')
 expect(screen.getByRole('article',{name:'Message #1'})).toBeTruthy()
})
it('normal replies do not infer read state or call reply bookkeeping',async()=>{
 const a=event('a',1,'@owner Decide [需处理]'),reply={...event('b',2,'Yes'),actor:{id:'human:1',kind:'human' as const,displayName:'You'},causeEventId:'a'}
 mount([a,reply]);fireEvent.click(await screen.findByRole('tab',{name:'Unread 1'}))
 expect(screen.getByRole('article',{name:'Message #1'})).toBeTruthy()
 expect(api.markRoomMessagesRead).not.toHaveBeenCalled()
 expect(api.getRoomReplyDismissals).not.toHaveBeenCalled()
 expect(api.dismissRoomReplies).not.toHaveBeenCalled()
})
