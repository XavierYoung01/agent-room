import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { I18nProvider } from '@/lib/i18n-context'
import { NativeLaunchSetup, type UnconnectedLaunch } from './NativeLaunchSetup'
const h=vi.hoisted(()=>({nativeRoom:vi.fn(),draft:null as any}))
vi.mock('@/lib/app-context',()=>({useAppContext:()=>({api:{nativeRoom:h.nativeRoom}})}))
vi.mock('./AddRoomAgentDialog',()=>({AddRoomAgentDialog:(props:any)=>{h.draft=props.retrySetup;return <div>Retry editor</div>}}))
afterEach(()=>{cleanup();vi.clearAllMocks();localStorage.clear()})
const launch={commandId:'attempt',memberId:'member',displayName:'Inspect',provider:'pi',workspace:'/work',lifecycle:'task',state:'unknown_attempt',nativeSessionKey:null} as UnconnectedLaunch
function mount(value=launch){const refresh=vi.fn(async()=>{});render(<QueryClientProvider client={new QueryClient({defaultOptions:{mutations:{retry:false}}})}><I18nProvider><NativeLaunchSetup room={{id:'room'} as any} launch={value} machineId="runner" onRefresh={refresh} onCreated={vi.fn()}/></I18nProvider></QueryClientProvider>);return refresh}
it('shows pending and an explicit unchanged inspection result rather than silently refreshing',async()=>{
    let finish!:(v:any)=>void;h.nativeRoom.mockImplementation(()=>new Promise(resolve=>{finish=resolve}));const refresh=mount()
    fireEvent.click(screen.getByRole('button',{name:'Check connection'}));await screen.findByText('Checking…')
    expect(screen.getByRole('button',{name:'Check connection'})).toBeDisabled()
    finish({reservation:{state:'unknown_attempt'}})
    await screen.findByText('Still unconfirmed. Your settings are saved; no new Agent was started.')
    expect(refresh).toHaveBeenCalledTimes(1)
})
it('reports failure and opens the saved draft without fetching the key',async()=>{
    h.nativeRoom.mockImplementation(async(_room,path)=>path.endsWith('/setup')?{reservation:launch,piConnection:{baseUrl:'https://example.com/v1',model:'qwen',contextWindow:32768,maxTokens:4096,keySaved:true}}:{reservation:{state:'failed'}})
    mount();fireEvent.click(screen.getByRole('button',{name:'Check connection'}));await screen.findByText('Startup stopped. You can retry or delete this setup.')
    fireEvent.click(screen.getByRole('button',{name:'Retry'}));await screen.findByText('Retry editor')
    expect(h.draft.piConnection.keySaved).toBe(true);expect(h.draft.piConnection.apiKey).toBeUndefined()
})
it('confirms deletion and shows a refusal without dropping the draft',async()=>{
    h.nativeRoom.mockRejectedValue(new Error('The previous startup has not been confirmed stopped'));mount()
    fireEvent.click(screen.getByRole('button',{name:'Delete'}));expect(h.nativeRoom).not.toHaveBeenCalled()
    fireEvent.click(screen.getAllByRole('button',{name:'Delete'}).at(-1)!)
    await screen.findByRole('alert');expect(screen.getByText('Delete Agent setup')).toBeTruthy();expect(screen.getByText('Inspect')).toBeTruthy()
})
