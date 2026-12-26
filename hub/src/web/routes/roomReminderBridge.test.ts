import { afterEach, describe, expect, it } from 'bun:test'
import { Hono } from 'hono'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../../store'
import { HapiRoomDeliveryAdapter } from '../../rooms/hapiDeliveryAdapter'
import { RoomDeliveryDispatcher } from '../../rooms/dispatcher'
import type { WebAppEnv } from '../middleware/auth'
import { createRoomReminderBridgeRoutes } from './roomReminderBridge'

const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

describe('Monitor room bridge', () => {
    it('rejects a late Monitor callback for an archived room before creating a room event', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'room-archived-reminder-'))
        dirs.push(dir)
        const tokenFile = join(dir, 'token')
        writeFileSync(tokenFile, 'monitor-secret\n', { mode: 0o600 })
        const store = new Store(':memory:')
        const room = store.rooms.createRoom('default', 1, { commandId: crypto.randomUUID(), name: 'Archived', directory: '', arrangement: '' }).snapshot.room
        store.rooms.deleteRoom('default', room.id, 1, { commandId: crypto.randomUUID(), confirmation: room.name })
        const before = store.rooms.listEvents('default', room.id, 0, 100).events.length
        const routes = createRoomReminderBridgeRoutes(store, () => null, tokenFile)
        const app = new Hono<WebAppEnv>()
        app.route('/api/internal/agent-room', routes.internal)
        const payload = { roomId: room.id, memberId: room.managerMemberId, commandId: crypto.randomUUID(),
            provider: 'monitor-reminders', reminderId: 'late-reminder', cycleId: 'first', text: 'Do not wake an archived room.' }
        const response = await app.request('/api/internal/agent-room/reminders', { method: 'POST',
            headers: { 'x-agent-room-monitor-token': 'monitor-secret', 'content-type': 'application/json' }, body: JSON.stringify(payload) })
        expect(response.status).toBe(409)
        const absentMember = await app.request('/api/internal/agent-room/reminders', { method: 'POST',
            headers: { 'x-agent-room-monitor-token': 'monitor-secret', 'content-type': 'application/json' },
            body: JSON.stringify({ ...payload, memberId: crypto.randomUUID(), commandId: crypto.randomUUID() }) })
        expect(absentMember.status).toBe(409)
        expect(store.rooms.listEvents('default', room.id, 0, 100).events.length).toBe(before)
        store.close()
    })

    it('records one socket anomaly and one recovery without duplicate room noise', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'room-socket-watch-'))
        dirs.push(dir)
        const tokenFile = join(dir, 'token')
        writeFileSync(tokenFile, 'monitor-secret\n', { mode: 0o600 })
        const store = new Store(':memory:')
        const room = store.rooms.createRoom('default', 1, { commandId: crypto.randomUUID(), name: 'Watch', directory: '', arrangement: '' })
        let wakes = 0
        const routes = createRoomReminderBridgeRoutes(store, () => null, tokenFile, () => { wakes++ })
        const app = new Hono<WebAppEnv>()
        app.route('/api/internal/agent-room', routes.internal)
        const request = (commandId: string, phase: 'alert' | 'recovered', issues: string[], token = 'monitor-secret') => app.request('/api/internal/agent-room/socket-watch', {
            method: 'POST', headers: { 'x-agent-room-monitor-token': token, 'content-type': 'application/json' },
            body: JSON.stringify({ roomId: room.snapshot.room.id, commandId, phase, issues })
        })
        const alertId = crypto.randomUUID(), recoveredId = crypto.randomUUID()
        expect((await request(alertId, 'alert', ['legacy-socket-present'], 'wrong')).status).toBe(401)
        expect((await request(alertId, 'alert', [])).status).toBe(400)
        expect((await request(alertId, 'alert', ['legacy-socket-present'])).status).toBe(201)
        expect((await request(alertId, 'alert', ['legacy-socket-present'])).status).toBe(200)
        expect((await request(recoveredId, 'recovered', [])).status).toBe(201)
        expect((await request(recoveredId, 'recovered', [])).status).toBe(200)
        expect(wakes).toBe(1)
        const events = store.rooms.listEvents('default', room.snapshot.room.id, 0, 20).events.filter(event => event.kind === 'attention_required')
        expect(events).toHaveLength(2)
        expect(events[0]?.actor.displayName).toBe('Socket watch')
        store.close()
    })

    it('posts one visible @reminder and delivers it to the active worker, then rejects a kicked member', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'room-monitor-'))
        dirs.push(dir)
        const tokenFile = join(dir, 'token')
        writeFileSync(tokenFile, 'monitor-secret\n', { mode: 0o600 })
        const store = new Store(':memory:')
        const room = store.rooms.createRoom('default', 1, { commandId: crypto.randomUUID(), name: 'Research', directory: '', arrangement: '' })
        const worker = store.rooms.addMember('default', room.snapshot.room.id, 1, {
            commandId: crypto.randomUUID(), kind: 'worker', displayName: 'Forecast Agent', role: 'Analysis', provider: 'codex',
            sessionId: null, machineId: 'web-terminal:forecast', state: 'ready',
            capabilities: { message: 'exact', interrupt: 'unavailable', resume: 'exact', takeover: 'unavailable' }
        }).member
        let wakeCount = 0
        const routes = createRoomReminderBridgeRoutes(store, () => null, tokenFile, undefined, () => { wakeCount++ })
        const app = new Hono<WebAppEnv>()
        app.route('/api/internal/agent-room', routes.internal)
        const payload = { roomId: room.snapshot.room.id, memberId: worker.id, commandId: crypto.randomUUID(), provider: 'monitor-reminders', reminderId: 'a'.repeat(32), cycleId: 'b'.repeat(32), text: 'Check the result.' }
        const request = (body = payload, token = 'monitor-secret') => app.request('/api/internal/agent-room/reminders', {
            method: 'POST', headers: { 'x-agent-room-monitor-token': token, 'content-type': 'application/json' }, body: JSON.stringify(body)
        })
        expect((await request(payload, 'wrong')).status).toBe(401)
        const first = await request()
        expect(first.status).toBe(201)
        expect(wakeCount).toBe(1)
        const events = store.rooms.listEvents('default', room.snapshot.room.id, 0, 20).events.filter(event => event.kind === 'reminder_received')
        expect(events).toHaveLength(1)
        expect(events[0]?.recipientIds).toEqual([worker.id])
        expect(events[0]?.actor.displayName).toBe('Monitor')
        expect(store.rooms.listDeliveriesForEvent(events[0]!.id)).toMatchObject([{ memberId: worker.id, sessionId: 'web-terminal:forecast', state: 'pending' }])
        expect(store.rooms.localReminderDelivery(room.snapshot.room.id, payload.reminderId)).toEqual({ eventId: events[0]!.id, state: 'pending', uncertaintyReason: null, attention: null })
        expect((await request()).status).toBe(200)
        expect(wakeCount).toBe(1)
        store.rooms.removeMember('default', room.snapshot.room.id, worker.id, 1, { commandId: crypto.randomUUID() })
        expect((await request({ ...payload, commandId: crypto.randomUUID(), cycleId: 'c'.repeat(32) })).status).toBe(403)
        store.rooms.deleteRoom('default', room.snapshot.room.id, 1, { commandId: crypto.randomUUID(), confirmation: 'Research' })
        expect((await request({ ...payload, commandId: crypto.randomUUID(), cycleId: 'd'.repeat(32) })).status).toBe(409)
        store.close()
    })
})

describe('Manager reminders', () => {
    const capabilities = { message: 'exact', interrupt: 'unavailable', resume: 'exact', takeover: 'unavailable' } as const
    function setup(attachManager = true) {
        const dir = mkdtempSync(join(tmpdir(), 'room-manager-reminder-'))
        dirs.push(dir)
        const tokenFile = join(dir, 'token')
        writeFileSync(tokenFile, 'monitor-secret\n', { mode: 0o600 })
        const store = new Store(':memory:')
        const room = store.rooms.createRoom('default', 1, { commandId: crypto.randomUUID(), name: 'Research', directory: '', arrangement: '' }).snapshot.room
        if (attachManager) store.rooms.attachManagerTerminal('default', room.id, 'web-terminal:tab-manager')
        const worker = store.rooms.addMember('default', room.id, 1, {
            commandId: crypto.randomUUID(), kind: 'worker', displayName: 'Forecast Agent', role: 'Analysis', provider: 'codex',
            sessionId: null, machineId: 'web-terminal:forecast', state: 'ready', capabilities
        }).member
        const counts = { managerWakes: 0, deliveryWakes: 0 }
        const routes = createRoomReminderBridgeRoutes(store, () => null, tokenFile, () => { counts.managerWakes++ }, () => { counts.deliveryWakes++ })
        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => { c.set('namespace', 'default'); c.set('userId', 1); await next() })
        app.route('/api/internal/agent-room', routes.internal)
        app.route('/api', routes.owner)
        const fire = (memberId: string, cycle: string, commandId = crypto.randomUUID()) => app.request('/api/internal/agent-room/reminders', {
            method: 'POST', headers: { 'x-agent-room-monitor-token': 'monitor-secret', 'content-type': 'application/json' },
            body: JSON.stringify({ roomId: room.id, memberId, commandId, provider: 'monitor-reminders', reminderId: 'd'.repeat(32), cycleId: cycle, text: 'Check the queue.' })
        })
        return { store, room, worker, counts, app, fire }
    }

    it('records, queues and wakes the Manager exactly once for a Manager reminder', async () => {
        const { store, room, counts, fire } = setup()
        const commandId = crypto.randomUUID()
        const first = await fire(room.managerMemberId, 'e'.repeat(32), commandId)
        expect(first.status).toBe(201)
        expect(await first.json()).toMatchObject({ inserted: true, delivery: 'accepted', terminalDeliveryState: 'queued' })
        const events = store.rooms.listEvents('default', room.id, 0, 50).events.filter(event => event.kind === 'reminder_received')
        expect(events).toHaveLength(1)
        expect(events[0]?.recipientIds).toEqual([room.managerMemberId])
        expect(String(events[0]?.payload.text)).toStartWith('@manager [Reminder] Check the queue.')
        expect(store.rooms.listDeliveriesForEvent(events[0]!.id)).toMatchObject([{ memberId: room.managerMemberId, sessionId: 'web-terminal:tab-manager', state: 'pending' }])
        // The queued delivery reaches the Manager's terminal; no second generic wake is pasted.
        expect(counts).toEqual({ managerWakes: 0, deliveryWakes: 1 })
        // Monitor retries of the same cycle never duplicate the event or the delivery.
        const retry = await fire(room.managerMemberId, 'e'.repeat(32), commandId)
        expect(retry.status).toBe(200)
        expect(await retry.json()).toMatchObject({ inserted: false, delivery: 'already_recorded' })
        expect((await fire(room.managerMemberId, 'e'.repeat(32))).status).toBe(200)
        expect(store.rooms.listEvents('default', room.id, 0, 50).events.filter(event => event.kind === 'reminder_received')).toHaveLength(1)
        expect(store.rooms.listDeliveriesForEvent(events[0]!.id)).toHaveLength(1)
        expect(counts).toEqual({ managerWakes: 0, deliveryWakes: 1 })
        store.close()
    })

    it('leaves worker reminders unchanged, including the Manager wake', async () => {
        const { store, room, worker, counts, fire } = setup()
        expect((await fire(worker.id, 'f'.repeat(32))).status).toBe(201)
        const event = store.rooms.listEvents('default', room.id, 0, 50).events.find(item => item.kind === 'reminder_received')!
        expect(event.recipientIds).toEqual([worker.id])
        expect(store.rooms.listDeliveriesForEvent(event.id)).toMatchObject([{ memberId: worker.id, sessionId: 'web-terminal:forecast' }])
        expect(counts).toEqual({ managerWakes: 1, deliveryWakes: 1 })
        store.close()
    })

    it('refuses a Manager without a terminal and another room\'s Manager', async () => {
        const unattached = setup(false)
        const refused = await unattached.fire(unattached.room.managerMemberId, 'a1'.repeat(16))
        expect(refused.status).toBe(403)
        expect(unattached.store.rooms.listEvents('default', unattached.room.id, 0, 50).events.some(event => event.kind === 'reminder_received')).toBe(false)
        const other = unattached.store.rooms.createRoom('default', 1, { commandId: crypto.randomUUID(), name: 'Other', directory: '', arrangement: '' }).snapshot.room
        unattached.store.rooms.attachManagerTerminal('default', other.id, 'web-terminal:tab-other-manager')
        expect((await unattached.fire(other.managerMemberId, 'a2'.repeat(16))).status).toBe(403)
        unattached.store.close()
    })

    it('defers while the Manager is offline, delivers once when it returns, and drops the delivery on human hold', async () => {
        const { store, room, fire } = setup()
        expect((await fire(room.managerMemberId, 'b1'.repeat(16))).status).toBe(201)
        let running = false
        const sent: string[] = []
        const adapter = new HapiRoomDeliveryAdapter(store.rooms, () => null,
            async (_tab: string, text: string) => { sent.push(text); return { receipt: 'manager-receipt' } }, undefined, undefined,
            { running: async () => running, changed: () => {} })
        const now = Date.now()
        expect(await new RoomDeliveryDispatcher(store.rooms, adapter, () => now).dispatchOne()).toMatchObject({ state: 'pending' })
        expect(sent).toHaveLength(0)
        expect(store.rooms.getSnapshot('default', room.id).members.find(member => member.id === room.managerMemberId)?.state).toBe('offline')
        running = true
        expect((await new RoomDeliveryDispatcher(store.rooms, adapter, () => now + 5_001).dispatchOne())?.state).toBe('accepted')
        expect(sent).toHaveLength(1)
        expect(sent[0]).toContain('@manager [Reminder] Check the queue.')
        expect(await new RoomDeliveryDispatcher(store.rooms, adapter, () => now + 10_002).dispatchOne()).toBeNull()

        // A later reminder queued before the owner holds the Manager is canceled, not replayed after release.
        expect((await fire(room.managerMemberId, 'b2'.repeat(16))).status).toBe(201)
        const manager = store.rooms.getSnapshot('default', room.id).members.find(member => member.id === room.managerMemberId)!
        store.rooms.controlMember('default', room.id, room.managerMemberId, 1, { commandId: crypto.randomUUID(), expectedControlEpoch: manager.controlEpoch, action: 'hold' })
        const held = store.rooms.listEvents('default', room.id, 0, 100).events.filter(event => event.kind === 'reminder_received').at(-1)!
        expect(store.rooms.listDeliveriesForEvent(held.id)).toMatchObject([{ state: 'canceled' }])
        store.rooms.controlMember('default', room.id, room.managerMemberId, 1, { commandId: crypto.randomUUID(), expectedControlEpoch: manager.controlEpoch + 1, action: 'release' })
        expect(await new RoomDeliveryDispatcher(store.rooms, adapter, () => now + 20_000).dispatchOne()).toBeNull()
        expect(sent).toHaveLength(1)
        store.close()
    })

    it('queues nothing and wakes nothing for a held Manager, while worker reminders still wake it', async () => {
        const { store, room, worker, counts, fire } = setup()
        const manager = store.rooms.getSnapshot('default', room.id).members.find(member => member.id === room.managerMemberId)!
        store.rooms.controlMember('default', room.id, room.managerMemberId, 1, { commandId: crypto.randomUUID(), expectedControlEpoch: manager.controlEpoch, action: 'hold' })
        const held = await fire(room.managerMemberId, 'c1'.repeat(16))
        expect(held.status).toBe(503)
        expect(await held.json()).toMatchObject({ inserted: true, delivery: 'unavailable' })
        const event = store.rooms.listEvents('default', room.id, 0, 50).events.find(item => item.kind === 'reminder_received')!
        expect(store.rooms.listDeliveriesForEvent(event.id)).toEqual([])
        expect(counts).toEqual({ managerWakes: 0, deliveryWakes: 0 })
        // The generic wake for a worker reminder is still requested; the wake itself refuses to paste into a held Manager.
        expect((await fire(worker.id, 'c2'.repeat(16))).status).toBe(201)
        expect(counts).toEqual({ managerWakes: 1, deliveryWakes: 1 })
        store.close()
    })

    it('lets the owner schedule a reminder for this room\'s attached Manager only', async () => {
        const { store, room, app } = setup()
        const unattachedRoom = store.rooms.createRoom('default', 1, { commandId: crypto.randomUUID(), name: 'No manager tab', directory: '', arrangement: '' }).snapshot.room
        const forwarded: unknown[] = []
        const realFetch = globalThis.fetch
        globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
            forwarded.push(JSON.parse(String(init?.body)))
            return new Response(JSON.stringify({ reminder: { id: 'r1', room_id: room.id } }), { status: 201 })
        }) as typeof fetch
        try {
            const schedule = (roomId: string, memberId: string) => app.request(`/api/rooms/${roomId}/reminders`, {
                method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ memberId, message: 'Review the plan.', afterSeconds: 60 })
            })
            expect((await schedule(room.id, room.managerMemberId)).status).toBe(201)
            expect(forwarded).toMatchObject([{ kind: 'timer', message: 'Review the plan.', after_seconds: 60, target: { room_id: room.id, member_id: room.managerMemberId } }])
            expect((forwarded[0] as { command_id: string }).command_id).toMatch(/^[0-9a-f-]{36}$/)
            expect((await schedule(unattachedRoom.id, unattachedRoom.managerMemberId)).status).toBe(422)
            expect((await schedule(room.id, unattachedRoom.managerMemberId)).status).toBe(422)
            expect(forwarded).toHaveLength(1)
        } finally {
            globalThis.fetch = realFetch
        }
        store.close()
    })

    it('forwards an explicit command ID and exposes terminal delivery separately from Monitor receipt', async () => {
        const { store, room, app, fire } = setup()
        const reminderId = 'd'.repeat(32)
        const commandId = crypto.randomUUID()
        const realFetch = globalThis.fetch
        const forwarded: unknown[] = []
        globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
            if (init?.body) forwarded.push(JSON.parse(String(init.body)))
            return new Response(JSON.stringify({ reminder: { id: reminderId, room_id: room.id, member_id: room.managerMemberId, state: 'delivered' } }), { status: 200 })
        }) as typeof fetch
        try {
            const created = await app.request(`/api/rooms/${room.id}/reminders`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ commandId, memberId: room.managerMemberId, message: 'Check.', afterSeconds: 60 }) })
            expect(created.status).toBe(200)
            expect(forwarded).toMatchObject([{ command_id: commandId }])
            const missingReceipt = await app.request(`/api/rooms/${room.id}/reminders/${reminderId}`)
            expect(await missingReceipt.json()).toMatchObject({ reminder: { state: 'delivered', terminal_delivery_state: 'unavailable' } })
            expect((await fire(room.managerMemberId, 'f'.repeat(32))).status).toBe(201)
            // The Monitor acknowledgement alone is not a terminal receipt.
            const detail = await app.request(`/api/rooms/${room.id}/reminders/${reminderId}`)
            expect(detail.status).toBe(200)
            expect(await detail.json()).toMatchObject({ reminder: { state: 'delivered', terminal_delivery_state: 'pending' } })
            const claimed = store.rooms.claimNextDelivery()
            expect(claimed?.state).toBe('sending')
            store.rooms.markDeliveryAccepted(claimed!.id, claimed!.attemptId!, 'test-native-receipt')
            const accepted = await app.request(`/api/rooms/${room.id}/reminders/${reminderId}`)
            expect(await accepted.json()).toMatchObject({ reminder: { state: 'delivered', terminal_delivery_state: 'accepted' } })
        } finally { globalThis.fetch = realFetch; store.close() }
    })

    it('passes the owned Room ID through list, detail, and cancel requests', async () => {
        const { store, room, app } = setup()
        const reminderId = 'd'.repeat(32)
        const calls: Array<{ path: string; method: string; body: unknown }> = []
        const realFetch = globalThis.fetch
        globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
            const url = new URL(String(input))
            calls.push({ path: url.pathname + url.search, method: init?.method ?? 'GET',
                body: init?.body ? JSON.parse(String(init.body)) : null })
            return new Response(JSON.stringify(url.pathname === '/api/reminders'
                ? { reminders: [{ id: reminderId, room_id: room.id, state: 'armed' }] }
                : { reminder: { id: reminderId, room_id: room.id, state: 'armed' } }), { status: 200 })
        }) as typeof fetch
        try {
            expect((await app.request(`/api/rooms/${room.id}/reminders`)).status).toBe(200)
            expect((await app.request(`/api/rooms/${room.id}/reminders/${reminderId}`)).status).toBe(200)
            expect((await app.request(`/api/rooms/${room.id}/reminders/${reminderId}/cancel`, { method: 'POST' })).status).toBe(200)
            expect(calls).toEqual([
                { path: `/api/reminders?room_id=${room.id}`, method: 'GET', body: null },
                { path: `/api/reminders/${reminderId}?room_id=${room.id}`, method: 'GET', body: null },
                { path: `/api/reminders/${reminderId}?room_id=${room.id}`, method: 'GET', body: null },
                { path: `/api/reminders/${reminderId}/cancel`, method: 'POST', body: { room_id: room.id } }
            ])
        } finally { globalThis.fetch = realFetch; store.close() }
    })
})
