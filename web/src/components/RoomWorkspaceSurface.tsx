import { Outlet, useLocation } from '@tanstack/react-router'
import RoomsPage from '@/routes/rooms'

/** The Room remains at the same React position while Settings routes change.
 * Only the current URL's returnRoom may select its background, never stale storage. */
export function RoomWorkspaceSurface() {
    const location=useLocation()
    const settings=location.pathname==='/settings'||location.pathname.startsWith('/settings/')
    const room=location.pathname==='/rooms'||location.pathname.startsWith('/rooms/')
    const search=location.search as {returnRoom?:unknown}
    const returnRoom=typeof search.returnRoom==='string'?search.returnRoom:null
    const routeRoom=location.pathname.startsWith('/rooms/')?decodeURIComponent(location.pathname.slice('/rooms/'.length)):null
    return <>
        {room||settings?<RoomsPage background={settings} roomId={settings?returnRoom:routeRoom}/>:null}
        <Outlet/>
    </>
}
