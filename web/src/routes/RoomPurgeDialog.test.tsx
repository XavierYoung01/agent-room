import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { RoomRecord } from '@hapi/protocol/rooms'
import { RoomPurgeDialog } from './rooms'

const mocks=vi.hoisted(()=>({api:{purgeRoom:vi.fn(),getRoomPurge:vi.fn(),retryRoomPurge:vi.fn(),retainRoomSession:vi.fn()},navigate:vi.fn()}))
vi.mock('@/lib/app-context',()=>({useAppContext:()=>({api:mocks.api})}))
vi.mock('@tanstack/react-router',async original=>({...await original<typeof import('@tanstack/react-router')>(),useNavigate:()=>mocks.navigate}))
afterEach(()=>{cleanup();vi.resetAllMocks()})
const room={id:'chosen-room',name:'中文 Room "A"',lifecycleState:'active'} as RoomRecord
function mount(value=room){
    const onOpenChange=vi.fn()
    render(<QueryClientProvider client={new QueryClient({defaultOptions:{queries:{retry:false},mutations:{retry:false}}})}><RoomPurgeDialog room={value} open onOpenChange={onOpenChange}/></QueryClientProvider>)
    return onOpenChange
}
describe('single confirmation Room deletion',()=>{
    it('does not require typing or send anything until explicit confirmation, and disables repeat clicks',async()=>{
        let resolve!:(value:unknown)=>void
        mocks.api.purgeRoom.mockReturnValue(new Promise(done=>{resolve=done}))
        mocks.api.getRoomPurge.mockResolvedValue({job:{state:'complete',lastError:null,stops:[]}})
        mount()
        expect(screen.queryAllByRole('textbox')).toHaveLength(0)
        expect(mocks.api.purgeRoom).not.toHaveBeenCalled()
        const confirm=screen.getByRole('button',{name:'Delete Room'})
        fireEvent.click(confirm)
        await waitFor(()=>expect(mocks.api.purgeRoom).toHaveBeenCalledTimes(1))
        expect(mocks.api.purgeRoom).toHaveBeenCalledWith(room.id,room.name,expect.stringMatching(/^[a-f0-9-]{36}$/))
        expect(confirm).toBeDisabled()
        fireEvent.click(confirm)
        expect(mocks.api.purgeRoom).toHaveBeenCalledTimes(1)
        await act(async()=>resolve({job:{state:'complete',lastError:null,stops:[]}}))
        await waitFor(()=>expect(mocks.navigate).toHaveBeenCalledWith({to:'/rooms',replace:true}))
    })
    it('cancels without any deletion request',()=>{
        const close=mount()
        fireEvent.click(screen.getByRole('button',{name:'Cancel'}))
        expect(close).toHaveBeenCalledWith(false)
        expect(mocks.api.purgeRoom).not.toHaveBeenCalled()
    })
    it('keeps an unknown session only after an explicit button click with its exact stop identity',async()=>{
        const target={memberId:'exact-member',commandId:'exact-stop',hapiSessionId:'exact-native',controlEpoch:4,state:'unknown'}
        mocks.api.getRoomPurge.mockResolvedValue({job:{state:'blocked',lastError:null,attachedMembersNotStopped:0,stops:[target]}})
        mocks.api.retainRoomSession.mockResolvedValue({job:{state:'complete'}})
        mount({...room,lifecycleState:'deleting'})
        const confirm=await screen.findByRole('button',{name:'Keep session and continue deletion'})
        expect(screen.queryAllByRole('textbox')).toHaveLength(0)
        expect(mocks.api.retainRoomSession).not.toHaveBeenCalled()
        fireEvent.click(confirm)
        await waitFor(()=>expect(mocks.api.retainRoomSession).toHaveBeenCalledWith(room.id,{memberId:target.memberId,stopCommandId:target.commandId,hapiSessionId:target.hapiSessionId,expectedControlEpoch:4,confirmation:room.name}))
        expect(mocks.api.purgeRoom).not.toHaveBeenCalled()
    })
})
