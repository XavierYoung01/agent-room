import {afterEach,expect,it,vi} from 'vitest'
import {cleanup,fireEvent,render,screen,waitFor} from '@testing-library/react'
import {QueryClient,QueryClientProvider} from '@tanstack/react-query'
import {RoomLifecycleControls} from './rooms'
const api=vi.hoisted(()=>({deleteRoom:vi.fn(),getRoomArchiveImpact:vi.fn(),getRoomReminders:vi.fn(),getRoom:vi.fn()}))
vi.mock('@tanstack/react-router',()=>({useNavigate:()=>vi.fn(),useMatchRoute:()=>()=>false,Link:()=>null}))
vi.mock('@/lib/app-context',()=>({useAppContext:()=>({api,user:{id:1}})}))
afterEach(()=>{cleanup();vi.clearAllMocks()})
function mount(){return render(<QueryClientProvider client={new QueryClient({defaultOptions:{queries:{retry:false},mutations:{retry:false}}})}><RoomLifecycleControls room={{id:'fixture-room',name:'Research',ownerUserId:1,lifecycleState:'active'} as any}/></QueryClientProvider>)}
async function open(){fireEvent.click(screen.getByRole('button',{name:'Actions for Research'}));fireEvent.click(await screen.findByRole('button',{name:'Archive room'}));await screen.findByRole('dialog')}
it('one confirmation archives the exact Room without typing or preliminary API checks',async()=>{
 api.deleteRoom.mockResolvedValue({});mount();await open()
 expect(screen.queryByRole('textbox')).toBeNull();expect(api.getRoomArchiveImpact).not.toHaveBeenCalled();expect(api.getRoomReminders).not.toHaveBeenCalled();expect(api.getRoom).not.toHaveBeenCalled()
 fireEvent.click(screen.getByRole('button',{name:'Confirm'}));await waitFor(()=>expect(api.deleteRoom).toHaveBeenCalledExactlyOnceWith('fixture-room','Research',expect.any(String)))
 await waitFor(()=>expect(screen.queryByRole('dialog')).toBeNull())
})
it('cancel has no mutation and the pending confirmation cannot be submitted twice',async()=>{
 mount();await open();fireEvent.click(screen.getByRole('button',{name:'Cancel'}));expect(api.deleteRoom).not.toHaveBeenCalled()
 let settle!:(value:any)=>void;api.deleteRoom.mockImplementation(()=>new Promise(resolve=>{settle=resolve}));await open()
 fireEvent.click(screen.getByRole('button',{name:'Confirm'}));await screen.findByRole('button',{name:'Archiving…'})
 fireEvent.click(screen.getByRole('button',{name:'Archiving…'}));expect(api.deleteRoom).toHaveBeenCalledTimes(1);expect(screen.getByRole('button',{name:'Cancel'})).toBeDisabled()
 settle({});await waitFor(()=>expect(screen.queryByRole('dialog')).toBeNull())
})
it('failed archive stays visible and reuses the same command on an explicit retry',async()=>{
 api.deleteRoom.mockRejectedValueOnce(Error('Room changed; refresh')).mockResolvedValue({});mount();await open()
 fireEvent.click(screen.getByRole('button',{name:'Confirm'}));await screen.findByRole('alert');expect(api.deleteRoom).toHaveBeenCalledTimes(1)
 fireEvent.click(screen.getByRole('button',{name:'Confirm'}));await waitFor(()=>expect(api.deleteRoom).toHaveBeenCalledTimes(2));expect(api.deleteRoom.mock.calls[1]).toEqual(api.deleteRoom.mock.calls[0])
})

it('keeps the archive dialog open for an uncertain Agent and only checks on explicit retry',async()=>{
 api.deleteRoom.mockResolvedValueOnce({archiveState:'waiting',pendingAgents:[{displayName:'Alex',state:'unknown'}]}).mockResolvedValue({archiveState:'archived'});mount();await open();fireEvent.click(screen.getByRole('button',{name:'Confirm'}));
 await screen.findByText('Alex · Stop not confirmed');expect(screen.getByRole('dialog')).toBeDefined();expect(api.deleteRoom).toHaveBeenCalledTimes(1);
 fireEvent.click(screen.getByRole('button',{name:'Check again'}));await waitFor(()=>expect(screen.queryByRole('dialog')).toBeNull());expect(api.deleteRoom.mock.calls[1]).toEqual(api.deleteRoom.mock.calls[0]);
});
