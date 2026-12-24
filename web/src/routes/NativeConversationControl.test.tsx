import {afterEach,beforeEach,describe,it,expect,vi} from 'vitest'
import {cleanup,render,screen,fireEvent,waitFor,act} from '@testing-library/react'
import {StrictMode,type ComponentProps} from 'react'
import {QueryClient,QueryClientProvider} from '@tanstack/react-query'
import type {NativeRoomMember} from './NativeRoomAgents'
import type {SessionChat} from '@/components/SessionChat'
const f=vi.hoisted(()=>({api:{forRoomAgent:vi.fn(),nativeRoom:vi.fn()},session:{id:'session',active:true,thinking:true,thinkingAt:1,activeTurnStartedAt:1,agentState:{requests:{}}},chat:vi.fn(),props:null as ComponentProps<typeof SessionChat>|null,error:vi.fn(),close:vi.fn(),settings:vi.fn()}))
vi.mock('@/lib/app-context',()=>({useAppContext:()=>({api:f.api})}))
vi.mock('@/hooks/queries/useSession',()=>({useSession:()=>({session:f.session,refetch:vi.fn()})}))
vi.mock('@/hooks/queries/useMessages',()=>({useMessages:()=>({messages:[],refetch:vi.fn(async()=>{})})}))
vi.mock('@/components/NativeConversationDetails',()=>({NativeConversationDetails:()=>null}))
vi.mock('@/components/SessionChat',()=>({SessionChat:(props:ComponentProps<typeof SessionChat>)=>{f.chat(props.api);f.props=props;return <>{props.roomHeader}<button onClick={()=>void props.api.approvePermission('session','request').catch(f.error)}>Allow tool</button><button onClick={()=>void props.api.denyPermission('session','request').catch(f.error)}>Deny tool</button></>}}))
import {NativeConversation} from './NativeRoomAgents'
const member={id:'member',displayName:'Agent',sessionId:'session',controlEpoch:7,automationHeld:false,provider:'claude',state:'ready'} as NativeRoomMember
const make=(m=member)=>{
 const client=new QueryClient({defaultOptions:{queries:{retry:false}}})
 const ui=(value:NativeRoomMember)=><QueryClientProvider client={client}><NativeConversation roomId="room" member={value} onClose={f.close} restoreFocus={()=>{}} onSettings={f.settings}/></QueryClientProvider>
 return {client,ui,...render(ui(m))}
}
const ready=()=>waitFor(()=>expect(screen.getByRole('switch',{name:'Room'})).not.toBeDisabled())
beforeEach(()=>{vi.clearAllMocks();Object.assign(f.session,{active:true,thinking:true,thinkingAt:1,activeTurnStartedAt:1});f.api.forRoomAgent.mockReturnValue({});f.api.nativeRoom.mockResolvedValue({state:'accepted',controlUpdatedAt:10})})
afterEach(async()=>{cleanup();await act(async()=>{})})
it('keeps media API stable across live turn updates while Stop uses the newest turn',async()=>{
 f.api.forRoomAgent.mockReturnValue({getSession:async()=>({session:{...f.session,thinking:false}})})
 const view=make({...member,automationHeld:true});await ready();const api=f.chat.mock.calls.at(-1)![0]
 for(const time of [2,3,99]){
  f.session.thinkingAt=time;f.session.activeTurnStartedAt=time
  view.rerender(view.ui({...member,automationHeld:true}))
  expect(f.chat.mock.calls.at(-1)![0]).toBe(api)
 }
 await act(async()=>api.abortSession('session'))
 expect(f.api.nativeRoom).toHaveBeenCalledWith('room','agents/member/turn/abort',{expectedControlEpoch:7,expectedThinkingAt:99});view.client.clear()
})
describe('Native chat automatic control and Room switch',()=>{
 it('pauses Room input once on opening, with Room off and no manual takeover button',async()=>{
  const view=make();await ready()
  expect(f.api.nativeRoom).toHaveBeenCalledExactlyOnceWith('room','agents/member/control',{held:true,expectedControlEpoch:7})
  expect(screen.getByRole('switch',{name:'Room'})).toHaveAttribute('aria-checked','false')
  expect(screen.queryByRole('button',{name:'Take control'})).toBeNull()
  view.rerender(view.ui({...member}));expect(f.api.nativeRoom).toHaveBeenCalledTimes(1);view.client.clear()
 })
 it('allows direct input, answers and Stop with Room enabled, and can pause Room again',async()=>{
  f.api.forRoomAgent.mockReturnValue({getSession:async()=>({session:{...f.session,thinking:false}})})
  const view=make();await ready();fireEvent.click(screen.getByRole('switch',{name:'Room'}));await ready()
  expect(screen.getByRole('switch',{name:'Room'})).toHaveAttribute('aria-checked','true')
  expect(f.api.nativeRoom).toHaveBeenLastCalledWith('room','agents/member/control',{held:false,expectedControlEpoch:7})
  await act(async()=>{expect(await f.props!.onSend('private words')).toHaveProperty('attemptId')})
  expect(f.api.nativeRoom).toHaveBeenLastCalledWith('room','agents/member/input',expect.objectContaining({text:'private words',expectedControlEpoch:7}))
  fireEvent.click(screen.getByRole('button',{name:'Allow tool'}));await waitFor(()=>expect(f.api.nativeRoom).toHaveBeenLastCalledWith('room','agents/member/requests/request/answer',{expectedControlEpoch:7,decision:'approved'}))
  await act(async()=>f.props!.api.abortSession('session'));expect(f.api.nativeRoom).toHaveBeenLastCalledWith('room','agents/member/turn/abort',{expectedControlEpoch:7,expectedThinkingAt:1})
  fireEvent.click(screen.getByRole('switch',{name:'Room'}));await ready();expect(screen.getByRole('switch',{name:'Room'})).toHaveAttribute('aria-checked','false');view.client.clear()
 })
 it('keeps rejected text as composer recovery without sending while initial control is pending',async()=>{
  let settle!:(value:unknown)=>void;f.api.nativeRoom.mockImplementationOnce(()=>new Promise(resolve=>{settle=resolve}))
  const view=make();await waitFor(()=>expect(f.api.nativeRoom).toHaveBeenCalledTimes(1))
  await act(async()=>{expect(await f.props!.onSend('keep this draft')).toBe(false)})
  expect(f.props!.sendError).toMatchObject({text:'keep this draft',mutationStarted:false,restoreSuppressed:false});expect(f.api.nativeRoom).toHaveBeenCalledTimes(1)
  await act(async()=>settle({}));await ready();view.client.clear()
 })
 it('recovers an async rejected/uncertain send without automatic replay',async()=>{
  const view=make();await ready();f.api.nativeRoom.mockRejectedValueOnce(new Error('Input is uncertain. Inspect the conversation; do not resend automatically.'))
  await act(async()=>{expect(await f.props!.onSend('my original message')).toBe(false)})
  expect(f.props!.sendError).toMatchObject({text:'my original message',mutationStarted:true,restoreSuppressed:false})
  const count=f.api.nativeRoom.mock.calls.length;view.rerender(view.ui({...member}));expect(f.api.nativeRoom).toHaveBeenCalledTimes(count)
  await act(async()=>f.props!.onSuppressSendErrorRestore?.(f.props!.sendError!.id));expect(f.props!.sendError?.restoreSuppressed).toBe(true);view.client.clear()
 })
 it('does not send or auto-retry after an opening error; explicit Retry only pauses Room',async()=>{
  f.api.nativeRoom.mockRejectedValueOnce(new Error('A Room delivery is settling'))
  const view=make();await screen.findByText('Could not open chat controls. Try again.')
  await act(async()=>{expect(await f.props!.onSend('not yet')).toBe(false)})
  expect(f.api.nativeRoom).toHaveBeenCalledTimes(1)
  fireEvent.click(screen.getByRole('button',{name:'Retry'}));await ready();expect(f.api.nativeRoom).toHaveBeenCalledTimes(2)
  expect(f.props!.sendError?.text).toBe('not yet');view.client.clear()
 })
 it('releases a possibly applied opening hold after a lost response, without replaying input',async()=>{
  f.api.nativeRoom.mockRejectedValueOnce(new Error('Network response lost'))
  const view=make();await screen.findByText('Could not open chat controls. Try again.')
  fireEvent.click(screen.getByRole('button',{name:'Close'}));await waitFor(()=>expect(f.close).toHaveBeenCalledOnce())
  expect(f.api.nativeRoom).toHaveBeenLastCalledWith('room','agents/member/control',{held:false,expectedControlEpoch:7})
  expect(f.api.nativeRoom).toHaveBeenCalledTimes(2);view.client.clear()
 })
 it('rejects actions on a changed epoch, without acquiring or releasing that new identity',async()=>{
  const view=make();await ready();view.rerender(view.ui({...member,controlEpoch:8}))
  await screen.findByText('Agent changed. Close and reopen this chat.')
  await act(async()=>{expect(await f.props!.onSend('stale draft')).toBe(false)})
  fireEvent.click(screen.getByRole('button',{name:'Close'}));await waitFor(()=>expect(f.close).toHaveBeenCalledOnce())
  expect(f.api.nativeRoom).toHaveBeenCalledTimes(1);view.client.clear()
 })
})
describe('Closing releases only the same native chat',()=>{
 it('releases a just-acquired hold before the next Room snapshot, never sends input',async()=>{
  const view=make();await ready();fireEvent.click(screen.getByRole('button',{name:'Close'}));await waitFor(()=>expect(f.close).toHaveBeenCalledOnce())
  expect(f.api.nativeRoom).toHaveBeenLastCalledWith('room','agents/member/control',{held:false,expectedControlEpoch:7});expect(f.api.nativeRoom).toHaveBeenCalledTimes(2);view.client.clear()
 })
 it('closes without another mutation if Room input is already enabled',async()=>{
  const view=make();await ready();fireEvent.click(screen.getByRole('switch',{name:'Room'}));await ready()
  fireEvent.click(screen.getByRole('button',{name:'Close'}));await waitFor(()=>expect(f.close).toHaveBeenCalledOnce());expect(f.api.nativeRoom).toHaveBeenCalledTimes(2);view.client.clear()
 })
 it('keeps the chat open on failed release and serializes repeated close gestures',async()=>{
  const view=make({...member,automationHeld:true});await ready();f.api.nativeRoom.mockRejectedValueOnce(new Error('Native member session identity changed'))
  fireEvent.click(screen.getByRole('button',{name:'Close'}));await screen.findByText(/Could not release control. Chat remains open/);expect(f.close).not.toHaveBeenCalled()
  let settle!:()=>void;f.api.nativeRoom.mockImplementationOnce(()=>new Promise<void>(resolve=>{settle=resolve}))
  fireEvent.click(screen.getByRole('button',{name:'Close'}));await screen.findByRole('button',{name:'Releasing…'});fireEvent.keyDown(document,{key:'Escape',code:'Escape'})
  expect(f.api.nativeRoom).toHaveBeenCalledTimes(3);await act(async()=>settle());await waitFor(()=>expect(f.close).toHaveBeenCalledOnce());view.client.clear()
 })
})

it('exposes settings only through the composer and keeps the native abort API',async()=>{
 const view=make();await ready()
 expect(screen.queryByRole('button',{name:'Settings'})).toBeNull()
 expect(screen.queryByRole('button',{name:'Stop output'})).toBeNull()
 expect(f.props!.api.abortSession).toBeTypeOf('function')
 f.props!.onOpenSettings?.();expect(f.settings).toHaveBeenCalledOnce();view.client.clear()
})


describe('Private control lifecycle cleanup',()=>{
 it('releases an acquired hold even when a stale Room snapshot reports it as released',async()=>{
  const view=make();await ready();view.rerender(view.ui({...member,automationHeld:true}));view.rerender(view.ui({...member,automationHeld:false}))
  expect(screen.getByRole('switch',{name:'Room'})).toHaveAttribute('aria-checked','false')
  fireEvent.click(screen.getByRole('button',{name:'Close'}));await waitFor(()=>expect(f.close).toHaveBeenCalledOnce())
  expect(f.api.nativeRoom).toHaveBeenLastCalledWith('room','agents/member/control',{held:false,expectedControlEpoch:7});view.client.clear()
 })
 it('releases with a server-version fence and keepalive when its parent unmounts',async()=>{
  const view=make();await ready();view.unmount();await act(async()=>{})
  expect(f.api.nativeRoom).toHaveBeenLastCalledWith('room','agents/member/control',{held:false,expectedControlEpoch:7,expectedControlUpdatedAt:10},'POST',{keepalive:true})
  expect(f.close).not.toHaveBeenCalled();view.client.clear()
 })
 it('waits for an in-flight opening hold before releasing an unmounted chat',async()=>{
  let settle!:(x:unknown)=>void;f.api.nativeRoom.mockImplementationOnce(()=>new Promise(r=>{settle=r}))
  const view=make();await waitFor(()=>expect(f.api.nativeRoom).toHaveBeenCalledTimes(1));view.unmount();await act(async()=>{})
  expect(f.api.nativeRoom).toHaveBeenCalledTimes(1)
  await act(async()=>settle({controlUpdatedAt:11}));await waitFor(()=>expect(f.api.nativeRoom).toHaveBeenCalledTimes(2))
  expect(f.api.nativeRoom.mock.lastCall?.[2]).toMatchObject({held:false,expectedControlEpoch:7,expectedControlUpdatedAt:11});view.client.clear()
 })
 it('does not release during StrictMode replay, but releases on real removal',async()=>{
  const view=make();await ready();view.unmount();await act(async()=>{});f.api.nativeRoom.mockClear()
  const second=render(<StrictMode>{view.ui(member)}</StrictMode>);await ready();expect(f.api.nativeRoom).toHaveBeenCalledTimes(1)
  second.unmount();await act(async()=>{});expect(f.api.nativeRoom).toHaveBeenCalledTimes(2);view.client.clear()
 })
 it('releases on pagehide and reacquires on a persisted pageshow without replaying text',async()=>{
  const view=make();await ready();await act(async()=>{window.dispatchEvent(new Event('pagehide'))})
  expect(f.api.nativeRoom.mock.lastCall?.[2]).toMatchObject({held:false,expectedControlUpdatedAt:10})
  const show=new Event('pageshow');Object.defineProperty(show,'persisted',{value:true});await act(async()=>{window.dispatchEvent(show)});await ready()
  expect(f.api.nativeRoom.mock.lastCall?.[2]).toEqual({held:true,expectedControlEpoch:7});view.client.clear()
 })
})
