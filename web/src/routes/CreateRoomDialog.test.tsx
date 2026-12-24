import {useState} from 'react'
import {afterEach,beforeEach,expect,it,vi} from 'vitest'
import {cleanup,fireEvent,render,screen,waitFor} from '@testing-library/react'
import {QueryClient,QueryClientProvider} from '@tanstack/react-query'
import {CreateRoomDialog} from './CreateRoomDialog'
const api=vi.hoisted(()=>({getMachines:vi.fn(),createRoom:vi.fn(),getManagerSavedSessions:vi.fn()}))
vi.mock('@/lib/app-context',()=>({useAppContext:()=>({api})}))
vi.mock('./RoomDirectoryPicker',()=>({RoomDirectoryPicker:({onChange}:any)=><button type="button" onClick={()=>onChange('/home/private/project')}>Choose folder</button>}))
beforeEach(()=>{vi.clearAllMocks();api.getMachines.mockResolvedValue({localRoomRunnerId:'local',machines:[{id:'local',metadata:{homeDir:'/home/private'}}]})})
afterEach(cleanup)
function mount(){
 const closed=vi.fn(),created=vi.fn(),cache=new QueryClient({defaultOptions:{queries:{retry:false},mutations:{retry:false}}})
 function Fixture(){const [open,setOpen]=useState(true);return <><textarea aria-label="Room draft" defaultValue="Keep my draft"/>{open?<CreateRoomDialog onClose={()=>{closed();setOpen(false)}} onCreated={created}/>:null}</>}
 return {closed,created,...render(<QueryClientProvider client={cache}><Fixture/></QueryClientProvider>)}
}
it('cancel closes the modal without submitting or discarding the background draft',async()=>{
 const {closed}=mount();expect(screen.getByRole('dialog',{name:'New Room'})).toBeTruthy()
 await screen.findByRole('button',{name:'Choose folder'});fireEvent.click(screen.getByRole('button',{name:'Cancel'}))
 expect(closed).toHaveBeenCalledOnce();expect(api.createRoom).not.toHaveBeenCalled()
 expect(screen.queryByRole('dialog')).toBeNull();expect(screen.getByRole('textbox',{name:'Room draft'})).toHaveValue('Keep my draft')
})
it('the close icon and Escape provide the same cancellation',async()=>{
 const a=mount();fireEvent.click(screen.getByRole('button',{name:'Close new Room'}));expect(a.closed).toHaveBeenCalledOnce();a.unmount()
 const b=mount();fireEvent.keyDown(document,{key:'Escape'});await waitFor(()=>expect(b.closed).toHaveBeenCalledOnce());expect(api.createRoom).not.toHaveBeenCalled()
})
it('submission retains native creation arguments; pending cannot close or submit twice',async()=>{
 let finish!:(value:any)=>void;api.createRoom.mockReturnValue(new Promise(resolve=>{finish=resolve}))
 const {closed,created}=mount();fireEvent.click(await screen.findByRole('button',{name:'Choose folder'}))
 fireEvent.change(screen.getByLabelText('Room name'),{target:{value:'Private new Room'}})
 fireEvent.click(screen.getByRole('button',{name:'Create Room and Manager'}))
 await waitFor(()=>expect(api.createRoom).toHaveBeenCalledOnce())
 expect(api.createRoom).toHaveBeenCalledWith(expect.objectContaining({name:'Private new Room',directory:'/home/private/project',managerProvider:'codex',arrangement:''}))
 expect(screen.getByRole('button',{name:'Cancel'})).toBeDisabled();expect(screen.getByRole('button',{name:'Close new Room'})).toBeDisabled()
 fireEvent.keyDown(document,{key:'Escape'});expect(closed).not.toHaveBeenCalled()
 fireEvent.click(screen.getByRole('button',{name:'Starting Manager…'}));expect(api.createRoom).toHaveBeenCalledOnce()
 finish({snapshot:{room:{id:'new-room'}}});await waitFor(()=>expect(created).toHaveBeenCalledWith('new-room'))
})
it('creation failure remains visible and cancellation is available again',async()=>{
 api.createRoom.mockRejectedValue(Error('Local Agent service unavailable'));const {closed}=mount()
 fireEvent.click(await screen.findByRole('button',{name:'Choose folder'}));fireEvent.click(screen.getByRole('button',{name:'Create Room and Manager'}))
 expect(await screen.findByRole('alert')).toHaveTextContent('Local Agent service unavailable')
 fireEvent.click(screen.getByRole('button',{name:'Cancel'}));expect(closed).toHaveBeenCalledOnce()
})
const saved={nativeSessionId:'00000000-0000-4000-8000-000000000001',providerStoreFingerprint:'a'.repeat(64),title:'Existing project discussion',usage:'not_detected',modifiedAt:1700000000000}
it.each(['Codex','Claude'])('creates a Manager from an existing %s conversation after automatic process inspection',async(provider)=>{
 api.getManagerSavedSessions.mockResolvedValue({sessions:[saved,{...saved,nativeSessionId:'used',title:'Already managed',unavailable:true}],nextOffset:null})
 api.createRoom.mockResolvedValue({snapshot:{room:{id:'new-room'}}})
 const result=mount();fireEvent.click(await screen.findByRole('button',{name:'Choose folder'}))
 if(provider==='Claude'){fireEvent.click(screen.getByRole('combobox',{name:'Manager provider'}));fireEvent.click(screen.getByRole('option',{name:'Claude'}))}
 fireEvent.click(screen.getByRole('button',{name:'Existing conversation'}))
 fireEvent.click(await screen.findByRole('button',{name:/Existing project discussion/}))
 expect(screen.getByRole('button',{name:/Already managed/})).toBeDisabled()
 expect(screen.getByRole('button',{name:'Create Room and Manager'})).toBeEnabled()
 fireEvent.click(screen.getByRole('button',{name:'Create Room and Manager'}))
 await waitFor(()=>expect(result.created).toHaveBeenCalledWith('new-room'))
 expect(api.createRoom).toHaveBeenCalledWith(expect.objectContaining({managerProvider:provider.toLowerCase(),managerResume:{nativeSessionId:saved.nativeSessionId,providerStoreFingerprint:saved.providerStoreFingerprint},confirmPreviousProcessEnded:true}))
})
it('clears the selected Manager conversation when changing provider and ignores a late old catalog',async()=>{
 let finish!:(value:any)=>void
 api.getManagerSavedSessions.mockImplementation(input=>input.provider==='codex'?new Promise(resolve=>{finish=resolve}):Promise.resolve({sessions:[{...saved,title:'Claude history'}],nextOffset:null}))
 mount();fireEvent.click(await screen.findByRole('button',{name:'Choose folder'}));fireEvent.click(screen.getByRole('button',{name:'Existing conversation'}))
 await waitFor(()=>expect(api.getManagerSavedSessions).toHaveBeenCalled())
 fireEvent.click(screen.getByRole('combobox',{name:'Manager provider'}));fireEvent.click(screen.getByRole('option',{name:'Claude'}))
 await screen.findByRole('button',{name:/Claude history/});finish({sessions:[saved],nextOffset:null})
 await waitFor(()=>expect(screen.queryByRole('button',{name:/Existing project discussion/})).toBeNull())
 expect(screen.getByRole('button',{name:'Create Room and Manager'})).toBeDisabled()
 expect(api.createRoom).not.toHaveBeenCalled()
})

it('disables busy and unverified sessions, and refreshes without retaining a stale selected session',async()=>{
 api.getManagerSavedSessions.mockResolvedValue({sessions:[{...saved,nativeSessionId:'busy',title:'Busy',usage:'in_use'},{...saved,nativeSessionId:'unknown',title:'Cannot verify',usage:'unknown'},saved],nextOffset:null})
 mount();fireEvent.click(await screen.findByRole('button',{name:'Choose folder'}));fireEvent.click(screen.getByRole('button',{name:'Existing conversation'}))
 expect(await screen.findByRole('button',{name:/Busy/})).toBeDisabled();expect(screen.getByRole('button',{name:/Cannot verify/})).toBeDisabled()
 fireEvent.click(screen.getByRole('button',{name:/Existing project discussion/}));expect(screen.getByRole('button',{name:'Create Room and Manager'})).toBeEnabled()
 expect(screen.queryByRole('checkbox')).toBeNull();fireEvent.click(screen.getByRole('button',{name:'Refresh conversations'}));expect(screen.getByRole('button',{name:'Create Room and Manager'})).toBeDisabled()
})
