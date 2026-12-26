import {afterEach,expect,it,vi} from 'vitest'
import {cleanup,fireEvent,render,screen,waitFor} from '@testing-library/react'
import {QueryClient,QueryClientProvider} from '@tanstack/react-query'
import {AddRoomAgentDialog} from './AddRoomAgentDialog'
const mocks=vi.hoisted(()=>({nativeRoom:vi.fn(),getModelApis:vi.fn(async()=>({apis:[]}))}))
vi.mock('@/lib/app-context',()=>({useAppContext:()=>({api:{nativeRoom:mocks.nativeRoom,getModelApis:mocks.getModelApis}})}))
vi.mock('./RoomDirectoryPicker',()=>({RoomDirectoryPicker:({onChange}:any)=><button type="button" onClick={()=>onChange('/private/fixture')}>Choose fixture</button>}))
afterEach(()=>{cleanup();vi.clearAllMocks()})
const session={nativeSessionId:'00000000-0000-4000-8000-000000000001',providerStoreFingerprint:'a'.repeat(64),title:'Original research',usage:'not_detected',modifiedAt:1700000000000}
function setup(lifecycle:'permanent'|'task'='permanent',onCreated=vi.fn().mockResolvedValue(undefined),retrySetup?:any) {
    const onClose=vi.fn(),cache=new QueryClient({defaultOptions:{queries:{retry:false},mutations:{retry:false}}})
    render(<QueryClientProvider client={cache}><AddRoomAgentDialog room={{id:'room',directory:'/root'} as any} lifecycle={lifecycle} retrySetup={retrySetup} machineId="local" home="/home" onClose={onClose} onCreated={onCreated}/></QueryClientProvider>)
    return {onClose,onCreated}
}
it.each(['permanent','task'] as const)('adopts one exact %s conversation, uses automatic process inspection and opens the new member',async(lifecycle)=>{
    mocks.nativeRoom.mockImplementation(async(_room,path)=>path==='saved-sessions'?{sessions:[session,{...session,nativeSessionId:'other',title:'Already managed',unavailable:true}],nextOffset:null}:{member:{id:'new-member'}})
    const actions=setup(lifecycle)
    fireEvent.click(screen.getByText('Choose fixture'));fireEvent.click(screen.getByRole('button',{name:'Existing conversation'}))
    fireEvent.click(await screen.findByRole('button',{name:/Original research/}))
    expect(screen.getByRole('button',{name:/Already managed/})).toBeDisabled()
    expect(screen.getByRole('button',{name:'Open conversation'})).toBeEnabled()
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
    fireEvent.click(await screen.findByRole('button',{name:/Original research/}));fireEvent.click(screen.getByRole('button',{name:'Open conversation'}))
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
    fireEvent.click(screen.getByRole('button',{name:'Open conversation'}))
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

it('creates an owner-configured Pi Agent without a saved-session picker or implicit model limits',async()=>{
    mocks.nativeRoom.mockResolvedValue({member:{id:'pi-member'}})
    const actions=setup('task')
    fireEvent.click(screen.getByText('Choose fixture'))
    fireEvent.click(screen.getByRole('combobox',{name:'Provider'}))
    fireEvent.click(screen.getByRole('option',{name:'Pi · OpenAI-compatible'}))
    expect(screen.queryByRole('button',{name:'Existing conversation'})).toBeNull()
    expect(screen.getByRole('button',{name:'Create Agent'})).toBeDisabled()
    for(const [label,value] of [['Base URL','http://127.0.0.1:7777/v1'],['API Token','fixture-key'],['Model ID','custom-qwen'],['Context window','131072'],['Max output','8192']])
        fireEvent.change(screen.getByLabelText(label),{target:{value}})
    expect(screen.getByLabelText('API Token')).toHaveAttribute('type','password')
    fireEvent.click(screen.getByRole('button',{name:'Create Agent'}))
    await waitFor(()=>expect(actions.onCreated).toHaveBeenCalledWith('pi-member'))
    expect(mocks.nativeRoom).toHaveBeenCalledWith('room','task-agents',expect.objectContaining({provider:'pi',piConnection:{baseUrl:'http://127.0.0.1:7777/v1',apiKey:'fixture-key',model:'custom-qwen',contextWindow:131072,maxTokens:8192}}))
})

it('creates Pi using a saved API reference without copying a secret into the form',async()=>{
    mocks.getModelApis.mockResolvedValueOnce({apis:[{id:'saved-api',name:'Qwen endpoint',baseUrl:'https://example.com/v1',keySaved:true}]} as any)
    mocks.nativeRoom.mockResolvedValue({member:{id:'created'}})
    const actions=setup();fireEvent.click(screen.getByText('Choose fixture'))
    fireEvent.click(screen.getByRole('combobox',{name:'Provider'}));fireEvent.click(screen.getByRole('option',{name:'Pi · OpenAI-compatible'}))
    await waitFor(()=>expect(mocks.getModelApis).toHaveBeenCalled())
    fireEvent.click(screen.getByRole('combobox',{name:'Model API'}));fireEvent.click(await screen.findByRole('option',{name:'Qwen endpoint'}))
    expect(screen.queryByLabelText('API Token')).toBeNull();expect(screen.queryByLabelText('Base URL')).toBeNull()
    for(const [label,value] of [['Model ID','qwen3.8-27b'],['Context window','32768'],['Max output','4096']])fireEvent.change(screen.getByLabelText(label),{target:{value}})
    fireEvent.click(screen.getByRole('button',{name:'Create Agent'}))
    await waitFor(()=>expect(actions.onCreated).toHaveBeenCalledWith('created'))
    expect(mocks.nativeRoom).toHaveBeenCalledWith('room','agents',expect.objectContaining({modelApiId:'saved-api',piConnection:{model:'qwen3.8-27b',contextWindow:32768,maxTokens:4096}}))
})

it('prefills a failed setup, retains the saved key server-side and keeps edits on a refused retry',async()=>{
    const draft={commandId:'old-attempt',provider:'pi',displayName:'Inspector',workspace:'/saved/work',lifecycle:'task',piConnection:{baseUrl:'https://example.com/v1',model:'saved-qwen',contextWindow:32768,maxTokens:4096,keySaved:true}}
    mocks.nativeRoom.mockRejectedValueOnce(new Error('The previous startup has not been confirmed stopped'))
    setup('task',undefined,draft)
    expect(screen.getByRole('heading',{name:'Retry Agent setup'})).toBeTruthy()
    expect(screen.getByLabelText('Model ID')).toHaveValue('saved-qwen');expect(screen.getByLabelText('API Token')).toHaveValue('')
    expect(screen.getByRole('combobox',{name:'Provider'})).toBeDisabled()
    fireEvent.change(screen.getByLabelText('Model ID'),{target:{value:'updated-qwen'}})
    fireEvent.click(screen.getByRole('button',{name:'Retry'}));await screen.findByRole('alert')
    expect(screen.getByLabelText('Model ID')).toHaveValue('updated-qwen')
    expect(mocks.nativeRoom).toHaveBeenCalledWith('room','launches/old-attempt/retry',expect.objectContaining({provider:'pi',workspace:'/saved/work',role:'worker',piConnection:expect.objectContaining({apiKey:undefined,model:'updated-qwen'})}))
})

it('creates or adopts an Antigravity Agent with provider=agy',async()=>{
    mocks.nativeRoom.mockImplementation(async(_room,path)=>path==='saved-sessions'?{sessions:[{...session,title:'Antigravity session'}],nextOffset:null}:{member:{id:'agy-member'}})
    const actions=setup('permanent')
    fireEvent.click(screen.getByText('Choose fixture'))
    fireEvent.click(screen.getByRole('combobox',{name:'Provider'}))
    fireEvent.click(screen.getByRole('option',{name:'Antigravity'}))
    fireEvent.click(screen.getByRole('button',{name:'Existing conversation'}))
    fireEvent.click(await screen.findByRole('button',{name:/Antigravity session/}))
    fireEvent.click(screen.getByRole('button',{name:'Open conversation'}))
    await waitFor(()=>expect(actions.onCreated).toHaveBeenCalledWith('agy-member'))
    expect(mocks.nativeRoom).toHaveBeenCalledWith('room','agents',expect.objectContaining({
        provider:'agy',
        workspace:'/private/fixture',
        machineId:'local',
        confirmPreviousProcessEnded:true,
        resume:{nativeSessionId:session.nativeSessionId,providerStoreFingerprint:session.providerStoreFingerprint}
    }))
})
