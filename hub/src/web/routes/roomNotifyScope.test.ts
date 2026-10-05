import { describe, expect, it } from 'bun:test'
import { Database } from 'bun:sqlite'
import { Hono } from 'hono'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../../store'
import { RoomStore } from '../../rooms/store'
import type { WebAppEnv } from '../middleware/auth'
import { createRoomReminderBridgeRoutes } from './roomReminderBridge'

describe('Room reminder owner boundary', () => {
    it('queues one exact native delivery and fences an archived Room after retry', async () => {
        const db = new Database(':memory:')
        db.exec('PRAGMA foreign_keys=ON')
        db.exec('CREATE TABLE sessions(id TEXT PRIMARY KEY,namespace TEXT NOT NULL,machine_id TEXT,metadata TEXT)')
        db.exec("CREATE TABLE machines(id TEXT PRIMARY KEY,namespace TEXT NOT NULL,active INTEGER NOT NULL); INSERT INTO machines VALUES ('machine-1','default',1)")
        const rooms = new RoomStore(db)
        const room = rooms.createRoom('default', 1, { commandId: crypto.randomUUID(), name: 'Native Room', directory: '/tmp', arrangement: '' }).snapshot.room
        const reservation = rooms.native.reservePermanentAgent('default', room.id, 1, {
            commandId: crypto.randomUUID(), role: 'worker', displayName: 'Native Worker', provider: 'codex',
            workspace: '/tmp', machineId: 'machine-1', contextPolicy: { mode: 'off' }
        }).reservation
        rooms.native.markLaunchStarted(room.id, reservation.commandId)
        const nativeSessionKey = crypto.randomUUID(), fingerprint = 'a'.repeat(64)
        const receipt = { roomId: room.id, commandId: reservation.commandId, memberId: reservation.memberId,
            launchNonce: reservation.launchNonce, provider: 'codex' as const, nativeSessionKey,
            providerStoreFingerprint: fingerprint, hapiSessionId: 'native-reminder-session',
            machineId: 'machine-1', runnerGeneration: 'runner-1' }
        db.prepare('INSERT INTO sessions(id,namespace,machine_id,metadata) VALUES (?,?,?,?)').run(
            receipt.hapiSessionId, 'default', receipt.machineId,
            JSON.stringify({ startedBy: 'runner', machineId: receipt.machineId, codexSessionId: nativeSessionKey,
                codexStoreFingerprint: fingerprint, capabilities: { concurrentClients: true } }))
        rooms.native.bindTaskSession('default', receipt)
        const issued = rooms.prepareNativeTaskEnrollment('default', room.id, reservation.commandId)
        const member = rooms.activateNativeTaskEnrollment('default', room.id, reservation.commandId,
            issued.credentialId, issued.token, issued.hapiSessionId, 'runner-1')
        const dir = mkdtempSync(join(tmpdir(), 'room-native-notify-'))
        const tokenFile = join(dir, 'token')
        writeFileSync(tokenFile, 'monitor-secret\n', { mode: 0o600 })
        let wakes = 0
        const app = new Hono<WebAppEnv>()
        app.route('/api/internal/agent-room', createRoomReminderBridgeRoutes({ rooms } as Store,
            () => null, tokenFile, undefined, () => { wakes++ }).internal)
        const payload = { roomId: room.id, memberId: member.id, commandId: crypto.randomUUID(),
            provider: 'monitor-reminders', reminderId: 'native-reminder', cycleId: 'first', text: 'Check the Room.' }
        const fire = () => app.request('/api/internal/agent-room/reminders', { method: 'POST',
            headers: { 'x-agent-room-monitor-token': 'monitor-secret', 'content-type': 'application/json' },
            body: JSON.stringify(payload) })
        try {
            expect((await fire()).status).toBe(201)
            const event = rooms.listEvents('default', room.id, 0, 100).events.find(row => row.kind === 'reminder_received')!
            expect(event.recipientIds).toEqual([member.id])
            expect(rooms.listDeliveriesForEvent(event.id)).toMatchObject([{
                memberId: member.id, sessionId: receipt.hapiSessionId, controlEpoch: member.controlEpoch, state: 'pending'
            }])
            expect((await fire()).status).toBe(200)
            expect(rooms.listDeliveriesForEvent(event.id)).toHaveLength(1)
            expect(wakes).toBe(1)
            rooms.deleteRoom('default', room.id, 1, { commandId: crypto.randomUUID(), confirmation: room.name })
            expect((await fire()).status).toBe(409)
            expect(rooms.listEvents('default', room.id, 0, 100).events.filter(row => row.kind === 'reminder_received')).toHaveLength(1)
        } finally {
            db.close()
            rmSync(dir, { recursive: true, force: true })
        }
    })

    it('scopes list, detail, and cancel to the room and owner', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'room-notify-scope-'))
        const tokenFile = join(dir, 'token')
        writeFileSync(tokenFile, 'monitor-secret\n', { mode: 0o600 })
        const store = new Store(':memory:')
        const roomA = store.rooms.createRoom('default', 1, { commandId: crypto.randomUUID(), name: 'A', directory: '', arrangement: '' }).snapshot.room
        const roomB = store.rooms.createRoom('default', 1, { commandId: crypto.randomUUID(), name: 'B', directory: '', arrangement: '' }).snapshot.room
        const reminderA = { id: 'a'.repeat(32), room_id: roomA.id, member_id: roomA.managerMemberId, state: 'armed' }
        const reminderB = { id: 'b'.repeat(32), room_id: roomB.id, member_id: roomB.managerMemberId, state: 'armed' }
        const unbound = { id: 'c'.repeat(32), room_id: null, state: 'armed' }
        const realFetch = globalThis.fetch
        let cancelCount = 0
        globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
            const path = new URL(String(input)).pathname
            if (path === '/api/reminders') return Response.json({ reminders: [reminderA, reminderB, unbound] })
            if (path.endsWith('/cancel')) {
                cancelCount++
                return Response.json({ reminder: reminderA })
            }
            if (path.endsWith(reminderA.id)) return Response.json({ reminder: reminderA })
            if (path.endsWith(reminderB.id)) return Response.json({ reminder: reminderB })
            return Response.json({}, { status: 404 })
        }) as typeof fetch
        try {
            const app = new Hono<WebAppEnv>()
            app.use('*', async (c, next) => {
                c.set('namespace', 'default')
                c.set('userId', Number(c.req.header('x-test-user') ?? 1))
                await next()
            })
            app.route('/api', createRoomReminderBridgeRoutes(store, () => null, tokenFile).owner)
            const listA = await app.request(`/api/rooms/${roomA.id}/reminders`)
            expect(listA.status).toBe(200)
            expect((await listA.json() as { reminders: Array<{ id: string }> }).reminders.map(row => row.id)).toEqual([reminderA.id])
            const listB = await app.request(`/api/rooms/${roomB.id}/reminders`)
            expect((await listB.json() as { reminders: Array<{ id: string }> }).reminders.map(row => row.id)).toEqual([reminderB.id])
            expect((await app.request(`/api/rooms/${roomA.id}/reminders`, { headers: { 'x-test-user': '2' } })).status).toBe(403)
            expect((await app.request(`/api/rooms/${roomA.id}/reminders/${reminderB.id}`)).status).toBe(404)
            expect((await app.request(`/api/rooms/${roomA.id}/reminders/${unbound.id}`)).status).toBe(404)
            expect((await app.request(`/api/rooms/${roomA.id}/reminders/${reminderB.id}/cancel`, { method: 'POST' })).status).toBe(404)
            expect(cancelCount).toBe(0)
            expect((await app.request(`/api/rooms/${roomA.id}/reminders/${reminderA.id}/cancel`, { method: 'POST' })).status).toBe(200)
            expect(cancelCount).toBe(1)
            store.rooms.deleteRoom('default', roomA.id, 1, { commandId: crypto.randomUUID(), confirmation: 'A' })
            expect((await app.request(`/api/rooms/${roomA.id}/reminders`)).status).toBe(409)
        } finally {
            globalThis.fetch = realFetch
            store.close()
            rmSync(dir, { recursive: true, force: true })
        }
    })
})
