import { expect, it } from 'bun:test'
import { Database } from 'bun:sqlite'
import { Hono } from 'hono'
import { RoomStore } from '../../rooms/store'
import { createNativeRoomsRoutes } from './nativeRooms'
import type { WebAppEnv } from '../middleware/auth'
import type { Store } from '../../store'
import type { SyncEngine } from '../../sync/syncEngine'

function fixture() {
    const db = new Database(':memory:')
    db.exec(`PRAGMA foreign_keys=ON; CREATE TABLE sessions(id TEXT PRIMARY KEY,namespace TEXT,machine_id TEXT,metadata TEXT);
        CREATE TABLE machines(id TEXT PRIMARY KEY,namespace TEXT,active INTEGER); INSERT INTO machines VALUES ('runner','test',1)`)
    const rooms = new RoomStore(db)
    const room = rooms.createRoom('test',1,{commandId:crypto.randomUUID(),name:'Delegated',directory:'/tmp',arrangement:'',native:true}).snapshot.room
    db.prepare("UPDATE room_members SET state='ready' WHERE id=?").run(room.managerMemberId)
    db.prepare('INSERT INTO room_worker_credentials(id,room_id,member_id,token_hash,created_at) VALUES (?,?,?,?,1)')
        .run('manager-credential',room.id,room.managerMemberId,'fixture-hash')
    db.prepare(`INSERT INTO room_native_manager_leases(room_id,member_id,credential_id,generation,control_epoch,policy_revision,state,updated_at)
        VALUES (?,?,?,1,0,0,'active',1)`).run(room.id,room.managerMemberId,'manager-credential')
    const r = rooms.native.reserveTaskAgent('test',room.id,'manager-credential',{
        commandId:crypto.randomUUID(),provider:'codex',workspace:'/tmp'
    },'available').reservation
    rooms.native.selectLaunchMachine('test',room.id,r.commandId,'runner')
    rooms.native.markLaunchStarted(room.id,r.commandId)
    rooms.native.markLaunchUnknown(room.id,r.commandId)
    let confirmed = true, inspections = 0
    const engine = { inspectNativeRoomTask: async(request:any) => {
        inspections++
        expect(request.discardSetup).toBe(true)
        const { discardSetup, ...identity } = request
        return confirmed ? {state:'initial_failed',proof:{...identity,runnerGeneration:'generation',reason:'verified_exit',pid:777}} : {state:'unknown_attempt'}
    }} as unknown as SyncEngine
    const app = new Hono<WebAppEnv>()
    app.use('*',async(c,next)=>{c.set('namespace',c.req.header('ns')??'test');c.set('userId',Number(c.req.header('uid')??1));await next()})
    app.route('/',createNativeRoomsRoutes({rooms} as Store,()=>engine))
    const path = `/rooms/${room.id}/native/launches/${r.commandId}`
    const remove = (headers:Record<string,string>={}) => app.request(path+'/delete',{
        method:'POST',headers:{'content-type':'application/json',...headers},body:'{}'
    })
    return {db,rooms,room,r,app,path,remove,inspections:()=>inspections,unconfirmed:()=>confirmed=false}
}

it('lets the Room owner delete a proven failed Manager-delegated setup without replaying or removing another reservation',async()=>{
    const f = fixture()
    try {
        expect(f.r.ownerUserId).toBeNull()
        expect((await f.app.request(f.path+'/setup')).status).toBe(200)
        const before = f.rooms.native.listReservations('test',f.room.id)
        const response = await f.remove()
        expect(response.status).toBe(200);expect(await response.json()).toEqual({deleted:true})
        expect(f.rooms.native.setupVisible(f.room.id,f.r.commandId)).toBe(false)
        expect(f.rooms.native.getReservation('test',f.room.id,f.r.commandId)).toMatchObject({state:'failed',ownerUserId:null})
        expect(f.rooms.native.listReservations('test',f.room.id).length).toBe(before.length)
        expect((await f.remove()).status).toBe(200)
        expect(f.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    } finally { f.db.close() }
})
it('rejects a foreign owner/namespace and an unconfirmed delegated launch before deleting',async()=>{
    const f = fixture()
    try {
        expect((await f.remove({uid:'2'})).status).toBe(403)
        expect((await f.remove({ns:'other'})).status).toBe(404)
        expect(f.inspections()).toBe(0)
        f.unconfirmed()
        expect((await f.remove()).status).toBe(409)
        expect(f.rooms.native.setupVisible(f.room.id,f.r.commandId)).toBe(true)
        expect(f.rooms.native.getReservation('test',f.room.id,f.r.commandId)?.state).toBe('unknown_attempt')
    } finally { f.db.close() }
})
it.each([
    ["owner_user_id=2"], ["lifecycle='permanent'"], ["agent_role='manager'"],
    ["hapi_session_id='bound'"], ["native_session_key='bound'"],
    [`resume_session_id='saved',resume_store_fingerprint='${'a'.repeat(64)}'`],
])('never uses delegated setup access to bypass a bound, adopted, Manager or foreign reservation: %s',async(change)=>{
    const f = fixture()
    try {
        f.db.prepare(`UPDATE room_native_task_reservations SET ${change} WHERE command_id=?`).run(f.r.commandId)
        expect((await f.remove()).status).toBe(409)
        expect(f.inspections()).toBe(0)
    } finally { f.db.close() }
})
