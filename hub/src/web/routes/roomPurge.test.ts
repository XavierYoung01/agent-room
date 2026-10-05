import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import { SignJWT } from 'jose'
import { Store } from '../../store'
import { Database } from 'bun:sqlite'
import { RoomStore } from '../../rooms/store'
import type { WebAppEnv } from '../middleware/auth'
import { createAuthMiddleware } from '../middleware/auth'
import { createRoomsRoutes } from './rooms'
import type { SyncEngine } from '../../sync/syncEngine'
import { MACHINE_CAPABILITIES } from '@hapi/protocol/runnerCapabilities'

const secret = new TextEncoder().encode('room-purge-test-secret')
async function auth(userId: number, namespace = 'test') {
    const token = await new SignJWT({ uid: userId, ns: namespace }).setProtectedHeader({ alg: 'HS256' })
        .setIssuedAt().setExpirationTime('1h').sign(secret)
    return { authorization: `Bearer ${token}`, 'content-type': 'application/json' }
}

describe('Room deletion route', () => {
    let root: string
    let saved: Record<string, string | undefined>
    beforeEach(() => {
        root = mkdtempSync(join(tmpdir(), 'room-purge-route-'))
        mkdirSync(join(root, 'state'))
        const isolated = { HAPI_HOME: join(root, 'state'), ROOM_BACKUP_DIR: join(root, 'backups'),
            AGENT_ROOM_MONITOR_URL: 'http://127.0.0.1:1',
            AGENT_ROOM_MONITOR_TOKEN_FILE: join(root, 'missing-private-token') }
        saved = Object.fromEntries(Object.keys(isolated).map(key => [key, process.env[key]]))
        Object.assign(process.env, isolated)
    })
    afterEach(() => {
        for (const [key, value] of Object.entries(saved)) {
            if (value === undefined) delete process.env[key]
            else process.env[key] = value
        }
        rmSync(root, { recursive: true, force: true })
    })
    it('refuses to fence a Room before its target Runner advertises ledger cleanup', async () => {
        const db = new Database(':memory:')
        const rooms = new RoomStore(db)
        try {
            const room = rooms.createRoom('test', 1, { commandId: crypto.randomUUID(),
                name: 'Runner target', directory: '/tmp', arrangement: '' }).snapshot.room
            db.prepare("UPDATE room_members SET execution_backend='native-hapi',machine_id='runner-1' WHERE room_id=? AND origin='owned'")
                .run(room.id)
            const advertised: string[] = []
            const engine = { getOnlineMachinesByNamespace: () => [{ id: 'runner-1', active: true,
                metadata: { capabilities: advertised } }] } as unknown as SyncEngine
            const app = new Hono<WebAppEnv>()
            app.use('/api/*', createAuthMiddleware(secret))
            app.route('/api', createRoomsRoutes({ rooms } as Store, () => null, undefined,
                undefined, () => engine))
            const body = JSON.stringify({ commandId: crypto.randomUUID(), confirmation: room.name,
                deleteConfirmation: 'DELETE ROOM' })
            const path = `/api/rooms/${room.id}/purge`
            expect((await app.request(path, { method: 'POST', headers: await auth(1), body })).status).toBe(409)
            expect(rooms.getSnapshot('test', room.id).room.lifecycleState).toBe('active')
            advertised.push(MACHINE_CAPABILITIES.NativeRoomLedgerPurge)
            // The independent stop-identity check still blocks this unbound test Agent.
            expect((await app.request(path, { method: 'POST', headers: await auth(1), body })).status).toBe(409)
            expect(rooms.getSnapshot('test', room.id).room.lifecycleState).toBe('active')
        } finally { db.close() }
    })

    it('requires same-origin owner confirmation and exposes a durable incomplete state', async () => {
        const db = new Database(':memory:')
        const rooms = new RoomStore(db)
        try {
            const room = rooms.createRoom('test', 1, { commandId: crypto.randomUUID(),
                name: 'Delete target', directory: '/tmp', arrangement: '' }).snapshot.room
            const neighbor = rooms.createRoom('test', 1, { commandId: crypto.randomUUID(),
                name: 'Neighbor', directory: '/tmp', arrangement: '' }).snapshot.room
            const app = new Hono<WebAppEnv>()
            app.use('/api/*', createAuthMiddleware(secret))
            app.route('/api', createRoomsRoutes({ rooms } as Store, () => null))
            const path = `/api/rooms/${room.id}/purge`
            const body = JSON.stringify({ commandId: crypto.randomUUID(), confirmation: room.name,
                deleteConfirmation: 'DELETE ROOM' })
            expect((await app.request(path, { method: 'POST', headers: { ...await auth(1), origin: 'https://elsewhere.test' }, body })).status).toBe(403)
            expect((await app.request(path, { method: 'POST', headers: await auth(2), body })).status).toBe(403)
            expect((await app.request(path, { method: 'POST', headers: await auth(1, 'other'), body })).status).toBe(404)
            expect((await app.request(path, { method: 'POST', headers: await auth(1), body: '{}'})).status).toBe(422)
            // A Room without an attested running Agent cannot be silently declared stopped.
            expect((await app.request(path, { method: 'POST', headers: await auth(1), body })).status).toBe(409)
            expect(rooms.getSnapshot('test', room.id).room.lifecycleState).toBe('active')
            db.prepare("UPDATE room_members SET state='removed' WHERE room_id=?").run(room.id)
            expect((await app.request(path, { method: 'POST', headers: await auth(1), body })).status).toBe(202)
            const status = await app.request(path, { headers: await auth(1) })
            expect(status.status).toBe(200)
            expect((await status.json() as { job: { state: string } }).job.state).toBe('monitor_pending')
            expect((await app.request(path, { headers: await auth(2) })).status).toBe(403)
            expect(rooms.getSnapshot('test', neighbor.id).room.name).toBe('Neighbor')
        } finally { db.close() }
    })
})
