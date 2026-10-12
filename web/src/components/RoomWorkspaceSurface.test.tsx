import {afterEach,expect,it,vi} from 'vitest'
import {cleanup,fireEvent,render,screen} from '@testing-library/react'
import {RoomWorkspaceSurface} from './RoomWorkspaceSurface'
const mocks=vi.hoisted(()=>({location:{pathname:'/rooms/current',search:{} as {returnRoom?:string}},mounts:0}))
vi.mock('@tanstack/react-router',()=>({useLocation:()=>mocks.location,Outlet:()=>mocks.location.pathname.startsWith('/settings')?<div>Settings layer</div>:null}))
vi.mock('@/routes/rooms',async()=>{const React=await import('react');return {default:({roomId}:any)=>{const [draft,setDraft]=React.useState('');React.useEffect(()=>{mocks.mounts++},[]);return <div><input aria-label="Draft" value={draft} onChange={event=>setDraft(event.target.value)}/><span>{roomId}</span></div>}}})
afterEach(()=>{cleanup();mocks.location={pathname:'/rooms/current',search:{}};mocks.mounts=0})
it('keeps Room mounted and draft intact across settings, nested settings and browser return',()=>{
    const view=render(<RoomWorkspaceSurface/>);const draft=screen.getByLabelText('Draft');fireEvent.change(draft,{target:{value:'Unsent'}})
    for(const pathname of ['/settings','/settings/chat','/settings/voice/advanced','/rooms/current']){
        mocks.location={pathname,search:pathname.startsWith('/settings')?{returnRoom:'current'}:{}};view.rerender(<RoomWorkspaceSurface/>)
        expect(screen.getByLabelText('Draft')).toBe(draft);expect(draft).toHaveValue('Unsent');expect(screen.getByText('current')).toBeInTheDocument()
    }
    expect(mocks.mounts).toBe(1)
})
it('direct Settings does not use a stale Room stored by a past navigation',()=>{
    sessionStorage.setItem('agent-room:return-room','other');mocks.location={pathname:'/settings',search:{}}
    render(<RoomWorkspaceSurface/>);expect(screen.queryByText('other')).toBeNull()
})
