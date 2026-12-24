import { expect,it,vi } from 'vitest'
import { render,screen,fireEvent,waitFor } from '@testing-library/react'
import { QueryClient,QueryClientProvider } from '@tanstack/react-query'
import { PiConnectionSettings } from './PiConnectionFields'
import type { ApiClient } from '@/api/client'
import type { NativeRoomMember } from './NativeRoomAgents'
function mount(state='offline') {
    const nativeRoom=vi.fn(async(_room:string,_path:string,body?:unknown)=>body?{}:{baseUrl:'http://127.0.0.1:7777/v1',model:'fixture-qwen',contextWindow:131072,maxTokens:4096,keySaved:true})
    render(<QueryClientProvider client={new QueryClient({defaultOptions:{queries:{retry:false}}})}><PiConnectionSettings api={{nativeRoom} as unknown as ApiClient} roomId="room" member={{id:'member',state,controlEpoch:7} as NativeRoomMember} busy={false}/></QueryClientProvider>)
    return nativeRoom
}
it('shows saved-token state without revealing a value and preserves the key on an ordinary save',async()=>{
    const api=mount();await screen.findByText('Token saved')
    expect(screen.getByLabelText('API Token')).toHaveValue('')
    fireEvent.change(screen.getByLabelText('Model ID'),{target:{value:'another-model'}})
    fireEvent.click(screen.getByRole('button',{name:'Save'}))
    await waitFor(()=>expect(api).toHaveBeenCalledWith('room','agents/member/pi-connection',{baseUrl:'http://127.0.0.1:7777/v1',model:'another-model',contextWindow:131072,maxTokens:4096,expectedControlEpoch:7}))
})
it('allows an explicit saved-token deletion',async()=>{
    const api=mount();await screen.findByText('Token saved')
    fireEvent.click(screen.getByRole('button',{name:'Remove Token'}))
    fireEvent.click(screen.getByRole('button',{name:'Save'}))
    await waitFor(()=>expect(api).toHaveBeenCalledWith('room','agents/member/pi-connection',expect.objectContaining({apiKey:''})))
})
it('keeps live connection fields read-only until the Agent is stopped',async()=>{
    mount('ready');await screen.findByText('Token saved')
    expect(screen.getByLabelText('Base URL')).toBeDisabled()
    expect(screen.getByRole('button',{name:'Save'})).toBeDisabled()
    expect(screen.getByRole('button',{name:'Remove Token'})).toBeDisabled()
})
