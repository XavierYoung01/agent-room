import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { StrictMode } from 'react'
const fixture=vi.hoisted(()=>({api:{nativeRoom:vi.fn(),forRoomAgent:vi.fn()},session:{id:'session',active:true},refetch:vi.fn()}))
vi.mock('@/lib/app-context',()=>({useAppContext:()=>({api:fixture.api})}))
vi.mock('@/hooks/queries/useSession',()=>({useSession:()=>({session:fixture.session,refetch:fixture.refetch})}))
vi.mock('@/hooks/queries/useMessages',()=>({useMessages:()=>({messages:[],refetch:fixture.refetch})}))
vi.mock('@/components/SessionChat',()=>({SessionChat:(props:any)=><>{props.roomHeader}<button onClick={props.onBack}>Close conversation</button></>}))
vi.mock('@/components/NativeConversationDetails',()=>({NativeConversationDetails:()=>null}))
import { NativeConversation, type NativeRoomMember } from './NativeRoomAgents'
afterEach(()=>{cleanup();vi.clearAllMocks()})

describe('saved Room reception',()=>{
 it('defaults ON, persists explicit OFF and ON through remounts, and never changes it on close',async()=>{
  let held=false,version=1
  const member=()=>({id:'agent',displayName:'Agent',sessionId:'session',controlEpoch:0,automationHeld:false,updatedAt:0} as NativeRoomMember)
  fixture.api.forRoomAgent.mockReturnValue({})
  fixture.api.nativeRoom.mockImplementation(async(_room:string,path:string,input?:{held:boolean})=>{
   if(path==='state')return{members:[{...member(),automationHeld:held,updatedAt:version}]}
   if(path==='agents/agent/control'){held=input!.held;return{controlUpdatedAt:++version}}
   throw Error('Unexpected request '+path)
  })
  const posts=()=>fixture.api.nativeRoom.mock.calls.filter((call:any[])=>call[1].endsWith('/control'))
  const open=async()=>{
   const client=new QueryClient({defaultOptions:{queries:{retry:false}}}),closed=vi.fn()
   const view=render(<StrictMode><QueryClientProvider client={client}><NativeConversation roomId="room" member={member()} onClose={closed} restoreFocus={()=>{}}/></QueryClientProvider></StrictMode>)
   const toggle=screen.getByRole('switch',{name:'Receive Room messages'})
   await waitFor(()=>expect(toggle).not.toBeDisabled())
   return{toggle,close:async()=>{fireEvent.click(screen.getByRole('button',{name:'Close conversation'}));await waitFor(()=>expect(closed).toHaveBeenCalledOnce());view.unmount();client.clear()}}
  }
  let chat=await open()
  expect(chat.toggle).toHaveAttribute('aria-checked','true');expect(posts()).toHaveLength(0)
  fireEvent.click(chat.toggle)
  await waitFor(()=>expect(chat.toggle).toHaveAttribute('aria-checked','false'))
  await chat.close();expect(held).toBe(true);expect(posts()).toHaveLength(1)
  // Stale initial props deliberately say ON. The persisted server choice wins.
  chat=await open();expect(chat.toggle).toHaveAttribute('aria-checked','false');expect(posts()).toHaveLength(1)
  await chat.close();expect(held).toBe(true);expect(posts()).toHaveLength(1)
  chat=await open();expect(chat.toggle).toHaveAttribute('aria-checked','false')
  fireEvent.click(chat.toggle)
  await waitFor(()=>expect(chat.toggle).toHaveAttribute('aria-checked','true'))
  await chat.close();expect(held).toBe(false);expect(posts()).toHaveLength(2)
  chat=await open();expect(chat.toggle).toHaveAttribute('aria-checked','true');expect(posts()).toHaveLength(2)
  await chat.close();expect(posts()).toHaveLength(2)
 })
})
