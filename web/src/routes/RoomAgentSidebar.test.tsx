import {afterEach,beforeEach,it,expect,vi} from 'vitest'
import {cleanup,fireEvent,render,screen,waitFor,within} from '@testing-library/react'
import {QueryClient,QueryClientProvider} from '@tanstack/react-query'
import type {RoomEvent,RoomRecord} from '@hapi/protocol/rooms'
import {RoomMessageStar, useRoomMessageStars} from './RoomMessageStar'
import {RoomAgentSidebar} from './RoomAgentSidebar'
const api=vi.hoisted(()=>({getRoomReplyDismissals:vi.fn(),dismissRoomReplies:vi.fn(),getRoomMessageReads:vi.fn(),markRoomMessagesRead:vi.fn(),markAllRoomMessagesRead:vi.fn(),getRoomMessageStars:vi.fn(),setRoomMessageStar:vi.fn()}))
vi.mock('@/lib/app-context',()=>({useAppContext:()=>({api,user:{id:1}})}))
vi.mock('./NativeRoomAgents',()=>({NativeRoomAgents:()=>null}))
const room={id:'room',ownerUserId:1} as RoomRecord
const event=(id:string,seq:number,text:string,roomId='room')=>({id,seq,roomId,kind:'message',actor:{id:'manager',kind:'manager',displayName:'Manager'},payload:{text},createdAt:Date.now(),causeEventId:null,recipientIds:[],commandId:null,externalEventId:null,assignmentId:null,schemaVersion:1}) satisfies RoomEvent
let seen:string[]=[],dismissed:string[]=[],starred:string[]=[]
beforeEach(()=>{
 seen=[];dismissed=[];starred=[];vi.clearAllMocks()
 api.getRoomReplyDismissals.mockImplementation(async()=>({eventIds:[...dismissed]}))
 api.dismissRoomReplies.mockImplementation(async(_room,input:{eventIds:string[]})=>{dismissed.push(...input.eventIds);return {eventIds:[...dismissed]}})
 api.getRoomMessageReads.mockImplementation(async()=>({eventIds:[...seen]}))
 api.getRoomMessageStars.mockImplementation(async()=>({eventIds:[...starred]}))
 api.setRoomMessageStar.mockImplementation(async(_room,id:string,save:boolean)=>{
  starred=save?[id,...starred.filter(value=>value!==id)]:starred.filter(value=>value!==id)
  return {eventIds:[...starred]}
 })
 api.markAllRoomMessagesRead.mockImplementation(async()=>{seen=['a','b'];return {marked:2}})
 api.markRoomMessagesRead.mockImplementation(async(_room,ids:string[])=>{seen.push(...ids);return {marked:ids.length}})
})
afterEach(cleanup)
function MessageBubble() {
 const stars=useRoomMessageStars('room',true)
 return <div aria-label="Timeline">{stars.data?<RoomMessageStar roomId="room" eventId="a" starred={stars.data.eventIds.includes('a')}/>:null}</div>
}
function mount(events:RoomEvent[],onJump=vi.fn(),withBubble=false){
 const cache=new QueryClient({defaultOptions:{queries:{retry:false},mutations:{retry:false}}})
 return {...render(<QueryClientProvider client={cache}><RoomAgentSidebar room={room} events={events} onJump={onJump} onClose={()=>{}}/>{withBubble?<MessageBubble/>:null}</QueryClientProvider>),onJump}
}
it('shows sender/time/short preview and only Agents and Messages tabs',async()=>{
 const long='@owner **Please decide** '+'中😀'.repeat(150)+' [需处理]'
 const a=event('a',1,long),b=event('b',2,'@owner Another message [仅通知]')
 const {onJump}=mount([a,b,event('internal',3,'@worker Internal'),event('foreign',4,'@owner Foreign','other')])
 fireEvent.click(await screen.findByRole('tab',{name:'Messages 2 Unread'}))
 const card=screen.getByRole('article',{name:'Message #1'})
 expect(card.querySelector('time')?.getAttribute('dateTime')).toBe(new Date(a.createdAt).toISOString())
 expect(card.textContent?.length).toBeLessThan(long.length)
 fireEvent.click(within(card).getByRole('button',{name:'Open message #1'}));expect(onJump).toHaveBeenCalledWith('a')
 fireEvent.click(within(card).getByRole('button',{name:'Mark message #1 as read'}))
 await waitFor(()=>expect(screen.queryByRole('article',{name:'Message #1'})).toBeNull())
 expect(screen.getByRole('tab',{name:'Messages 1 Unread'})).toBeTruthy()
 expect(screen.queryByRole('tab',{name:/To reply/})).toBeNull()
 expect(api.getRoomReplyDismissals).not.toHaveBeenCalled()
})
it('retains unread item and shows a failed read result',async()=>{
 api.markRoomMessagesRead.mockRejectedValueOnce(Error('Read could not be saved'))
 mount([event('a',1,'@owner Report [仅通知]')])
 fireEvent.click(await screen.findByRole('tab',{name:'Messages 1 Unread'}))
 fireEvent.click(screen.getByRole('button',{name:'Mark message #1 as read'}))
 expect(await screen.findByRole('alert')).toHaveTextContent('Read could not be saved')
 expect(screen.getByRole('article',{name:'Message #1'})).toBeTruthy()
})
it('normal replies do not infer read state or call reply bookkeeping',async()=>{
 const a=event('a',1,'@owner Decide [需处理]'),reply={...event('b',2,'Yes'),actor:{id:'human:1',kind:'human' as const,displayName:'You'},causeEventId:'a'}
 mount([a,reply]);fireEvent.click(await screen.findByRole('tab',{name:'Messages 1 Unread'}))
 expect(screen.getByRole('article',{name:'Message #1'})).toBeTruthy()
 expect(api.markRoomMessagesRead).not.toHaveBeenCalled()
 expect(api.getRoomReplyDismissals).not.toHaveBeenCalled()
 expect(api.dismissRoomReplies).not.toHaveBeenCalled()
})

it('moves one card between sections and shares stars with the timeline', async () => {
    const events = [event('a', 1, '@owner Earlier message'), event('b', 2, '@owner Latest message')]
    const first = mount(events, vi.fn(), true)
    fireEvent.click(await screen.findByRole('tab', { name: 'Messages 2 Unread' }))
    const unread = screen.getByRole('region', { name: 'Unread messages' })
    const saved = screen.getByRole('region', { name: 'Starred' })
    const bubble = within(screen.getByLabelText('Timeline'))
    const firstCard = within(unread).getByRole('article', { name: 'Message #1' })
    fireEvent.click(await within(firstCard).findByRole('button', { name: 'Star message', pressed: false }))
    const starredCard = await within(saved).findByRole('article', { name: 'Message #1' })
    expect(within(unread).queryByRole('article', { name: 'Message #1' })).toBeNull()
    expect(within(starredCard).getByRole('img', { name: 'Unread message' })).toBeTruthy()
    expect(screen.getByRole('tab', { name: 'Messages 2 Unread' })).toBeTruthy()

    fireEvent.click(bubble.getByRole('button', { name: 'Star message', pressed: true }))
    await within(unread).findByRole('article', { name: 'Message #1' })
    fireEvent.click(bubble.getByRole('button', { name: 'Star message', pressed: false }))
    await within(saved).findByRole('article', { name: 'Message #1' })
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }))
    await waitFor(() => expect(screen.getByRole('tab', { name: 'Messages' })).toBeTruthy())
    expect(within(saved).getByRole('article', { name: 'Message #1' })).toBeTruthy()

    first.unmount()
    const reopened = mount(events)
    fireEvent.click(screen.getByRole('tab', { name: 'Messages' }))
    const reopenedCard = await within(screen.getByRole('region', { name: 'Starred' })).findByRole('article', { name: 'Message #1' })
    fireEvent.click(within(reopenedCard).getByRole('button', { name: 'Open message #1' }))
    expect(reopened.onJump).toHaveBeenCalledWith('a')
    fireEvent.click(within(reopenedCard).getByRole('button', { name: 'Star message', pressed: true }))
    await waitFor(() => expect(screen.queryByRole('article', { name: 'Message #1' })).toBeNull())
})

it('keeps the previous section and star state when saving fails', async () => {
    api.setRoomMessageStar.mockRejectedValueOnce(new Error('Save failed'))
    mount([event('a', 1, '@owner Report')])
    fireEvent.click(await screen.findByRole('tab', { name: 'Messages 1 Unread' }))
    const card = within(screen.getByRole('region', { name: 'Unread messages' })).getByRole('article')
    fireEvent.click(await within(card).findByRole('button', { name: 'Star message', pressed: false }))
    expect(await within(card).findByRole('alert')).toHaveTextContent('Could not save star')
    expect(within(card).getByRole('button', { name: 'Star message', pressed: false })).toBeTruthy()
})

it('keeps older stars and unread previews outside the timeline without duplicating recent messages', async () => {
    seen = ['old']
    starred = ['old']
    const latest = event('latest', 5000, '@owner recent')
    api.getRoomMessageReads.mockResolvedValueOnce({
        eventIds: seen,
        inbox: [event('old', 1, 'Saved preview'), event('unread', 2, 'Preview before the mention'), latest]
    })
    const { onJump } = mount([latest])
    fireEvent.click(await screen.findByRole('tab', { name: 'Messages 2 Unread' }))
    expect(screen.getAllByRole('article')).toHaveLength(3)
    expect(within(screen.getByRole('region', { name: 'Unread messages' })).getByText('Preview before the mention')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Open message #1' }))
    expect(onJump).toHaveBeenCalledWith('old')
})
