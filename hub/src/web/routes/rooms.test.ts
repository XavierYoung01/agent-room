import { describe, expect, it } from 'bun:test'
import { Hono } from 'hono'
import { Database } from 'bun:sqlite'
import { SignJWT } from 'jose'
import { Store } from '../../store'
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { WebAppEnv } from '../middleware/auth'
import { createAuthMiddleware } from '../middleware/auth'
import { createRoomsRoutes } from './rooms'
import type { SyncEngine } from '../../sync/syncEngine'
import { TerminalControlLease } from '../../rooms/terminalControlLease'
import '../../rooms/testImageNormalizer'
import type { AccountCenterAuth } from '../../auth/accountCenterAuth'
import type { CodexNativeRoomChannel } from '../../rooms/codexNative'

const secret = new TextEncoder().encode('rooms-test-secret')
const commandId = () => crypto.randomUUID()

async function headers(namespace: string, userId = 1) {
    const token = await new SignJWT({ uid: userId, ns: namespace }).setProtectedHeader({ alg: 'HS256' }).setIssuedAt().setExpirationTime('1h').sign(secret)
    return { authorization: `Bearer ${token}`, 'content-type': 'application/json' }
}

function appFor(store: Store, wakeManager?: (namespace: string, roomId: string) => void, startManager?: (namespace: string, roomId: string, userId: number, commandId: string, action: 'start' | 'restart') => Promise<{ launched: boolean; tabId: string }>, control?: TerminalControlLease, attachment?: (tabId: string) => Promise<{ attached: boolean; occupied: boolean } | null>, watchTargetRoomId?: string) {
    const app = new Hono<WebAppEnv>()
    app.use('/api/*', createAuthMiddleware(secret))
    app.route('/api', createRoomsRoutes(store, () => null, wakeManager, undefined, undefined, undefined, undefined, startManager, control, attachment, watchTargetRoomId))
    return app
}

describe('room routes', () => {
    it('accepts an owner-only Room rename and rejects cross-room or malformed requests', async () => {
        const store = new Store(':memory:')
        try {
            const app = appFor(store)
            const first = store.rooms.createRoom('default', 1, { commandId: commandId(), name: 'First', directory: '', arrangement: '' }).snapshot.room
            const second = store.rooms.createRoom('default', 1, { commandId: commandId(), name: 'Second', directory: '', arrangement: '' }).snapshot.room
            const path = `/api/rooms/${first.id}/rename`
            const body = JSON.stringify({ commandId: commandId(), name: 'Updated' })
            expect((await app.request(path, { method: 'POST', headers: await headers('default', 2), body })).status).toBe(403)
            expect((await app.request(path, { method: 'POST', headers: await headers('other', 1), body })).status).toBe(404)
            expect((await app.request(path, { method: 'POST', headers: await headers('default'), body: '{}' })).status).toBe(422)
            const renamed = await app.request(path, { method: 'POST', headers: await headers('default'), body })
            expect(renamed.status).toBe(201)
            expect((await renamed.json() as { snapshot: { room: { name: string } } }).snapshot.room.name).toBe('Updated')
            expect((await app.request(path, { method: 'POST', headers: await headers('default'), body })).status).toBe(200)
            expect(store.rooms.getSnapshot('default', second.id).room.name).toBe('Second')
        } finally { store.close() }
    })
    it('keeps delivery attention owner-only and scoped to one Room', async () => {
        const store = new Store(':memory:')
        try {
            const app = appFor(store)
            const first = store.rooms.createRoom('default', 1, { commandId: commandId(), name: 'First', directory: '', arrangement: '' }).snapshot.room
            const second = store.rooms.createRoom('default', 1, { commandId: commandId(), name: 'Second', directory: '', arrangement: '' }).snapshot.room
            const deliveryId = commandId()
            const request = async (roomId: string, userId: number) => app.request(`/api/rooms/${roomId}/delivery-attention`, {
                method: 'POST', headers: await headers('default', userId), body: JSON.stringify({ deliveryIds: [deliveryId] })
            })
            expect((await request(first.id, 2)).status).toBe(403)
            expect((await (await request(first.id, 1)).json())).toEqual({ attention: {} })
            expect((await (await request(second.id, 1)).json())).toEqual({ attention: {} })
        } finally { store.close() }
    })
    it('shows one owner-only supervision task with its latest round and cancellation', async () => {
        const store = new Store(':memory:')
        const app = appFor(store)
        const room = store.rooms.createRoom('default', 1, { commandId: commandId(), name: 'Supervised', directory: '', arrangement: '' }).snapshot.room
        const otherRoom = store.rooms.createRoom('default', 1, { commandId: commandId(), name: 'Other', directory: '', arrangement: '' }).snapshot.room
        const path = `/api/rooms/${room.id}/manager-supervision-summary`
        expect((await app.request(path)).status).toBe(401)
        expect((await app.request(path, { headers: await headers('default', 2) })).status).toBe(403)
        expect((await app.request(path, { headers: await headers('beta') })).status).toBe(404)
        expect(await (await app.request(path, { headers: await headers('default') })).json()).toEqual({ supervision: null })
        store.rooms.postHumanMessage('default', room.id, 1, { commandId: commandId(), text: 'Please review', recipientIds: [] })
        expect(await (await app.request(`/api/rooms/${otherRoom.id}/manager-supervision-summary`, { headers: await headers('default') })).json()).toEqual({ supervision: null })
        const before = await app.request(path, { headers: await headers('default') })
        expect(before.headers.get('cache-control')).toBe('no-store')
        const first = (await before.json() as { supervision: { id: string; state: string; cycle: number; lastRoundAt: number | null; nextWakeAt: number | null } }).supervision
        expect(first).toMatchObject({ state: 'active', cycle: 0, lastRoundAt: null })
        expect(first.nextWakeAt).toBeNumber()
        store.rooms.claimDueSupervisionWakes(first.nextWakeAt! + 1)
        const round = (await (await app.request(path, { headers: await headers('default') })).json() as { supervision: { id: string; cycle: number; lastRoundAt: number; lastWakeState: string } }).supervision
        expect(round).toMatchObject({ id: first.id, cycle: 1, lastWakeState: 'deferred' })
        expect(round.lastRoundAt).toBeNumber()
        const cancelled = await app.request(`/api/rooms/${room.id}/manager-supervision/${first.id}/cancel`, {
            method: 'POST', headers: await headers('default'), body: JSON.stringify({ commandId: commandId() }) })
        expect(cancelled.status).toBe(201)
        const after = (await (await app.request(path, { headers: await headers('default') })).json() as { supervision: { id: string; state: string; cycle: number; nextWakeAt: number | null; endedAt: number } }).supervision
        expect(after).toMatchObject({ id: first.id, state: 'cancelled', cycle: 1, nextWakeAt: null })
        expect(after.endedAt).toBeNumber()
        store.rooms.postHumanMessage('default', room.id, 1, { commandId: commandId(), text: 'Another task', recipientIds: [] })
        const restarted = (await (await app.request(path, { headers: await headers('default') })).json() as { supervision: { id: string; state: string; cycle: number } }).supervision
        expect(restarted).toMatchObject({ state: 'active', cycle: 0 })
        expect(restarted.id).not.toBe(first.id)
        store.close()
    })
    it('uses the newest control epoch for a supervision round delivery', async () => {
        const directory = mkdtempSync(join(tmpdir(), 'room-supervision-epoch-'))
        const store = new Store(join(directory, 'hapi.db'))
        try {
            const app = appFor(store)
            const room = store.rooms.createRoom('default', 1, { commandId: commandId(), name: 'Epochs', directory: '', arrangement: '' }).snapshot.room
            store.rooms.attachManagerTerminal('default', room.id, 'web-terminal:tab-manager')
            store.rooms.postHumanMessage('default', room.id, 1, { commandId: commandId(), text: 'Review', recipientIds: [] })
            const path = `/api/rooms/${room.id}/manager-supervision-summary`
            const initial = (await (await app.request(path, { headers: await headers('default') })).json() as { supervision: { nextWakeAt: number } }).supervision
            const posted = store.rooms.claimDueSupervisionWakes(initial.nextWakeAt + 1)
            expect(posted).toHaveLength(1)
            expect(posted[0]!.deliveries).toHaveLength(1)
            const db = new Database(store.dbPath)
            try {
                const original = posted[0]!.deliveries[0]!
                const insert = db.query(`INSERT INTO room_deliveries
                    (id,room_id,event_id,member_id,session_id,control_epoch,state,created_at,updated_at)
                    SELECT ?,room_id,event_id,member_id,session_id,? ,?,created_at-1,updated_at
                    FROM room_deliveries WHERE id=?`)
                insert.run(commandId(), 1, 'accepted', original.id)
                const newer = (await (await app.request(path, { headers: await headers('default') })).json() as { supervision: { lastDeliveryState: string } }).supervision
                expect(newer.lastDeliveryState).toBe('accepted')
                insert.run(commandId(), 2, 'unknown', original.id)
                const newest = (await (await app.request(path, { headers: await headers('default') })).json() as { supervision: { lastDeliveryState: string } }).supervision
                expect(newest.lastDeliveryState).toBe('unknown')
            } finally { db.close() }
        } finally { store.close(); rmSync(directory, { recursive: true, force: true }) }
    })
    it('loads a cited event by ID only from its room and protects archived history', async () => {
        const store = new Store(':memory:')
        const app = appFor(store)
        const first = store.rooms.createRoom('default', 1, { commandId: commandId(), name: 'First', directory: '', arrangement: '' })
        const second = store.rooms.createRoom('default', 1, { commandId: commandId(), name: 'Second', directory: '', arrangement: '' })
        const source = store.rooms.postHumanMessage('default', first.snapshot.room.id, 1, {
            commandId: commandId(), text: 'Source message', recipientIds: []
        }).event
        const path = `/api/rooms/${first.snapshot.room.id}/events/${source.id}`
        expect((await app.request(path)).status).toBe(401)
        const found = await app.request(path, { headers: await headers('default') })
        expect(found.status).toBe(200)
        expect(found.headers.get('cache-control')).toBe('no-store')
        expect((await found.json() as { event: { id: string } }).event.id).toBe(source.id)
        expect((await app.request(path.replace(first.snapshot.room.id, second.snapshot.room.id), { headers: await headers('default') })).status).toBe(404)
        store.rooms.deleteRoom('default', first.snapshot.room.id, 1, { commandId: commandId(), confirmation: 'First' })
        expect((await app.request(path, { headers: await headers('default', 2) })).status).toBe(404)
        expect((await app.request(path, { headers: await headers('default') })).status).toBe(200)
        store.close()
    })
    it('authenticates image upload/preview, sanitizes filenames and revokes media on archive', async () => {
        const root = mkdtempSync(join(tmpdir(), 'room-image-route-'))
        const prior = process.env.AGENT_ROOM_MEDIA_ROOT
        process.env.AGENT_ROOM_MEDIA_ROOT = root
        const store = new Store(':memory:')
        try {
            const app = appFor(store)
            const room = store.rooms.createRoom('default', 1, { commandId: commandId(), name: 'Images', directory: '', arrangement: '' }).snapshot.room
            const data = readFileSync(resolve(import.meta.dir, '../../../../web/public/pwa-192x192.png'))
            const path = `/api/rooms/${room.id}/images`
            const upload = async (mime: string, bytes: Uint8Array) => app.request(path, { method: 'POST',
                headers: { ...await headers('default'), 'content-type': mime, 'x-file-name': encodeURIComponent('../../evil<script>\u202e.png') },
                body: bytes })
            expect((await upload('image/jpeg', data)).status).toBe(422)
            const oversized = await upload('image/png', Buffer.alloc(10 * 1024 * 1024 + 1))
            expect(oversized.status).toBe(413)
            expect((await app.request(path, { method: 'POST', headers: { ...await headers('default', 2), 'content-type': 'image/png' }, body: data })).status).toBe(403)
            const accepted = await upload('image/png', data)
            expect(accepted.status).toBe(201)
            const image = (await accepted.json() as { image: { id: string; originalName: string; url: string; sha256: string } }).image
            expect(image.originalName).not.toContain('/')
            expect(image.originalName).not.toContain('\u202e')
            expect(readdirSync(join(root, room.id))).toEqual([`${image.id}.png`])
            expect(statSync(join(root, room.id)).mode & 0o777).toBe(0o700)
            expect(statSync(join(root, room.id, `${image.id}.png`)).mode & 0o777).toBe(0o600)
            expect((await app.request(image.url, { headers: await headers('default', 2) })).status).toBe(403)
            expect((await app.request(image.url.replace(room.id, crypto.randomUUID()), { headers: await headers('default') })).status).toBe(404)
            const preview = await app.request(image.url, { headers: await headers('default') })
            expect(preview.status).toBe(200)
            expect(preview.headers.get('cache-control')).toBe('private, no-store')
            expect(preview.headers.get('x-content-type-options')).toBe('nosniff')
            const sent = await app.request(`/api/rooms/${room.id}/messages`, { method: 'POST', headers: await headers('default'),
                body: JSON.stringify({ commandId: commandId(), text: '', imageIds: [image.id], recipientIds: [] }) })
            expect(sent.status).toBe(201)
            expect((await sent.json() as { event: { payload: { processingStatus: string; processingVersion: number } } }).event.payload)
                .toMatchObject({ processingStatus: 'received', processingVersion: 1 })
            store.rooms.deleteRoom('default', room.id, 1, { commandId: commandId(), confirmation: 'Images' })
            expect((await app.request(image.url, { headers: await headers('default') })).status).toBe(409)
            expect((await upload('image/png', data)).status).toBe(409)
            store.rooms.restoreRoom('default', room.id, 1, commandId())
            expect((await app.request(image.url, { headers: await headers('default') })).status).toBe(200)
        } finally {
            store.close()
            if (prior === undefined) delete process.env.AGENT_ROOM_MEDIA_ROOT
            else process.env.AGENT_ROOM_MEDIA_ROOT = prior
            rmSync(root, { recursive: true, force: true })
        }
    })
    it('reports a known socket-watch archive target only to the room owner', async () => {
        const store = new Store(':memory:')
        const room = store.rooms.createRoom('default', 1, { commandId: commandId(), name: 'Operations', directory: '', arrangement: '' }).snapshot.room
        const app = appFor(store, undefined, undefined, undefined, undefined, room.id)
        const path = `/api/rooms/${room.id}/archive-impact`
        expect((await app.request(path, { headers: await headers('default', 2) })).status).toBe(403)
        expect((await app.request(path, { headers: await headers('elsewhere') })).status).toBe(404)
        expect(await (await app.request(path, { headers: await headers('default') })).json()).toEqual({ socketWatchTarget: true })
        store.close()
    })
    it('shows only the owner the bounded terminal lease status', async () => {
        const store = new Store(':memory:')
        const control = new TerminalControlLease()
        const room = store.rooms.createRoom('default', 1, { commandId: commandId(), name: 'Status', directory: '', arrangement: '' }).snapshot.room
        const member = store.rooms.addMember('default', room.id, 1, { commandId: commandId(), kind: 'worker',
            displayName: 'Worker', role: 'Test', provider: 'codex', sessionId: null,
            machineId: 'web-terminal:tab-aaaaaaaaaaaa', state: 'ready',
            capabilities: { message: 'inferred', interrupt: 'unavailable', resume: 'exact', takeover: 'exact' } }).member
        const app = appFor(store, undefined, undefined, control)
        const path = `/api/rooms/${room.id}/terminals/${member.id}/control-status`
        expect((await app.request(path, { headers: await headers('default', 2) })).status).toBe(403)
        expect((await app.request(path, { headers: await headers('elsewhere') })).status).toBe(404)
        expect(await (await app.request(path, { headers: await headers('default') })).json()).toMatchObject({ held: false, holder: null })
        const lease = await control.take('tab-aaaaaaaaaaaa', undefined, { holder: 'You', ttlMs: 100 })
        expect(await (await app.request(path, { headers: await headers('default') })).json()).toMatchObject({ held: true, holder: 'You' })
        lease.release()
        store.close()
    })
    it('requires owner, cleared input, and detached Room PTY before recovering a control lease', async () => {
        const store = new Store(':memory:')
        const control = new TerminalControlLease(store.rooms)
        const room = store.rooms.createRoom('default', 1, { commandId: commandId(), name: 'Recovery', directory: '', arrangement: '' }).snapshot.room
        const member = store.rooms.addMember('default', room.id, 1, { commandId: commandId(), kind: 'worker',
            displayName: 'Worker', role: 'Test', provider: 'codex', sessionId: null,
            machineId: 'web-terminal:tab-aaaaaaaaaaaa', state: 'ready',
            capabilities: { message: 'inferred', interrupt: 'unavailable', resume: 'exact', takeover: 'exact' } }).member
        let attached = true, occupied = true, available = true
        const app = appFor(store, undefined, undefined, control, async () => available ? { attached, occupied } : null)
        const lease = await control.take('tab-aaaaaaaaaaaa', undefined, { binding: { roomId: room.id, memberId: member.id, epoch: member.controlEpoch } })
        lease.requireConfirmation()
        const path = `/api/rooms/${room.id}/terminal-controls/tab-aaaaaaaaaaaa/confirm-release`
        const request = async (userId: number, body: unknown) => app.request(path, { method: 'POST', headers: await headers('default', userId), body: JSON.stringify(body) })
        expect((await request(2, { confirmedInputClear: true })).status).toBe(403)
        expect((await request(1, { confirmedInputClear: false })).status).toBe(422)
        expect((await request(1, { confirmedInputClear: true })).status).toBe(409)
        available = false
        expect((await request(1, { confirmedInputClear: true })).status).toBe(409)
        available = true
        attached = false
        const released = await request(1, { confirmedInputClear: true })
        expect(released.status).toBe(200)
        expect(await released.json()).toEqual({ released: true, observerPresent: true })
        expect(control.status('tab-aaaaaaaaaaaa').held).toBe(false)
        expect((await request(1, { confirmedInputClear: true })).status).toBe(409)
        store.close()
    })
    it('attaches an existing native session by identity even when its cwd differs from the Room default', async () => {
        const store = new Store(':memory:')
        const created = store.rooms.createRoom('default', 1, {
            commandId: commandId(), name: 'Project default', directory: '/tmp/room-default', arrangement: ''
        })
        const app = new Hono<WebAppEnv>()
        app.use('/api/*', createAuthMiddleware(secret))
        const engine = { getSessionByNamespace: (id: string) => id === 'native-other-project'
            ? { id, active: true, metadata: { path: '/tmp/different-project', flavor: 'codex', machineId: null } }
            : null } as unknown as SyncEngine
        app.route('/api', createRoomsRoutes(store, () => null, undefined, undefined, () => engine))
        const response = await app.request(`/api/rooms/${created.snapshot.room.id}/members`, {
            method: 'POST', headers: await headers('default'), body: JSON.stringify({
                commandId: commandId(), kind: 'worker', displayName: 'Existing Codex', role: 'External', provider: 'codex',
                sessionId: 'native-other-project', machineId: null, state: 'ready',
                capabilities: { message: 'exact', interrupt: 'exact', resume: 'exact', takeover: 'exact' }
            })
        })
        expect(response.status).toBe(201)
        expect((await response.json() as { member: { origin: string; sessionId: string } }).member)
            .toMatchObject({ origin: 'attached', sessionId: 'native-other-project' })
        store.close()
    })
    it('limits terminal screen previews to the room owner and available tabs', async () => {
        const store = new Store(':memory:')
        const app = appFor(store)
        const auth = await headers('default', 1)
        const created = await app.request('/api/rooms', { method: 'POST', headers: auth, body: JSON.stringify({
            commandId: commandId(), name: 'Private preview', directory: '', arrangement: ''
        }) })
        const roomId = (await created.json() as { snapshot: { room: { id: string } } }).snapshot.room.id
        const path = `/api/rooms/${roomId}/terminals/nonexistent-tab/screen`
        expect((await app.request(path, { headers: await headers('default', 2) })).status).toBe(403)
        expect((await app.request(path, { headers: auth })).status).toBe(404)
        store.close()
    })

    it('creates, reads, paginates, and isolates a room by namespace', async () => {
        const store = new Store(':memory:')
        const app = appFor(store)
        const alpha = await headers('alpha')
        const created = await app.request('/api/rooms', { method: 'POST', headers: alpha, body: JSON.stringify({
            commandId: commandId(), name: 'Proposal', directory: '/tmp/proposal', arrangement: 'Draft then review.'
        }) })
        expect(created.status).toBe(201)
        const body = await created.json() as { snapshot: { room: { id: string } } }
        const roomId = body.snapshot.room.id

        const get = await app.request(`/api/rooms/${roomId}`, { headers: alpha })
        expect(get.status).toBe(200)
        const events = await app.request(`/api/rooms/${roomId}/events?afterSeq=0&limit=1`, { headers: alpha })
        expect(events.status).toBe(200)
        expect((await events.json() as { events: unknown[] }).events).toHaveLength(1)
        const hidden = await app.request(`/api/rooms/${roomId}`, { headers: await headers('beta') })
        expect(hidden.status).toBe(404)
        store.close()
    })

    it('requires owner and exact name for reversible deletion and keeps archived history owner-only', async () => {
        const store = new Store(':memory:')
        const wakes: string[] = []
        const app = appFor(store, (_namespace, roomId) => wakes.push(roomId))
        const owner = await headers('default', 1)
        const other = await headers('default', 2)
        const created = await app.request('/api/rooms', { method: 'POST', headers: owner,
            body: JSON.stringify({ commandId: commandId(), name: 'Archive test', directory: '', arrangement: '' }) })
        const roomId = (await created.json() as { snapshot: { room: { id: string } } }).snapshot.room.id
        const deleteId = commandId()
        const path = `/api/rooms/${roomId}/delete`
        const request = (headers: Record<string, string>, confirmation: string, id = deleteId) =>
            app.request(path, { method: 'POST', headers, body: JSON.stringify({ commandId: id, confirmation }) })
        expect((await request(other, 'Archive test')).status).toBe(403)
        expect((await request(owner, 'Wrong')).status).toBe(422)
        const deletionResponses = await Promise.all([request(owner, 'Archive test'), request(owner, 'Archive test')])
        expect(deletionResponses.map(response => response.status).sort()).toEqual([200, 201])
        const listResponse = await app.request('/api/rooms', { headers: owner })
        expect((await listResponse.json() as { rooms: unknown[]; deletedRooms: unknown[] }))
            .toMatchObject({ rooms: [], deletedRooms: [{ id: roomId }] })
        expect((await app.request(`/api/rooms/${roomId}`, { headers: owner })).status).toBe(200)
        expect((await app.request(`/api/rooms/${roomId}`, { headers: other })).status).toBe(404)
        expect((await app.request(`/api/rooms/${roomId}/events`, { headers: other })).status).toBe(404)
        expect((await app.request(`/api/rooms/${roomId}/messages`, { method: 'POST', headers: owner,
            body: JSON.stringify({ commandId: commandId(), text: 'No new message', recipientIds: [] }) })).status).toBe(409)
        expect(wakes).toEqual([])
        const restorePath = `/api/rooms/${roomId}/restore`
        expect((await app.request(restorePath, { method: 'POST', headers: other, body: JSON.stringify({ commandId: commandId() }) })).status).toBe(403)
        const restoreId = commandId()
        const restorations = await Promise.all([0, 1].map(() => app.request(restorePath, {
            method: 'POST', headers: owner, body: JSON.stringify({ commandId: restoreId })
        })))
        expect(restorations.map(response => response.status).sort()).toEqual([200, 201])
        expect(store.rooms.listEvents('default', roomId, 0, 20).events.map(event => event.kind)).toContain('room_restored')
        store.close()
    })

    it('returns the current room on an arrangement revision conflict', async () => {
        const store = new Store(':memory:')
        const app = appFor(store)
        const auth = await headers('default')
        const create = await app.request('/api/rooms', { method: 'POST', headers: auth, body: JSON.stringify({
            commandId: commandId(), name: 'Room', directory: '/tmp/room', arrangement: 'Original.'
        }) })
        const roomId = (await create.json() as { snapshot: { room: { id: string } } }).snapshot.room.id
        const patch = (expectedRevision: number, arrangement: string) => app.request(`/api/rooms/${roomId}/arrangement`, {
            method: 'PATCH', headers: auth, body: JSON.stringify({ commandId: commandId(), expectedRevision, arrangement })
        })
        expect((await patch(1, 'Current.')).status).toBe(200)
        const conflict = await patch(1, 'Stale.')
        expect(conflict.status).toBe(409)
        expect((await conflict.json() as { current: { arrangement: string } }).current.arrangement).toBe('Current.')
        store.close()
    })

    it('starts Manager only after owner confirmation and still wakes it for room-only messages', async () => {
        const store = new Store(':memory:')
        const started: string[] = [], wakes: string[] = []
        const app = appFor(store, (_namespace, roomId) => wakes.push(roomId), async (_namespace, roomId) => { started.push(roomId); return { launched: true, tabId: 'manual-tab' } })
        const auth = await headers('default')
        const create = await app.request('/api/rooms', { method: 'POST', headers: auth, body: JSON.stringify({
            commandId: commandId(), name: 'Managed', directory: '', arrangement: ''
        }) })
        const roomId = (await create.json() as { snapshot: { room: { id: string } } }).snapshot.room.id
        expect(started).toEqual([])
        const path = `/api/rooms/${roomId}/manager/start`
        const invalid = await app.request(path, { method: 'POST', headers: auth, body: JSON.stringify({ commandId: commandId(), confirmation: 'yes' }) })
        expect(invalid.status).toBe(422)
        const otherUser = await app.request(path, { method: 'POST', headers: await headers('default', 2), body: JSON.stringify({ commandId: commandId(), action: 'start', confirmation: 'START MANAGER' }) })
        expect(otherUser.status).toBe(403)
        expect(started).toEqual([])
        const manual = await app.request(path, { method: 'POST', headers: auth, body: JSON.stringify({ commandId: commandId(), action: 'start', confirmation: 'START MANAGER' }) })
        expect(manual.status).toBe(201)
        expect(started).toEqual([roomId])
        const message = await app.request(`/api/rooms/${roomId}/messages`, { method: 'POST', headers: auth, body: JSON.stringify({
            commandId: commandId(), text: 'Please coordinate this room.', recipientIds: []
        }) })
        expect(message.status).toBe(201)
        expect(wakes).toEqual([roomId])
        store.close()
    })

    it('rejects terminal recipients that are not visibly mentioned in the chat message', async () => {
        const store = new Store(':memory:')
        const created = store.rooms.createRoom('default', 1, { commandId: commandId(), name: 'Visible', directory: '', arrangement: '' })
        const worker = store.rooms.addMember('default', created.snapshot.room.id, 1, {
            commandId: commandId(), kind: 'worker', displayName: 'Research Agent', role: 'Research', provider: 'codex',
            sessionId: null, machineId: 'web-terminal:test', state: 'ready',
            capabilities: { message: 'exact', interrupt: 'unavailable', resume: 'exact', takeover: 'unavailable' }
        }).member
        const app = appFor(store)
        const auth = await headers('default')
        const hidden = await app.request(`/api/rooms/${created.snapshot.room.id}/messages`, { method: 'POST', headers: auth, body: JSON.stringify({
            commandId: commandId(), text: 'Please start.', recipientIds: [worker.id]
        }) })
        expect(hidden.status).toBe(422)
        const visible = await app.request(`/api/rooms/${created.snapshot.room.id}/messages`, { method: 'POST', headers: auth, body: JSON.stringify({
            commandId: commandId(), text: '@research-agent please start.', recipientIds: [worker.id]
        }) })
        expect(visible.status).toBe(201)
        expect(store.rooms.listEvents('default', created.snapshot.room.id, 0, 20).events.filter(event => event.kind === 'message')).toHaveLength(1)
        store.close()
    })
})
