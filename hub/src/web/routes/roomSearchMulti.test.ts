import { expect, it } from 'bun:test'
import { Hono } from 'hono'
import { Database } from 'bun:sqlite'
import { RoomStore } from '../../rooms/store'
import type { Store } from '../../store'
import type { WebAppEnv } from '../middleware/auth'
import { createRoomsRoutes } from './rooms'

it('searches multiple historical speakers with bound pagination and Room/owner isolation',async()=>{
    const db=new Database(':memory:'),rooms=new RoomStore(db)
    const app=new Hono<WebAppEnv>();app.use('*',async(c,next)=>{c.set('namespace',c.req.header('ns')||'test');c.set('userId',Number(c.req.header('uid')||1));await next()})
    app.route('/',createRoomsRoutes({rooms} as Store,()=>null))
    try{
        const room=rooms.createRoom('test',1,{commandId:crypto.randomUUID(),name:'Private',directory:'/tmp',arrangement:''}).snapshot.room
        const other=rooms.createRoom('test',1,{commandId:crypto.randomUUID(),name:'Other',directory:'/tmp',arrangement:''}).snapshot.room
        const seed=(roomId:string,actor:string,text:string)=>{
            const event=rooms.postHumanMessage('test',roomId,1,{commandId:crypto.randomUUID(),text,recipientIds:[]}).event
            db.prepare("UPDATE room_events SET actor_id=?,actor_kind='worker',actor_display_name=? WHERE id=?").run(actor,actor,event.id);return event
        }
        const first=seed(room.id,'retired-writer','中文 first'),excluded=seed(room.id,'not-selected','中文 excluded'),last=seed(room.id,'retired-reviewer','中文 last')
        seed(other.id,'retired-writer','中文 cross-room')
        const url=`/rooms/${room.id}/messages/search?q=${encodeURIComponent('中文')}&actorIds=retired-writer&actorIds=retired-reviewer&limit=1`
        const page=await(await app.request(url)).json() as {results:Array<{eventId:string}>;nextBeforeSeq:number;scannedCount:number}
        expect(page.results.map(r=>r.eventId)).toEqual([last.id]);expect(page.scannedCount).toBeLessThanOrEqual(1000)
        const next=await(await app.request(url+'&beforeSeq='+page.nextBeforeSeq)).json() as typeof page
        expect(next.results.map(r=>r.eventId)).toEqual([first.id]);expect(next.results.some(r=>r.eventId===excluded.id)).toBe(false)
        expect((await app.request(url,{headers:{uid:'2'}})).status).toBe(403)
        expect((await app.request(url,{headers:{ns:'other'}})).status).toBe(404)
        expect((await app.request(url+Array.from({length:51},(_,i)=>'&actorIds='+i).join(''))).status).toBe(400)
        expect((await app.request(`/rooms/${room.id}/events/${first.id}`)).status).toBe(200)
        expect((await app.request(`/rooms/${other.id}/events/${first.id}`)).status).toBe(404)
        const speakers=await(await app.request(`/rooms/${room.id}/messages/speakers`)).json() as {speakers:Array<{id:string}>}
        expect(speakers.speakers.map(s=>s.id)).toContain('retired-writer')
    }finally{db.close()}
})
