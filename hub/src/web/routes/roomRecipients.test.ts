import { expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { Hono } from 'hono'
import { SignJWT } from 'jose'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../../store'
import { roomMentionedMembers } from '../../rooms/mentions'
import { createRoomsRoutes } from './rooms'
import { createAuthMiddleware, type WebAppEnv } from '../middleware/auth'
const id = () => crypto.randomUUID()

function fixture(path = ':memory:') {
    const store = new Store(path)
    const db = (store.rooms as unknown as { db: Database }).db
    const room = store.rooms.createRoom('default', 1, { commandId: id(), name: 'Private', directory: '/tmp', arrangement: '', native: true }).snapshot.room
    db.prepare("INSERT INTO machines(id,namespace,metadata,metadata_version,active,active_at,created_at,updated_at) VALUES('private-machine','default','{}',1,1,1,1,1)").run()
    const bind = (role: 'manager' | 'worker', displayName: string) => {
        const reservation = store.rooms.native.reservePermanentAgent('default', room.id, 1, {
            commandId: id(), role, displayName, provider: 'codex', workspace: '/tmp', machineId: 'private-machine', contextPolicy: { mode: 'off' }
        }).reservation
        store.rooms.native.markLaunchStarted(room.id, reservation.commandId)
        const receipt = { roomId: room.id, commandId: reservation.commandId, memberId: reservation.memberId,
            launchNonce: reservation.launchNonce, provider: 'codex' as const, nativeSessionKey: id(), providerStoreFingerprint: 'a'.repeat(64),
            hapiSessionId: id(), machineId: 'private-machine', runnerGeneration: 'private-runner' }
        db.prepare('INSERT INTO sessions(id,namespace,machine_id,metadata,metadata_version,active,active_at,created_at,updated_at) VALUES(?,?,?,?,1,1,1,1,1)').run(receipt.hapiSessionId, 'default', receipt.machineId,
            JSON.stringify({ startedBy: 'runner', machineId: receipt.machineId, codexSessionId: receipt.nativeSessionKey, codexStoreFingerprint: receipt.providerStoreFingerprint, capabilities: { concurrentClients: true } }))
        store.rooms.native.bindTaskSession('default', receipt)
        const issued = store.rooms.prepareNativeTaskEnrollment('default', room.id, reservation.commandId)
        store.rooms.activateNativeTaskEnrollment('default', room.id, reservation.commandId, issued.credentialId, issued.token, issued.hapiSessionId, 'private-runner')
        return reservation.memberId
    }
    const manager = bind('manager', 'Manager'), worker = bind('worker', 'Analyst')
    store.rooms.updateRoomSettings('default', room.id, 1, { commandId: id(), expectedRevision: 0, autoSupervision: false })
    const send = (text: string, revision?: number, commandId = id()) => store.rooms.postHumanMessage('default', room.id, 1,
        { commandId, text, recipientIds: [], recipientSelectionRevision: revision })
    const choose = (memberIds: string[], expectedRevision = store.rooms.messageRecipients('default', room.id, 1).revision, commandId = id()) =>
        store.rooms.updateMessageRecipients('default', room.id, 1, { commandId, expectedRevision, memberIds })
    return { store, db, room, manager, worker, send, choose }
}

test('saved group adds visible mentions to the exact body delivered to each binding', () => {
    const f = fixture()
    try {
        expect(f.send('Default').event.recipientIds).toEqual([f.manager])
        const selected = f.choose([f.manager, f.worker]).recipients
        const result = f.send('Discuss together', selected.revision)
        expect(result.event.recipientIds).toEqual([f.manager, f.worker])
        expect(result.event.payload.text).toBe('@manager @analyst\nDiscuss together')
        expect(result.event.payload.composerText).toBe('Discuss together')
        expect(f.send('@analyst explicit').event.payload.text).toBe('@analyst explicit')
        expect(() => f.send('x'.repeat(100_000))).toThrow('too long')
        expect(result.deliveries).toHaveLength(2)
        expect(result.deliveries.every(d => d.state === 'pending' && d.sessionId && d.controlEpoch >= 0)).toBe(true)
        expect(f.store.rooms.activeManagerSupervision('default', f.room.id, 1)).toBeNull()
        const handle = 'analyst'
        expect(roomMentionedMembers('@analyst only', f.store.rooms.getSnapshot('default', f.room.id).members).map(m => m.id)).toEqual([f.worker])
        expect(f.send(`@${handle} only`).event.recipientIds).toEqual([f.worker])
        expect(f.store.rooms.messageRecipients('default', f.room.id, 1)).toEqual(selected)
        expect(f.send('Next group').event.recipientIds).toEqual([f.manager, f.worker])
        expect(f.send('`@manager` is quoted code').event.recipientIds).toEqual([f.manager, f.worker])
        expect(f.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    } finally { f.store.close() }
})

test('selection persists on restart, is per-Room, rejects stale send and exact idempotency prevents replay', () => {
    const dir = mkdtempSync(join(tmpdir(), 'room-recipients-')), path = join(dir, 'private.db'), f = fixture(path)
    let reopened: Store | undefined
    try {
        const cmd = id(), selected = f.choose([f.worker], 0, cmd)
        expect(f.choose([f.worker], 0, cmd).inserted).toBe(false)
        expect(() => f.choose([f.manager], 0, cmd)).toThrow('different request')
        expect(() => f.choose([f.manager], 0)).toThrow('changed')
        expect(() => f.send('Stale screen', 0)).toThrow('recipients changed')
        const sentCmd = id(), sent = f.send('Once', selected.recipients.revision, sentCmd)
        f.choose([f.manager])
        expect(f.send('Once', selected.recipients.revision, sentCmd).event.id).toBe(sent.event.id)
        expect(f.store.rooms.listDeliveriesForEvent(sent.event.id)).toHaveLength(1)
        expect(() => f.send('Once', 0, sentCmd)).toThrow('different message')
        const other = f.store.rooms.createRoom('default', 1, { commandId: id(), name: 'Other', directory: '', arrangement: '' }).snapshot.room
        expect(f.store.rooms.messageRecipients('default', other.id, 1).memberIds).toEqual([other.managerMemberId!])
        const current = f.store.rooms.messageRecipients('default', f.room.id, 1)
        f.store.close(); reopened = new Store(path)
        expect(reopened.rooms.messageRecipients('default', f.room.id, 1)).toEqual(current)
    } finally { if (reopened) reopened.close(); else f.store.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('archived/removed selections never receive input; empty eligible set does not silently fall back', () => {
    const f = fixture()
    try {
        f.choose([f.worker])
        f.db.prepare('UPDATE room_native_agent_profiles SET archived_at=1 WHERE member_id=?').run(f.worker)
        expect(f.store.rooms.messageRecipients('default', f.room.id, 1).memberIds).toEqual([])
        expect(() => f.send('No hidden Manager')).toThrow('Choose an Agent')
        expect(() => f.choose([f.worker])).toThrow('active Agents')
        f.db.prepare('UPDATE room_native_agent_profiles SET archived_at=NULL WHERE member_id=?').run(f.worker)
        f.db.prepare("UPDATE room_members SET state='removed' WHERE id=?").run(f.worker)
        expect(() => f.send('No removed recipient')).toThrow('Choose an Agent')
        expect(() => f.choose([id()])).toThrow('active Agents')
    } finally { f.store.close() }
})

test('HTTP recipient settings: owner/namespace and Room bounds; no Agent wake on settings or worker-only delivery', async () => {
    const f = fixture(), secret = new TextEncoder().encode('private-recipient-test'), wakes: string[] = []
    const headers = async (uid = 1, ns = 'default') => ({ 'content-type': 'application/json', authorization: 'Bearer ' +
        await new SignJWT({ uid, ns }).setProtectedHeader({ alg: 'HS256' }).setExpirationTime('1h').sign(secret) })
    try {
        const app = new Hono<WebAppEnv>(); app.use('/api/*', createAuthMiddleware(secret))
        app.route('/api', createRoomsRoutes(f.store, () => null, (_ns, roomId) => { wakes.push(roomId) }))
        const path = `/api/rooms/${f.room.id}/message-recipients`
        expect((await app.request(path, { headers: await headers() })).status).toBe(200)
        expect((await app.request(path, { headers: await headers(2) })).status).toBe(403)
        expect((await app.request(path, { headers: await headers(1, 'other') })).status).toBe(404)
        const put = async (memberIds: string[]) => app.request(path, { method: 'PUT', headers: await headers(), body: JSON.stringify({ commandId: id(), expectedRevision: 0, memberIds }) })
        expect((await put([])).status).toBe(400)
        expect((await put([f.worker, f.worker])).status).toBe(400)
        expect((await put(Array.from({ length: 33 }, id))).status).toBe(400)
        expect((await put([id()])).status).toBe(422)
        expect((await put([f.worker])).status).toBe(200)
        expect(wakes).toEqual([])
        expect((await app.request(`/api/rooms/${f.room.id}/messages`, { method: 'POST', headers: await headers(),
            body: JSON.stringify({ commandId: id(), text: 'Worker only' }) })).status).toBe(201)
        expect(wakes).toEqual([])
    } finally { f.store.close() }
})

test('changing recipients affects only future messages, preserving sending/unknown/accepted without replay', () => {
    const f = fixture()
    try {
        const original = f.send('Original')
        f.db.prepare("UPDATE room_deliveries SET state='unknown' WHERE event_id=?").run(original.event.id)
        for (const [epoch, state] of ['sending', 'accepted'].entries()) f.db.prepare(`INSERT INTO room_deliveries
            (id,room_id,event_id,member_id,session_id,control_epoch,state,created_at,updated_at) VALUES(?,?,?,?,?,?,?,1,1)`)
            .run(id(), f.room.id, original.event.id, f.manager, 'private-' + state, epoch + 1, state)
        const before = f.store.rooms.listDeliveriesForEvent(original.event.id)
        f.choose([f.worker])
        expect(f.store.rooms.listDeliveriesForEvent(original.event.id)).toEqual(before)
        expect(f.send('Future').event.recipientIds).toEqual([f.worker])
        const other = f.store.rooms.createRoom('default', 1, { commandId: id(), name: 'Other', directory: '', arrangement: '' }).snapshot.room
        expect(() => f.choose([other.managerMemberId!])).toThrow('active Agents')
    } finally { f.store.close() }
})

test('reply dismissals survive restart without altering reads/deliveries; owner and cross-Room boundaries', async () => {
    const dir=mkdtempSync(join(tmpdir(),'room-replies-')),f=fixture(join(dir,'private.db'))
    let reopened:Store|undefined
    try {
        const request=id(),other=id(),now=Date.now()
        const insert=(eventId:string,roomId:string,text:string)=>f.db.prepare(`INSERT INTO room_events
            (id,room_id,seq,kind,actor_id,actor_kind,actor_display_name,payload_json,recipient_ids_json,schema_version,created_at)
            VALUES(?,?,100,'message',?,'manager','Manager',?,'[]',1,?)`).run(eventId,roomId,f.manager,JSON.stringify({text}),now)
        insert(request,f.room.id,'@owner Please decide [需处理]')
        const otherRoom=f.store.rooms.createRoom('default',1,{commandId:id(),name:'Other',directory:'',arrangement:''}).snapshot.room
        insert(other,otherRoom.id,'@owner Foreign [需处理]')
        const sent=f.send('Unchanged');f.db.prepare("UPDATE room_deliveries SET state='unknown' WHERE event_id=?").run(sent.event.id)
        const secret=new TextEncoder().encode('private-dismissals-test')
        const headers=async(uid=1,ns='default')=>({'content-type':'application/json',authorization:'Bearer '+await new SignJWT({uid,ns}).setProtectedHeader({alg:'HS256'}).setExpirationTime('1h').sign(secret)})
        const app=new Hono<WebAppEnv>();app.use('/api/*',createAuthMiddleware(secret));app.route('/api',createRoomsRoutes(f.store,()=>null))
        const path=`/api/rooms/${f.room.id}/reply-dismissals`
        const post=async(eventIds:string[],commandId=id(),uid=1)=>app.request(path,{method:'POST',headers:await headers(uid),body:JSON.stringify({commandId,eventIds})})
        expect((await app.request(path,{headers:await headers(2)})).status).toBe(403)
        expect((await app.request(path,{headers:await headers(1,'other')})).status).toBe(404)
        expect((await post([request],id(),2)).status).toBe(403)
        expect((await post([other])).status).toBe(422)
        expect((await post([])).status).toBe(400)
        expect((await post([request,request])).status).toBe(400)
        expect((await post(Array.from({length:201},id))).status).toBe(400)
        const cmd=id();expect((await post([request],cmd)).status).toBe(200)
        expect((await post([request],cmd)).status).toBe(200)
        expect((await post([other],cmd)).status).toBe(409)
        expect(f.store.rooms.ownerMentionReads('default',f.room.id,1)).toEqual([])
        expect(f.store.rooms.listDeliveriesForEvent(sent.event.id).map(d=>d.state)).toEqual(['unknown'])
        expect(f.db.prepare("SELECT count(*) AS n FROM room_events WHERE kind='owner_reply_dismissed'").get()).toEqual({n:1})
        expect(f.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
        f.store.close();reopened=new Store(join(dir,'private.db'))
        expect(reopened.rooms.ownerReplyDismissals('default',f.room.id,1)).toEqual([request])
    } finally {if(reopened)reopened.close();else f.store.close();rmSync(dir,{recursive:true,force:true})}
})
