import {afterEach,beforeEach,describe,it,expect,vi} from 'vitest'
import {cleanup,render,screen,fireEvent,waitFor} from '@testing-library/react'
import {QueryClient,QueryClientProvider} from '@tanstack/react-query'
import type {NativeRoomMember} from './NativeRoomAgents'
const f=vi.hoisted(()=>({api:{forRoomAgent:vi.fn(),nativeRoom:vi.fn()},session:{id:'session',active:true,thinking:true,agentState:{requests:{}}},error:vi.fn(),close:vi.fn()}))
vi.mock('@/lib/app-context',()=>({useAppContext:()=>({api:f.api})}))
vi.mock('@/hooks/queries/useSession',()=>({useSession:()=>({session:f.session,refetch:vi.fn()})}))
vi.mock('@/hooks/queries/useMessages',()=>({useMessages:()=>({messages:[],refetch:vi.fn()})}))
vi.mock('@/components/NativeConversationDetails',()=>({NativeConversationDetails:()=>null}))
vi.mock('@/components/SessionChat',()=>({SessionChat:({api,roomHeader}:{api:{approvePermission:Function;denyPermission:Function};roomHeader:React.ReactNode})=><>{roomHeader}<button onClick={()=>void api.approvePermission('session','request').catch(f.error)}>Allow tool</button><button onClick={()=>void api.denyPermission('session','request').catch(f.error)}>Deny tool</button></>}))
import {NativeConversation} from './NativeRoomAgents'
const member={id:'member',displayName:'Agent',sessionId:'session',controlEpoch:7,automationHeld:false,provider:'claude',state:'ready'} as NativeRoomMember
const prompt='Take control to answer this request. Then choose Allow or Deny again.'
const make=(m=member)=>{
 const client=new QueryClient({defaultOptions:{queries:{retry:false}}})
 const ui=(value:NativeRoomMember)=><QueryClientProvider client={client}><NativeConversation roomId="room" member={value} onClose={f.close} restoreFocus={()=>{}}/></QueryClientProvider>
 return {client,ui,...render(ui(m))}
}
beforeEach(()=>{vi.clearAllMocks();f.api.forRoomAgent.mockReturnValue({});f.api.nativeRoom.mockResolvedValue({})})
afterEach(cleanup)
describe('Native request control prompt',()=>{
 it('offers Take control without sending/replaying the answer',async()=>{
  const view=make();fireEvent.click(screen.getByRole('button',{name:'Allow tool'}));await screen.findByText(prompt)
  expect(f.api.nativeRoom).not.toHaveBeenCalled()
  fireEvent.click(screen.getAllByRole('button',{name:'Take control'})[0])
  await waitFor(()=>expect(f.api.nativeRoom).toHaveBeenCalledTimes(1))
  expect(f.api.nativeRoom).toHaveBeenCalledWith('room','agents/member/control',{held:true,expectedControlEpoch:7})
  view.rerender(view.ui({...member,automationHeld:true}))
  await waitFor(()=>expect(screen.queryByText(prompt)).toBeNull());expect(f.api.nativeRoom).toHaveBeenCalledTimes(1)
  fireEvent.click(screen.getByRole('button',{name:'Allow tool'}));await waitFor(()=>expect(f.api.nativeRoom).toHaveBeenCalledTimes(2))
  expect(f.api.nativeRoom).toHaveBeenLastCalledWith('room','agents/member/requests/request/answer',{expectedControlEpoch:7,decision:'approved'});view.client.clear()
 })
 it('requires control before Deny too',async()=>{
  const view=make();fireEvent.click(screen.getByRole('button',{name:'Deny tool'}));await screen.findByText(prompt)
  expect(f.api.nativeRoom).not.toHaveBeenCalled();view.client.clear()
 })
 it('handles control lost after the UI snapshot without retrying',async()=>{
  f.api.nativeRoom.mockRejectedValueOnce(new Error('Take control before answering a request'))
  const view=make({...member,automationHeld:true});fireEvent.click(screen.getByRole('button',{name:'Allow tool'}));await screen.findByText(prompt)
  expect(f.api.nativeRoom).toHaveBeenCalledTimes(1);expect(f.error).toHaveBeenCalled();view.client.clear()
 })
})

describe('Closing a native conversation releases control',()=>{
 it('releases only the held member and epoch before closing, never sends input',async()=>{
  const view=make({...member,automationHeld:true})
  fireEvent.click(screen.getByRole('button',{name:'Back to Room'}))
  await waitFor(()=>expect(f.close).toHaveBeenCalledOnce())
  expect(f.api.nativeRoom).toHaveBeenCalledExactlyOnceWith('room','agents/member/control',{held:false,expectedControlEpoch:7})
  view.client.clear()
 })
 it('closes without a control mutation when it has no control',async()=>{
  const view=make();fireEvent.click(screen.getByRole('button',{name:'Back to Room'}))
  await waitFor(()=>expect(f.close).toHaveBeenCalledOnce())
  expect(f.api.nativeRoom).not.toHaveBeenCalled();view.client.clear()
 })
 it('keeps the chat open after a rejected release and does not retry a new epoch',async()=>{
  f.api.nativeRoom.mockRejectedValueOnce(new Error('Native member session identity changed'))
  const view=make({...member,automationHeld:true})
  fireEvent.click(screen.getByRole('button',{name:'Back to Room'}))
  await screen.findByText(/Could not release control. Chat remains open/)
  expect(f.close).not.toHaveBeenCalled();expect(f.api.nativeRoom).toHaveBeenCalledTimes(1)
  expect(f.api.nativeRoom.mock.calls[0][2]).toEqual({held:false,expectedControlEpoch:7});view.client.clear()
 })
 it('makes repeated close gestures a single release while waiting for its response',async()=>{
  let settle!:()=>void
  f.api.nativeRoom.mockImplementationOnce(()=>new Promise<void>(resolve=>{settle=resolve}))
  const view=make({...member,automationHeld:true})
  fireEvent.click(screen.getByRole('button',{name:'Back to Room'}))
  await screen.findByRole('button',{name:'Releasing…'})
  fireEvent.keyDown(document,{key:'Escape',code:'Escape'})
  expect(f.api.nativeRoom).toHaveBeenCalledTimes(1);expect(f.close).not.toHaveBeenCalled()
  settle();await waitFor(()=>expect(f.close).toHaveBeenCalledOnce());view.client.clear()
 })
 it('releases a just-acquired control even before the next Room snapshot arrives',async()=>{
  const view=make();fireEvent.click(screen.getByRole('button',{name:'Take control'}))
  await waitFor(()=>expect(f.api.nativeRoom).toHaveBeenCalledTimes(1))
  await waitFor(()=>expect(screen.getByRole('button',{name:'Back to Room'})).not.toBeDisabled())
  fireEvent.click(screen.getByRole('button',{name:'Back to Room'}))
  await waitFor(()=>expect(f.close).toHaveBeenCalledOnce())
  expect(f.api.nativeRoom).toHaveBeenLastCalledWith('room','agents/member/control',{held:false,expectedControlEpoch:7});view.client.clear()
 })
})
