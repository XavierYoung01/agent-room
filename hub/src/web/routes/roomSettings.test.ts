import { expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { Hono } from 'hono'
import { SignJWT } from 'jose'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../../store'
import { RoomStore } from '../../rooms/store'
import { createRoomsRoutes } from './rooms'
import { createAuthMiddleware, type WebAppEnv } from '../middleware/auth'

const id = () => crypto.randomUUID()
const create = (store: Store, name = 'Private') => store.rooms.createRoom('default', 1,
    { commandId: id(), name, directory: '', arrangement: '' }).snapshot.room
const post = (store: Store, roomId: string) => store.rooms.postHumanMessage('default', roomId, 1,
    { commandId: id(), text: 'Please continue', recipientIds: [] })

test('bound native Manager gets ordinary input while disabled and one supervision wake after enabling', () => {
    const db = new Database(':memory:')
    db.exec(`PRAGMA foreign_keys=ON;
        CREATE TABLE sessions(id TEXT PRIMARY KEY,namespace TEXT,machine_id TEXT,metadata TEXT);
        CREATE TABLE machines(id TEXT PRIMARY KEY,namespace TEXT,active INTEGER);
        INSERT INTO machines VALUES('private-machine','default',1)`)
    const rooms = new RoomStore(db)
    try {
        const room = rooms.createRoom('default', 1, { commandId: id(), name: 'Native', directory: '/tmp', arrangement: '', native: true }).snapshot.room
        const reservation = rooms.native.reservePermanentAgent('default', room.id, 1, {
            commandId: id(), role: 'manager', displayName: 'Manager', provider: 'codex', workspace: '/tmp',
            machineId: 'private-machine', contextPolicy: { mode: 'off' },
        }).reservation
        rooms.native.markLaunchStarted(room.id, reservation.commandId)
        const receipt = { roomId: room.id, commandId: reservation.commandId, memberId: reservation.memberId,
            launchNonce: reservation.launchNonce, provider: 'codex' as const, nativeSessionKey: id(),
            providerStoreFingerprint: 'a'.repeat(64), hapiSessionId: id(), machineId: 'private-machine', runnerGeneration: 'private-runner' }
        db.prepare('INSERT INTO sessions VALUES(?,?,?,?)').run(receipt.hapiSessionId, 'default', receipt.machineId,
            JSON.stringify({ startedBy: 'runner', machineId: receipt.machineId, codexSessionId: receipt.nativeSessionKey,
                codexStoreFingerprint: receipt.providerStoreFingerprint, capabilities: { concurrentClients: true } }))
        rooms.native.bindTaskSession('default', receipt)
        const issued = rooms.prepareNativeTaskEnrollment('default', room.id, reservation.commandId)
        rooms.activateNativeTaskEnrollment('default', room.id, reservation.commandId, issued.credentialId, issued.token, issued.hapiSessionId, 'private-runner')
        const off = rooms.updateRoomSettings('default', room.id, 1, { commandId: id(), expectedRevision: rooms.roomSettings('default',room.id,1).revision, autoSupervision: false })
        const ordinary = rooms.postHumanMessage('default', room.id, 1, { commandId: id(), text: 'Continue', recipientIds: [] })
        expect(ordinary.deliveries).toHaveLength(1)
        expect(ordinary.deliveries[0]!.sessionId).toBe(receipt.hapiSessionId)
        expect(rooms.claimDueSupervisionWakes(Date.now() + 7_200_000)).toHaveLength(0)
        rooms.updateRoomSettings('default', room.id, 1, { commandId: id(), expectedRevision: off.settings.revision, autoSupervision: true })
        expect(rooms.activeManagerSupervision('default', room.id, 1)).toBeNull()
        rooms.postHumanMessage('default', room.id, 1, { commandId: id(), text: 'Next', recipientIds: [] })
        const dueAt = rooms.activeManagerSupervision('default', room.id, 1)!.nextWakeAt + 1
        const wake = rooms.claimDueSupervisionWakes(dueAt)
        expect(wake).toHaveLength(1); expect(wake[0]!.deliveries).toHaveLength(1)
        expect(wake[0]!.deliveries[0]!.sessionId).toBe(receipt.hapiSessionId)
        expect(rooms.claimDueSupervisionWakes(dueAt)).toHaveLength(0)
    } finally { db.close() }
})

test('Room settings persist across reopen, isolate Rooms, and only supervise subsequent messages when re-enabled', () => {
    const dir = mkdtempSync(join(tmpdir(), 'room-settings-'))
    let store = new Store(join(dir, 'private.db'))
    try {
        const room = create(store), other = create(store, 'Other')
        expect(store.rooms.roomSettings('default', room.id, 1)).toEqual({ autoSupervision: true, revision: 0 })
        post(store, room.id)
        expect(store.rooms.activeManagerSupervision('default', room.id, 1)).not.toBeNull()
        const off = store.rooms.updateRoomSettings('default', room.id, 1, { commandId: id(), expectedRevision: 0, autoSupervision: false })
        expect(off.settings.autoSupervision).toBe(false)
        expect(store.rooms.latestManagerSupervision('default', room.id, 1)?.state).toBe('cancelled')
        const message = post(store, room.id)
        expect(message.event.kind).toBe('message')
        expect(store.rooms.activeManagerSupervision('default', room.id, 1)).toBeNull()
        post(store, other.id)
        expect(store.rooms.activeManagerSupervision('default', other.id, 1)).not.toBeNull()
        store.close(); store = new Store(join(dir, 'private.db'))
        expect(store.rooms.roomSettings('default', room.id, 1)).toEqual(off.settings)
        const on = store.rooms.updateRoomSettings('default', room.id, 1,
            { commandId: id(), expectedRevision: off.settings.revision, autoSupervision: true })
        expect(store.rooms.activeManagerSupervision('default', room.id, 1)).toBeNull()
        post(store, room.id)
        expect(store.rooms.activeManagerSupervision('default', room.id, 1)).not.toBeNull()
        expect(on.settings.autoSupervision).toBe(true)
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('disable cancels only pending supervision wakes, preserves ordinary/in-flight deliveries, and emits no Agent input', () => {
    const store = new Store(':memory:')
    const db = (store.rooms as unknown as { db: Database }).db
    try {
        const room = create(store), other = create(store, 'Other')
        post(store, room.id); post(store, other.id)
        const wakes = store.rooms.claimDueSupervisionWakes(Date.now() + 7_200_000)
        const wake = wakes.find(w => w.event.roomId === room.id)!.event
        const otherWake = wakes.find(w => w.event.roomId === other.id)!.event
        const normal = post(store, room.id).event
        const states = ['pending', 'sending', 'unknown', 'accepted']
        for (const [epoch,state] of states.entries()) db.prepare(`INSERT INTO room_deliveries
            (id,room_id,event_id,member_id,session_id,control_epoch,state,created_at,updated_at)
            VALUES (?,?,?,?,?,?,?,1,1)`).run(id(), room.id, wake.id, room.managerMemberId, 'private', epoch, state)
        for (const [roomId,eventId,memberId] of [[room.id, normal.id, room.managerMemberId], [other.id, otherWake.id, other.managerMemberId]]) {
            db.prepare(`INSERT INTO room_deliveries
                (id,room_id,event_id,member_id,session_id,control_epoch,state,created_at,updated_at)
                VALUES (?,?,?,?,?,0,'pending',1,1)`).run(id(), roomId!, eventId!, memberId!, 'private')
        }
        const before = db.prepare('SELECT count(*) AS n FROM room_deliveries').get()
        const result = store.rooms.updateRoomSettings('default', room.id, 1, { commandId: id(), expectedRevision: 0, autoSupervision: false })
        expect(result.event.recipientIds).toEqual([])
        expect(db.prepare('SELECT count(*) AS n FROM room_deliveries').get()).toEqual(before)
        expect(store.rooms.listDeliveriesForEvent(wake.id).map(d => d.state).sort()).toEqual(['accepted', 'canceled', 'sending', 'unknown'])
        expect(store.rooms.listDeliveriesForEvent(normal.id)[0]!.state).toBe('pending')
        expect(store.rooms.listDeliveriesForEvent(otherWake.id)[0]!.state).toBe('pending')
        expect(store.rooms.claimDueSupervisionWakes(Date.now() + 14_400_000).some(w => w.event.roomId === room.id)).toBe(false)
        expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    } finally { store.close() }
})

test('Room settings API enforces owner/namespace, input bounds, exact idempotency and revision conflicts', async () => {
    const store = new Store(':memory:'), secret = new TextEncoder().encode('private-room-settings')
    const headers = async (uid = 1, ns = 'default') => ({ 'content-type': 'application/json', authorization: 'Bearer ' +
        await new SignJWT({ uid, ns }).setProtectedHeader({ alg: 'HS256' }).setExpirationTime('1h').sign(secret) })
    try {
        const app = new Hono<WebAppEnv>(); app.use('/api/*', createAuthMiddleware(secret)); app.route('/api', createRoomsRoutes(store, () => null))
        const room = create(store), other = create(store, 'Other'), path = `/api/rooms/${room.id}/settings`
        const input = { commandId: id(), expectedRevision: 0, autoSupervision: false }, body = JSON.stringify(input)
        for (const method of ['GET', 'PUT']) {
            expect((await app.request(path, { method, ...(method === 'PUT' ? { body } : {}) })).status).toBe(401)
            expect((await app.request(path, { method, headers: await headers(2), ...(method === 'PUT' ? { body } : {}) })).status).toBe(403)
            expect((await app.request(path, { method, headers: await headers(1, 'other'), ...(method === 'PUT' ? { body } : {}) })).status).toBe(404)
        }
        for (const patch of [{ autoSupervision: 'false' }, { expectedRevision: -1 }, { unrelated: true }]) {
            expect((await app.request(path, { method: 'PUT', headers: await headers(), body: JSON.stringify({ ...input, ...patch }) })).status).toBe(400)
        }
        const first = await app.request(path, { method: 'PUT', headers: await headers(), body })
        expect(first.status).toBe(200)
        const settings = await first.json()
        expect(await (await app.request(path, { headers: await headers() })).json()).toEqual(settings)
        expect(await (await app.request(path, { method: 'PUT', headers: await headers(), body })).json()).toEqual(settings)
        for (const patch of [{ commandId: id() }, { autoSupervision: true }]) {
            expect((await app.request(path, { method: 'PUT', headers: await headers(), body: JSON.stringify({ ...input, ...patch }) })).status).toBe(409)
        }
        expect(store.rooms.roomSettings('default', other.id, 1)).toEqual({ autoSupervision: true, revision: 0 })
        expect((await app.request(path, { headers: await headers() })).headers.get('cache-control')).toBe('no-store')
    } finally { store.close() }
})

test('new native Room defaults off durably, creation retry does not reset an explicit choice, old Rooms stay unchanged',()=>{
 const dir=mkdtempSync(join(tmpdir(),'room-default-off-')),file=join(dir,'private.db');let store=new Store(file)
 try{
  const existing=create(store,'Existing'),input={commandId:id(),name:'New native',directory:'/tmp',arrangement:'',native:true}
  const created=store.rooms.createRoom('default',1,input),room=created.snapshot.room
  const settings=store.rooms.roomSettings('default',room.id,1)
  expect(settings).toEqual({autoSupervision:false,revision:2})
  expect(store.rooms.listEvents('default',room.id,0,100).events.find(event=>event.kind==='room_settings_updated')?.payload).toMatchObject({autoSupervision:false,initial:true})
  post(store,room.id);expect(store.rooms.latestManagerSupervision('default',room.id,1)).toBeNull();expect(store.rooms.claimDueSupervisionWakes(Date.now()+7200000)).toHaveLength(0)
  expect(store.rooms.roomSettings('default',existing.id,1)).toEqual({autoSupervision:true,revision:0})
  expect(()=>store.rooms.roomSettings('default',room.id,2)).toThrow('Only the room owner')
  store.close();store=new Store(file);expect(store.rooms.roomSettings('default',room.id,1)).toEqual(settings)
  const enabled=store.rooms.updateRoomSettings('default',room.id,1,{commandId:id(),expectedRevision:settings.revision,autoSupervision:true})
  expect(store.rooms.createRoom('default',1,input).inserted).toBe(false)
  expect(store.rooms.roomSettings('default',room.id,1)).toEqual(enabled.settings)
  post(store,room.id);expect(store.rooms.activeManagerSupervision('default',room.id,1)).not.toBeNull()
  const db=new Database(file);try{expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])}finally{db.close()}
 }finally{store.close();rmSync(dir,{recursive:true,force:true})}
})

test('native Room archive confirmation is owner-scoped/idempotent and preserves uncertain delivery fences without stopping Agents',async()=>{
 const store=new Store(':memory:'),db=(store.rooms as unknown as {db:Database}).db,secret=new TextEncoder().encode('private-archive-confirmation')
 const headers=async(uid=1,ns='default')=>({'content-type':'application/json',authorization:'Bearer '+await new SignJWT({uid,ns}).setProtectedHeader({alg:'HS256'}).setExpirationTime('1h').sign(secret)})
 try{
  const app=new Hono<WebAppEnv>();app.use('/api/*',createAuthMiddleware(secret));app.route('/api',createRoomsRoutes(store,()=>null))
  const room=store.rooms.createRoom('default',1,{commandId:id(),name:'Native archive',directory:'/tmp',arrangement:'',native:true}).snapshot.room
  const other=create(store,'Other'),before=store.rooms.getSnapshot('default',room.id).members
  const states=['pending','sending','unknown'],deliveryIds=states.map(state=>{
   const event=post(store,room.id).event,delivery=id()
   db.prepare(`INSERT INTO room_deliveries(id,room_id,event_id,member_id,session_id,control_epoch,state,created_at,updated_at) VALUES(?,?,?,?,'private-native-session',0,?,1,1)`).run(delivery,room.id,event.id,room.managerMemberId,state)
   return delivery
  })
  const input={commandId:id(),confirmation:room.name},path=`/api/rooms/${room.id}/delete`
  const send=async(uid=1,ns='default')=>app.request(path,{method:'POST',headers:await headers(uid,ns),body:JSON.stringify(input)})
  expect((await send(2)).status).toBe(403);expect((await send(1,'other')).status).toBe(404)
  expect((await send()).status).toBe(201);expect((await send()).status).toBe(200)
  expect(store.rooms.getSnapshot('default',room.id).members).toEqual(before)
  expect(deliveryIds.map(delivery=>store.rooms.getDeliveryById(delivery)?.state)).toEqual(['canceled','unknown','unknown'])
  store.rooms.restoreRoom('default',room.id,1,id());expect(store.rooms.claimNextDelivery()).toBeNull()
  expect(store.rooms.getSnapshot('default',other.id).room.lifecycleState).toBe('active');expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
 }finally{store.close()}
})
