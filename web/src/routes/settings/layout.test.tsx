import {afterEach,beforeEach,expect,it,vi} from 'vitest'
import {cleanup,fireEvent,render,screen,waitFor} from '@testing-library/react'
import SettingsLayout from './layout'
const mocks=vi.hoisted(()=>({navigate:vi.fn(),getRooms:vi.fn(),search:{} as {returnRoom?:string}}))
vi.mock('@tanstack/react-router',()=>({Outlet:()=>null,useNavigate:()=>mocks.navigate,useLocation:({select}:any)=>select({pathname:'/settings',search:mocks.search})}))
vi.mock('@/lib/app-context',()=>({useAppContext:()=>({api:{getRooms:mocks.getRooms}})}))
vi.mock('@/lib/use-translation',()=>({useTranslation:()=>({t:(key:string)=>key})}))
vi.mock('@/components/settings/SettingsNav',()=>({SettingsNav:()=>null}))
afterEach(cleanup)
beforeEach(()=>{vi.clearAllMocks();mocks.search={};mocks.getRooms.mockResolvedValue({rooms:[{id:'current'}],deletedRooms:[]})})
it('one right-hand return replaces duplicate Back/Rooms; ignores stale storage and history',async()=>{
 sessionStorage.setItem('agent-room:return-room','stale');render(<SettingsLayout/>)
 expect(screen.getAllByRole('button')).toHaveLength(1)
 expect(sessionStorage.getItem('agent-room:return-room')).toBeNull()
 fireEvent.click(screen.getByRole('button',{name:'Back to Room'}))
 await waitFor(()=>expect(mocks.navigate).toHaveBeenCalledWith({to:'/rooms',replace:true}))
 expect(mocks.getRooms).not.toHaveBeenCalled()
})
it('uses only the current navigation Room after checking access',async()=>{
 mocks.search={returnRoom:'current'};render(<SettingsLayout/>);fireEvent.click(screen.getByRole('button',{name:'Back to Room'}))
 await waitFor(()=>expect(mocks.navigate).toHaveBeenCalledWith({to:'/rooms/$roomId',params:{roomId:'current'},replace:true}))
})
it.each(['missing','failed'])('inaccessible return Room falls back to Rooms (%s)',async(kind)=>{
 mocks.search={returnRoom:'missing'};if(kind==='failed')mocks.getRooms.mockRejectedValue(Error('Unavailable'))
 render(<SettingsLayout/>);fireEvent.click(screen.getByRole('button',{name:'Back to Room'}))
 await waitFor(()=>expect(mocks.navigate).toHaveBeenCalledWith({to:'/rooms',replace:true}))
})
