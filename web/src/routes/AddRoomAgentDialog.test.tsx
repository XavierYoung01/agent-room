import {afterEach,expect,it,vi} from 'vitest'
import {cleanup,fireEvent,render,screen,waitFor} from '@testing-library/react'
import {QueryClient,QueryClientProvider} from '@tanstack/react-query'
import {AddRoomAgentDialog} from './AddRoomAgentDialog'
const mocks=vi.hoisted(()=>({nativeRoom:vi.fn()}))
vi.mock('@/lib/app-context',()=>({useAppContext:()=>({api:{nativeRoom:mocks.nativeRoom}})}))
vi.mock('./RoomDirectoryPicker',()=>({RoomDirectoryPicker:({onChange}:any)=><button type="button" onClick={()=>onChange('/private/fixture')}>Choose fixture</button>}))
afterEach(()=>{cleanup();vi.clearAllMocks()})
const session={nativeSessionId:'00000000-0000-4000-8000-000000000001',providerStoreFingerprint:'a'.repeat(64),title:'Original research',modifiedAt:1700000000000}
function setup(lifecycle:'permanent'|'task'='permanent',onCreated=vi.fn().mockResolvedValue(undefined)) {
    const onClose=vi.fn(),cache=new QueryClient({defaultOptions:{queries:{retry:false},mutations:{retry:false}}})
    render(<QueryClientProvider client={cache}><AddRoomAgentDialog room={{id:'room',directory:'/root'} as any} lifecycle={lifecycle} machineId="local" home="/home" onClose={onClose} onCreated={onCreated}/></QueryClientProvider>)
    return {onClose,onCreated}
}
it.each(['permanent','task'] as const)('adopts one exact %s conversation, requires explicit confirmation and opens the new member',async(lifecycle)=>{
    mocks.nativeRoom.mockImplementation(async(_room,path)=>path==='saved-sessions'?{sessions:[session,{...session,nativeSessionId:'other',title:'Already managed',unavailable:true}],nextOffset:null}:{member:{id:'new-member'}})
    const actions=setup(lifecycle)
    if(lifecycle==='task')fireEvent.change(screen.getByLabelText('Task'),{target:{value:'Inspect fixture'}})
    fireEvent.click(screen.getByText('Choose fixture'));fireEvent.click(screen.getByRole('button',{name:'Existing conversation'}))
    fireEvent.click(await screen.findByRole('button',{name:/Original research/}))
    expect(screen.getByRole('button',{name:/Already managed/})).toBeDisabled()
    expect(screen.getByRole('button',{name:'Open conversation'})).toBeDisabled()
    fireEvent.click(screen.getByRole('checkbox'))
    fireEvent.click(screen.getByRole('button',{name:'Open conversation'}))
    await waitFor(()=>expect(actions.onCreated).toHaveBeenCalledWith('new-member'))
    const create=mocks.nativeRoom.mock.calls.find(([,path])=>path!=='saved-sessions')!
    expect(create[1]).toBe(lifecycle==='task'?'task-agents':'agents')
    expect(create[2]).toMatchObject({provider:'codex',workspace:'/private/fixture',machineId:'local',confirmPreviousProcessEnded:true,resume:{nativeSessionId:session.nativeSessionId,providerStoreFingerprint:session.providerStoreFingerprint}})
    expect(actions.onClose).toHaveBeenCalledTimes(1)
})
it('clears selection when switching provider and does not accept a late old catalog',async()=>{
    let resolveOld!:(value:any)=>void
    mocks.nativeRoom.mockImplementation((_room,_path,body)=>body.provider==='codex'?new Promise(resolve=>{resolveOld=resolve}):Promise.resolve({sessions:[{...session,title:'Claude conversation'}],nextOffset:null}))
    setup();fireEvent.click(screen.getByText('Choose fixture'));fireEvent.click(screen.getByRole('button',{name:'Existing conversation'}))
    await waitFor(()=>expect(mocks.nativeRoom).toHaveBeenCalled())
    fireEvent.click(screen.getByRole('combobox',{name:'Provider'}));fireEvent.click(screen.getByRole('option',{name:'Claude'}))
    await screen.findByRole('button',{name:/Claude conversation/})
    resolveOld({sessions:[session],nextOffset:null})
    await waitFor(()=>expect(screen.queryByRole('button',{name:/Original research/})).toBeNull())
    expect(screen.getByRole('button',{name:'Open conversation'})).toBeDisabled()
})
it('shows unavailable/empty catalogs and leaves an uncertain launch inspectable without auto replay',async()=>{
    mocks.nativeRoom.mockImplementation(async(_room,path)=>path==='saved-sessions'?{sessions:[session],nextOffset:null}:{inspectionRequired:true})
    setup();fireEvent.click(screen.getByText('Choose fixture'));fireEvent.click(screen.getByRole('button',{name:'Existing conversation'}))
    fireEvent.click(await screen.findByRole('button',{name:/Original research/}));fireEvent.click(screen.getByRole('checkbox'));fireEvent.click(screen.getByRole('button',{name:'Open conversation'}))
    await screen.findByRole('alert')
    expect(mocks.nativeRoom.mock.calls.filter(([,path])=>path==='agents')).toHaveLength(1)
    expect(screen.getByRole('dialog')).toBeInTheDocument()
})
it('cancel never launches or adopts a conversation',()=>{
    const actions=setup();fireEvent.click(screen.getByRole('button',{name:'Cancel'}))
    expect(actions.onClose).toHaveBeenCalledTimes(1);expect(mocks.nativeRoom).not.toHaveBeenCalled()
})
it('loads another page without losing selection, searches loaded titles and prevents concurrent creation',async()=>{
    let finish!:(value:any)=>void
    mocks.nativeRoom.mockImplementation((_room,path,body)=>path==='saved-sessions'?Promise.resolve(body.offset===0?{sessions:[session],nextOffset:50}:{sessions:[{...session,nativeSessionId:'next',title:'Later conversation'}],nextOffset:null}):new Promise(resolve=>{finish=resolve}))
    const actions=setup();fireEvent.click(screen.getByText('Choose fixture'));fireEvent.click(screen.getByRole('button',{name:'Existing conversation'}))
    fireEvent.click(await screen.findByRole('button',{name:/Original research/}));fireEvent.click(screen.getByRole('button',{name:'Load more'}))
    await screen.findByRole('button',{name:/Later conversation/})
    expect(screen.getByRole('button',{name:/Original research/})).toHaveAttribute('aria-pressed','true')
    fireEvent.change(screen.getByRole('searchbox',{name:'Search conversations'}),{target:{value:'Later'}})
    expect(screen.queryByRole('button',{name:/Original research/})).toBeNull()
    fireEvent.click(screen.getByRole('checkbox'));fireEvent.click(screen.getByRole('button',{name:'Open conversation'}))
    await screen.findByRole('button',{name:'Connecting…'})
    fireEvent.submit(screen.getByRole('button',{name:'Connecting…'}).closest('form')!)
    expect(mocks.nativeRoom.mock.calls.filter(([,path])=>path==='agents')).toHaveLength(1)
    expect(screen.getByRole('button',{name:'Cancel'})).toBeDisabled()
    finish({member:{id:'adopted'}});await waitFor(()=>expect(actions.onClose).toHaveBeenCalledTimes(1))
})
it('shows an empty page and retries a failed catalog without launching',async()=>{
    mocks.nativeRoom.mockRejectedValueOnce(Error('Private catalog unavailable')).mockResolvedValue({sessions:[],nextOffset:null})
    setup();fireEvent.click(screen.getByText('Choose fixture'));fireEvent.click(screen.getByRole('button',{name:'Existing conversation'}))
    await screen.findByRole('alert');fireEvent.click(screen.getByRole('button',{name:'Retry'}))
    await screen.findByText('No saved conversations in this folder')
    expect(screen.getByRole('button',{name:'Open conversation'})).toBeDisabled()
    expect(mocks.nativeRoom.mock.calls.every(([,path])=>path==='saved-sessions')).toBe(true)
})
