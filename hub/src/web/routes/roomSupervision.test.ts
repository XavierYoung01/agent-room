import { afterEach, describe, expect, it } from 'bun:test'
import { Hono } from 'hono'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../../store'
import type { WebAppEnv } from '../middleware/auth'
import { createAuthMiddleware } from '../middleware/auth'
import { createRoomToolRoutes } from './roomTools'

// #2362/#2368/#2379: Manager supervision starts on owner messages and lasts until cancelled.
const secret = new TextEncoder().encode('supervision-secret')
const id = () => crypto.randomUUID()
const capabilities = { message: 'exact', interrupt: 'exact', resume: 'exact', takeover: 'exact' } as const
const MIN = 60_000
const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

function setup(path = ':memory:') {
    const store = new Store(path)
    store.rooms.supervisionConfig = { firstDelayMs: 2 * MIN, intervalMs: 10 * MIN, maxBackoffMs: 60 * MIN }
    const room = store.rooms.createRoom('default', 1, { commandId: id(), name: 'Supervised', directory: '', arrangement: '' }).snapshot.room
    store.rooms.attachManagerTerminal('default', room.id, 'web-terminal:tab-manager')
    const worker = store.rooms.addMember('default', room.id, 1, { commandId: id(), kind: 'worker', displayName: 'Builder', role: 'Build', provider: 'codex',
        machineId: 'web-terminal:tab-builder', state: 'ready', capabilities }).member
    return { store, room, worker }
}
const human = (store: Store, roomId: string, text = 'Please continue') => store.rooms.postHumanMessage('default', roomId, 1, { commandId: id(), text, recipientIds: [] })
const rows = (store: Store, roomId: string) => (store.rooms as unknown as { db: { prepare: (sql: string) => { all: (...args: unknown[]) => unknown[] } } })
    .db.prepare('SELECT id, state, cycle FROM room_manager_supervisions WHERE room_id=? ORDER BY created_at').all(roomId) as Array<{ id: string; state: string; cycle: number }>
const wakes = (store: Store, roomId: string) => store.rooms.listEvents('default', roomId, 0, 500).events
    .filter(event => event.kind === 'reminder_received' && event.payload.provider === 'room-supervision' && typeof event.payload.cycle === 'number')
// Deliver every pending supervision wake, as the delivery pump would once the Manager receives it.
function deliverAll(store: Store) {
    for (let delivery = store.rooms.claimNextDelivery(Number.MAX_SAFE_INTEGER); delivery; delivery = store.rooms.claimNextDelivery(Number.MAX_SAFE_INTEGER)) {
        store.rooms.markDeliveryAccepted(delivery.id, delivery.attemptId!, 'receipt')
    }
}

describe('Manager supervision', () => {
    it('starts once per room on owner messages only, and wakes the Manager promptly with facts', () => {
        const { store, room, worker } = setup()
        const t0 = Date.now()
        store.rooms.postManagerMessage('default', room.id, { commandId: id(), text: 'Manager note', recipientIds: [] })
        expect(rows(store, room.id)).toEqual([])
        const first = human(store, room.id, 'Build the release')
        human(store, room.id, 'And add tests')
        expect(rows(store, room.id)).toHaveLength(1)
        expect(store.rooms.claimDueSupervisionWakes(t0 + MIN)).toEqual([])
        const posted = store.rooms.claimDueSupervisionWakes(t0 + 2 * MIN + 1_000)
        expect(posted).toHaveLength(1)
        const text = String(posted[0]!.event.payload.text)
        expect(text).toStartWith('@manager [Supervision round 1]')
        expect(text).toContain(`Owner message #${first.event.seq}`)
        expect(text).toContain('@builder (worker): Room member state ready')
        expect(text).toContain('deliveries pending 0, sending 0, unknown 0')
        expect(text).toContain('not native turn state, task progress or proof of completion')
        expect(text).toContain(`ROOM_SUPERVISION_V1 {"action":"cancel","supervisionId":"${rows(store, room.id)[0]!.id}"}`)
        expect(posted[0]!.event.recipientIds).toEqual([])
        expect(posted[0]!.deliveries).toMatchObject([{ memberId: room.managerMemberId, sessionId: 'web-terminal:tab-manager', state: 'pending' }])
        const workerRead = store.rooms.readForLocalWorker(room.id, worker.id, 0, 100)
        expect(workerRead.events.some(event => event.id === posted[0]!.event.id)).toBe(true)
        // Repeating the claim in the same round posts nothing more.
        expect(store.rooms.claimDueSupervisionWakes(t0 + 2 * MIN + 2)).toEqual([])
        expect(wakes(store, room.id)).toHaveLength(1)
        void worker
        store.close()
    })

    it('keeps waking every interval past three hours until cancelled, with no fixed end', () => {
        const { store, room } = setup()
        const t0 = Date.now()
        human(store, room.id)
        let now = t0 + 2 * MIN + 1
        for (let round = 1; round <= 30; round++) {
            expect(store.rooms.claimDueSupervisionWakes(now)).toHaveLength(1)
            deliverAll(store)
            now += 10 * MIN
        }
        // 30 rounds span about five hours; the supervision is still active.
        expect(rows(store, room.id)).toMatchObject([{ state: 'active', cycle: 30 }])
        expect(wakes(store, room.id)).toHaveLength(30)
        store.close()
    })

    it('records every due round for the Room but never stacks Manager wakes', () => {
        const { store, room } = setup()
        const t0 = Date.now()
        human(store, room.id)
        expect(store.rooms.claimDueSupervisionWakes(t0 + 2 * MIN + 1)).toHaveLength(1)
        // Round 1 is still pending: round 2 is visible but is not delivered.
        const deferred = store.rooms.claimDueSupervisionWakes(t0 + 13 * MIN)
        expect(deferred).toHaveLength(1)
        expect(deferred[0]!.deliveries).toEqual([])
        expect(deferred[0]!.event.recipientIds).toEqual([])
        expect(deferred[0]!.event.payload).toMatchObject({ wakeState: 'deferred', cycle: 2 })
        expect(String(deferred[0]!.event.payload.text)).toContain('prior supervision delivery is pending, sending or unknown')
        expect(store.rooms.claimDueSupervisionWakes(t0 + 13 * MIN)).toEqual([])
        deliverAll(store)
        const manager = store.rooms.getSnapshot('default', room.id).members.find(member => member.id === room.managerMemberId)!
        store.rooms.controlMember('default', room.id, room.managerMemberId, 1, { commandId: id(), expectedControlEpoch: manager.controlEpoch, action: 'hold' })
        const held = store.rooms.claimDueSupervisionWakes(t0 + 60 * MIN)
        expect(held).toHaveLength(1)
        expect(held[0]!.deliveries).toEqual([])
        expect(held[0]!.event.payload).toMatchObject({ wakeState: 'deferred', cycle: 3 })
        expect(String(held[0]!.event.payload.text)).toContain('Manager is unavailable or automation is held')
        expect(wakes(store, room.id)).toHaveLength(3)
        expect(rows(store, room.id)).toMatchObject([{ state: 'active', cycle: 3 }])
        store.rooms.controlMember('default', room.id, room.managerMemberId, 1, { commandId: id(), expectedControlEpoch: manager.controlEpoch + 1, action: 'release' })
        const resumed = store.rooms.claimDueSupervisionWakes(t0 + 5 * 60 * MIN)
        expect(resumed).toHaveLength(1)
        expect(resumed[0]!.deliveries).toHaveLength(1)
        expect(wakes(store, room.id)).toHaveLength(4)
        store.close()
    })

    it('does not treat an unknown native delivery as undelivered or retry the wake', () => {
        const { store, room } = setup()
        const t0 = Date.now()
        human(store, room.id)
        const first = store.rooms.claimDueSupervisionWakes(t0 + 2 * MIN + 1_000)[0]!
        let delivery = store.rooms.claimNextDelivery(Number.MAX_SAFE_INTEGER)
        while (delivery && delivery.eventId !== first.event.id) {
            store.rooms.markDeliveryAccepted(delivery.id, delivery.attemptId!, 'other-receipt')
            delivery = store.rooms.claimNextDelivery(Number.MAX_SAFE_INTEGER)
        }
        expect(delivery?.eventId).toBe(first.event.id)
        store.rooms.markDeliveryUnknown(delivery!.id, delivery!.attemptId!, 'native acceptance was not confirmed')
        const deferred = store.rooms.claimDueSupervisionWakes(t0 + 13 * MIN)[0]!
        expect(deferred.event.payload).toMatchObject({ wakeState: 'deferred', cycle: 2 })
        expect(deferred.deliveries).toEqual([])
        expect(String(deferred.event.payload.text)).toContain('deliveries pending 0, sending 0, unknown 1')
        expect(String(deferred.event.payload.text)).toContain('prior supervision delivery is pending, sending or unknown')
        store.close()
    })

    it('lets only the current Manager cancel it through room_post, idempotently; the next owner message starts a new one', async () => {
        const { store, room, worker } = setup()
        const t0 = Date.now()
        human(store, room.id)
        const supervision = rows(store, room.id)[0]!
        const manager = store.rooms.createManagerCredential('default', room.id)
        const workerToken = store.rooms.createWorkerCredential('default', room.id, worker.id, 1)
        const app = new Hono<WebAppEnv>()
        app.use('/api/*', createAuthMiddleware(secret))
        app.route('/api', createRoomToolRoutes(store, () => null, '/tmp/unused'))
        const command = (supervisionId: string, commandId = id()) => ({ commandId, recipientIds: [] as string[],
            text: `ROOM_SUPERVISION_V1 ${JSON.stringify({ action: 'cancel', supervisionId })}` })
        const post = (token: string, body: object) => app.request('/api/room-tools/post', {
            method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) })

        expect((await post(workerToken.token, command(supervision.id))).status).toBe(401)
        expect((await post(manager.token, { ...command(supervision.id), text: 'ROOM_SUPERVISION_V1 {"action":"pause"}' })).status).toBe(422)
        expect((await post(manager.token, { ...command(supervision.id), recipientIds: [worker.id] })).status).toBe(422)
        const commandId = id()
        const cancelled = await post(manager.token, command(supervision.id, commandId))
        expect(cancelled.status).toBe(200)
        expect(await cancelled.json()).toMatchObject({ inserted: true, event: { actor: { kind: 'manager' }, payload: { action: 'cancelled', supervisionId: supervision.id } } })
        expect(await (await post(manager.token, command(supervision.id, commandId))).json()).toMatchObject({ inserted: false })
        expect((await post(manager.token, command(supervision.id))).status).toBe(409)
        expect(rows(store, room.id)).toMatchObject([{ state: 'cancelled' }])
        expect(store.rooms.claimDueSupervisionWakes(t0 + 60 * MIN)).toEqual([])
        // A Manager post or a reminder does not restart it; the next owner message does.
        store.rooms.postManagerMessage('default', room.id, { commandId: id(), text: 'Done', recipientIds: [] })
        expect(rows(store, room.id).filter(row => row.state === 'active')).toHaveLength(0)
        human(store, room.id, 'One more thing')
        const next = rows(store, room.id)
        expect(next).toHaveLength(2)
        expect(next[1]).toMatchObject({ state: 'active', cycle: 0 })
        expect(next[1]!.id).not.toBe(supervision.id)
        // A replaced Manager credential cannot act.
        const fresh = store.rooms.createManagerCredential('default', room.id)
        expect((await post(manager.token, command(next[1]!.id))).status).toBe(401)
        expect((await post(fresh.token, command(next[1]!.id))).status).toBe(200)
        store.close()
    })

    it('stops when the room is archived', () => {
        const { store, room } = setup()
        const t0 = Date.now()
        human(store, room.id)
        store.rooms.deleteRoom('default', room.id, 1, { commandId: id(), confirmation: 'Supervised' })
        expect(store.rooms.claimDueSupervisionWakes(t0 + 60 * MIN)).toEqual([])
        expect(rows(store, room.id)).toMatchObject([{ state: 'stopped' }])
        store.close()
    })

    it('survives a restart and two concurrent Hubs without a duplicate wake', () => {
        const dir = mkdtempSync(join(tmpdir(), 'room-supervision-'))
        dirs.push(dir)
        const path = join(dir, 'hapi.db')
        const first = setup(path)
        const t0 = Date.now()
        human(first.store, first.room.id)
        first.store.close()
        const a = new Store(path), b = new Store(path)
        const at = t0 + 2 * MIN + 1
        const posted = [...a.rooms.claimDueSupervisionWakes(at), ...b.rooms.claimDueSupervisionWakes(at), ...a.rooms.claimDueSupervisionWakes(at)]
        expect(posted).toHaveLength(1)
        expect(wakes(a, first.room.id)).toHaveLength(1)
        a.close(); b.close()
    })
})
