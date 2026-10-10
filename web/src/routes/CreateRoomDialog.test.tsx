import {useState} from 'react'
import {afterEach,beforeEach,expect,it,vi} from 'vitest'
import {cleanup,fireEvent,render,screen,waitFor} from '@testing-library/react'
import {QueryClient,QueryClientProvider} from '@tanstack/react-query'
import {CreateRoomDialog} from './CreateRoomDialog'
const api=vi.hoisted(()=>({getMachines:vi.fn(),createRoom:vi.fn()}))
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
