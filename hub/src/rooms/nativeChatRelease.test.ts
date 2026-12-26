import {afterEach,describe,it,expect} from 'bun:test'
import {Database} from 'bun:sqlite'
import {RoomStore} from './store'
import {Hono} from 'hono'
import type {Store} from '../store'
import type {WebAppEnv} from '../web/middleware/auth'
import {createRoomsRoutes} from '../web/routes/rooms'
import {RoomDeliveryPump} from './hapiDeliveryAdapter'
import {RoomDeliveryDispatcher} from './dispatcher'
const uuid=()=>crypto.randomUUID(),fingerprint='a'.repeat(64),dbs:Database[]=[]
afterEach(()=>{for(const db of dbs.splice(0))db.close()})
function fixture() {
    const db=new Database(':memory:');dbs.push(db);db.exec('PRAGMA foreign_keys=ON')
    db.exec('CREATE TABLE sessions(id TEXT PRIMARY KEY,namespace TEXT,machine_id TEXT,metadata TEXT); CREATE TABLE machines(id TEXT PRIMARY KEY,namespace TEXT,active INTEGER); INSERT INTO machines VALUES (\'machine\',\'test\',1)')
    const store=new RoomStore(db),room=store.createRoom('test',1,{commandId:uuid(),name:'Read',directory:'/tmp',arrangement:'Work',native:true}).snapshot.room
    const r=store.native.reservePermanentAgent('test',room.id,1,{commandId:uuid(),role:'manager',displayName:'Manager',provider:'codex',workspace:'/tmp',machineId:'machine',contextPolicy:{mode:'off'}}).reservation
    store.native.markLaunchStarted(room.id,r.commandId)
    const receipt={roomId:room.id,commandId:r.commandId,memberId:r.memberId,launchNonce:r.launchNonce,provider:'codex' as const,nativeSessionKey:uuid(),providerStoreFingerprint:fingerprint,hapiSessionId:uuid(),machineId:'machine',runnerGeneration:'r1'}
    db.prepare('INSERT INTO sessions VALUES (?,?,?,?)').run(receipt.hapiSessionId,'test','machine',JSON.stringify({startedBy:'runner',machineId:'machine',codexSessionId:receipt.nativeSessionKey,codexStoreFingerprint:fingerprint,capabilities:{concurrentClients:true}}))
    store.native.bindTaskSession('test',receipt)
    const issued=store.prepareNativeTaskEnrollment('test',room.id,r.commandId)
    store.activateNativeTaskEnrollment('test',room.id,r.commandId,issued.credentialId,issued.token,issued.hapiSessionId,'r1')
    const post=(text='@manager hello')=>store.postHumanMessage('test',room.id,1,{commandId:uuid(),text,recipientIds:[r.memberId]})
    return {db,store,room,r,receipt,issued,post}
}

describe('automatic private-chat release version',()=>{
 it('does not release a later hold even at the same control epoch',()=>{
  const f=fixture(),first=f.store.setNativeOwnerControl('test',f.room.id,1,f.r.memberId,0,true)
  const later=f.store.setNativeOwnerControl('test',f.room.id,1,f.r.memberId,0,true)
  expect(later.controlUpdatedAt).toBeGreaterThan(first.controlUpdatedAt)
  const stale=f.store.setNativeOwnerControl('test',f.room.id,1,f.r.memberId,0,false,first.controlUpdatedAt)
  expect(stale).toMatchObject({held:true,stale:true})
  expect(f.db.prepare('SELECT automation_held FROM room_members WHERE id=?').get(f.r.memberId)).toMatchObject({automation_held:1})
  const result=f.store.setNativeOwnerControl('test',f.room.id,1,f.r.memberId,0,false,later.controlUpdatedAt)
  expect(result.held).toBe(false)
 })
 it('keeps pending messages intact and claimable after a matching release, while preserving identity guards',()=>{
  const f=fixture(),hold=f.store.setNativeOwnerControl('test',f.room.id,1,f.r.memberId,0,true),post=f.post()
  expect(f.store.nativeDeliveryBindingValid(post.deliveries[0])).toBe(false)
  expect(()=>f.store.setNativeOwnerControl('other',f.room.id,1,f.r.memberId,0,false,hold.controlUpdatedAt)).toThrow()
  expect(()=>f.store.setNativeOwnerControl('test',f.room.id,2,f.r.memberId,0,false,hold.controlUpdatedAt)).toThrow()
  expect(()=>f.store.setNativeOwnerControl('test',f.room.id,1,f.r.memberId,1,false,hold.controlUpdatedAt)).toThrow()
  f.store.setNativeOwnerControl('test',f.room.id,1,f.r.memberId,0,false,hold.controlUpdatedAt)
  expect(f.store.nativeDeliveryBindingValid(post.deliveries[0])).toBe(true)
  expect(f.db.prepare('SELECT state,attempt_count FROM room_deliveries WHERE id=?').get(post.deliveries[0].id)).toEqual({state:'pending',attempt_count:0})
 })
})


function controlApi(f: ReturnType<typeof fixture>, wake: () => void) {
    const app = new Hono<WebAppEnv>()
    app.use('*', async (c, next) => {
        c.set('namespace', c.req.header('ns') ?? 'test')
        c.set('userId', Number(c.req.header('uid') ?? 1))
        await next()
    })
    app.route('/', createRoomsRoutes({ rooms: f.store } as Store, () => null,
        undefined, undefined, () => null, wake))
    return (held: boolean, extra: Record<string, unknown> = {}, headers: Record<string, string> = {}) =>
        app.request(`/rooms/${f.room.id}/native/agents/${f.r.memberId}/control`, {
            method: 'POST', headers: { 'content-type': 'application/json', ...headers },
            body: JSON.stringify({ held, expectedControlEpoch: 0, ...extra })
        })
}

describe('Room delivery resumes after native chat control releases', () => {
    it('wakes an idle pump through the real HTTP route and delivers only untouched pending input', async () => {
        const f = fixture()
        const unknownPost = f.post('@manager unknown earlier input')
        const unknown = f.store.claimNextDelivery()!
        f.store.markDeliveryUnknown(unknown.id, unknown.attemptId!, 'original transport uncertain')
        const acceptedPost = f.post('@manager accepted earlier input')
        const accepted = f.store.claimNextDelivery()!
        f.store.markDeliveryAccepted(accepted.id, accepted.attemptId!, accepted.id)
        const sendingPost = f.post('@manager currently sending input')
        const sending = f.store.claimNextDelivery()!
        // Existing in-flight attempts remain fenced when control is released.
        f.db.prepare("UPDATE room_members SET automation_held=1,state='held' WHERE id=?").run(f.r.memberId)
        const pendingPost = f.post('@manager queued while private chat was open')
        const sent: string[] = []
        const pump = new RoomDeliveryPump(new RoomDeliveryDispatcher(f.store, {
            send: async delivery => { sent.push(delivery.id); return { status: 'accepted', receipt: delivery.id } }
        }), f.store)
        pump.wake()
        await pump.waitForIdle()
        expect(sent).toEqual([])
        expect(f.store.nextEligibleDeliveryAt()).toBeNull()
        let wakes = 0
        const post = controlApi(f, () => { wakes++; pump.wake() })
        const response = await post(false)
        expect(response.status).toBe(200)
        expect(await response.json()).toMatchObject({ held: false })
        await pump.waitForIdle()
        expect(wakes).toBe(1)
        expect(sent).toEqual([pendingPost.deliveries[0].id])
        expect(f.store.getDeliveryById(pendingPost.deliveries[0].id)).toMatchObject({ state: 'accepted', attemptCount: 1 })
        expect(f.store.getDeliveryById(unknownPost.deliveries[0].id)).toMatchObject({ state: 'unknown', attemptCount: 1 })
        expect(f.store.getDeliveryById(acceptedPost.deliveries[0].id)).toMatchObject({ state: 'accepted', attemptCount: 1 })
        expect(f.store.getDeliveryById(sendingPost.deliveries[0].id)).toMatchObject({ state: 'sending', attemptCount: 1, attemptId: sending.attemptId })
        expect((await post(false)).status).toBe(200)
        await pump.waitForIdle()
        expect(sent).toEqual([pendingPost.deliveries[0].id])
    })

    it('does not wake for a hold, stale automatic cleanup, or rejected release', async () => {
        const f = fixture()
        let wakes = 0
        const post = controlApi(f, () => { wakes++ })
        const first = await post(true)
        const firstHold = await first.json() as { controlUpdatedAt: number }
        expect(first.status).toBe(200)
        expect(wakes).toBe(0)
        expect((await post(true)).status).toBe(200)
        const stale = await post(false, { expectedControlUpdatedAt: firstHold.controlUpdatedAt })
        expect(await stale.json()).toMatchObject({ held: true, stale: true })
        expect((await post(false, { expectedControlEpoch: 1 })).status).toBe(409)
        expect((await post(false, {}, { uid: '2' })).status).toBe(403)
        expect((await post(false, {}, { ns: 'other' })).status).toBe(404)
        expect(wakes).toBe(0)
        expect(f.db.prepare('SELECT automation_held FROM room_members WHERE id=?').get(f.r.memberId)).toMatchObject({ automation_held: 1 })
        expect((await post(false)).status).toBe(200)
        expect(wakes).toBe(1)
    })
})
