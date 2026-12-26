import { randomUUID, timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { Hono } from 'hono'
import { z } from 'zod'
import { RoomReminderEventSchema, RoomScheduledReminderSchema, type RoomReminder } from '@hapi/protocol/rooms'
import type { Store } from '../../store'
import { RoomAuthorizationError, RoomConflictError, RoomNotFoundError, RoomValidationError } from '../../store'
import type { SSEManager } from '../../sse/sseManager'
import type { WebAppEnv } from '../middleware/auth'

const monitorUrl = process.env.AGENT_ROOM_MONITOR_URL ?? 'http://127.0.0.1:8091'

function tokenFromFile(path: string): string {
    try { return readFileSync(path, 'utf8').trim() } catch { return '' }
}

function sameToken(received: string | undefined, expected: string): boolean {
    if (!received || !expected) return false
    const left = Buffer.from(received), right = Buffer.from(expected)
    return left.length === right.length && timingSafeEqual(left, right)
}

async function monitorRequest(path: string, tokenFile: string, method = 'GET', body?: unknown): Promise<{ status: number; data: Record<string, unknown> }> {
    const token = tokenFromFile(tokenFile)
    if (!token) throw new Error('Monitor bridge credential is unavailable')
    const response = await fetch(new URL(path, monitorUrl), {
        method,
        headers: { 'x-agent-room-monitor-token': token, ...(body ? { 'content-type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(6_000)
    })
    const data = await response.json().catch(() => ({})) as Record<string, unknown>
    return { status: response.status, data }
}

function reminderRoom(reminder: unknown): string | null {
    if (!reminder || typeof reminder !== 'object') return null
    const value = (reminder as RoomReminder).room_id
    return typeof value === 'string' ? value : null
}

function withTerminalState(store: Store, roomId: string, reminder: RoomReminder): RoomReminder {
    const delivery = store.rooms.localReminderDelivery(roomId, reminder.id)
    // A completed Monitor handoff without a matching Hub receipt is not proof
    // that a terminal received the reminder. Keep it visible for review.
    const terminalState = delivery?.state ?? (reminder.state === 'delivered' ? 'unavailable' : null)
    return { ...reminder, terminal_delivery_state: terminalState,
        terminal_delivery_reason: delivery?.uncertaintyReason ?? null,
        terminal_delivery_attention: delivery?.attention ?? null, room_event_id: delivery?.eventId ?? null }
}

export function createRoomReminderBridgeRoutes(
    store: Store,
    getSseManager: () => SSEManager | null,
    tokenFile: string,
    wakeManager?: (namespace: string, roomId: string) => void,
    wakeDeliveries?: () => void
): { internal: Hono<WebAppEnv>; owner: Hono<WebAppEnv> } {
    const internal = new Hono<WebAppEnv>()
    const owner = new Hono<WebAppEnv>()

    internal.post('/socket-watch', async c => {
        if (!sameToken(c.req.header('x-agent-room-monitor-token'), tokenFromFile(tokenFile))) return c.json({ error: 'Invalid Monitor bridge credential' }, 401)
        const parsed = z.object({
            roomId: z.string().uuid(), commandId: z.string().uuid(), phase: z.enum(['alert', 'recovered']),
            issues: z.array(z.enum(['legacy-socket-present', 'production-socket-missing', 'production-socket-not-socket', 'instance-marker-missing', 'instance-marker-mismatch', 'instance-marker-unreadable', 'session-marker-mismatch', 'unknown-production-session', 'database-unreadable'])).max(9)
        }).safeParse(await c.req.json().catch(() => null))
        if (!parsed.success || (parsed.data.phase === 'alert' && parsed.data.issues.length === 0)) return c.json({ error: 'Invalid socket watch event' }, 400)
        try {
            const { roomId, commandId, phase, issues } = parsed.data
            const result = store.rooms.recordSocketWatch(roomId, commandId, phase, issues)
            if (result.inserted) {
                getSseManager()?.broadcast({ type: 'room-event', namespace: result.namespace, roomId, eventId: result.event.id, seq: result.event.seq })
                if (phase === 'alert') wakeManager?.(result.namespace, roomId)
            }
            return c.json({ event: result.event, inserted: result.inserted }, result.inserted ? 201 : 200)
        } catch (error) {
            if (error instanceof RoomNotFoundError) return c.json({ error: error.message }, 404)
            if (error instanceof RoomConflictError) return c.json({ error: error.message }, 409)
            throw error
        }
    })

    internal.post('/reminders', async c => {
        if (!sameToken(c.req.header('x-agent-room-monitor-token'), tokenFromFile(tokenFile))) return c.json({ error: 'Invalid Monitor bridge credential' }, 401)
        const raw = await c.req.json().catch(() => null) as Record<string, unknown> | null
        const parsed = RoomReminderEventSchema.safeParse(raw)
        if (!parsed.success || typeof raw?.roomId !== 'string' || typeof raw.memberId !== 'string') return c.json({ error: 'Invalid reminder' }, 400)
        try {
            const result = store.rooms.receiveLocalReminder(raw.roomId, raw.memberId, parsed.data)
            if (!result.inserted) return c.json({ event: result.event, inserted: false, delivery: 'already_recorded' })
            getSseManager()?.broadcast({ type: 'room-event', namespace: result.namespace, roomId: result.event.roomId, eventId: result.event.id, seq: result.event.seq })
            const deliveries = store.rooms.listDeliveriesForEvent(result.event.id)
            if (deliveries.length > 0) wakeDeliveries?.()
            // A Manager reminder reaches the Manager only through its own delivery: queued, it would otherwise
            // paste twice; not queued (held), the generic wake must not paste into it either.
            const managerMemberId = store.rooms.getSnapshot(result.namespace, result.event.roomId).room.managerMemberId
            if (raw.memberId !== managerMemberId) wakeManager?.(result.namespace, result.event.roomId)
            // The Monitor's "accepted" receipt means the durable Hub queue owns
            // this reminder; the terminal's final result follows in room events.
            return c.json({ event: result.event, inserted: true, delivery: deliveries.length ? 'accepted' : 'unavailable', terminalDeliveryState: deliveries.length ? 'queued' : 'unavailable' }, deliveries.length ? 201 : 503)
        } catch (error) {
            if (error instanceof RoomAuthorizationError) return c.json({ error: error.message }, 403)
            if (error instanceof RoomNotFoundError) return c.json({ error: error.message }, 404)
            if (error instanceof RoomValidationError) return c.json({ error: error.message }, 422)
            if (error instanceof RoomConflictError) return c.json({ error: error.message }, 409)
            throw error
        }
    })

    const owned = (c: Parameters<Parameters<Hono<WebAppEnv>['onError']>[0]>[1]) => {
        const snapshot = store.rooms.getSnapshot(c.get('namespace'), c.req.param('id'))
        if (snapshot.room.ownerUserId !== c.get('userId')) throw new RoomAuthorizationError('Only the room owner can manage reminders')
        if (snapshot.room.lifecycleState !== 'active') throw new RoomConflictError('Restore this room before managing reminders')
        return snapshot
    }
    const unavailable = (c: Parameters<Parameters<Hono<WebAppEnv>['onError']>[0]>[1], error: unknown) => {
        if (error instanceof RoomNotFoundError) return c.json({ error: error.message }, 404)
        if (error instanceof RoomAuthorizationError) return c.json({ error: error.message }, 403)
        if (error instanceof RoomConflictError) return c.json({ error: error.message }, 409)
        return c.json({ error: 'Monitor reminder service is unavailable' }, 503)
    }

    owner.get('/rooms/:id/reminders', async c => {
        try {
            owned(c)
            const response = await monitorRequest(`/api/reminders?room_id=${encodeURIComponent(c.req.param('id'))}`, tokenFile)
            if (response.status !== 200) return c.json({ error: 'Monitor reminder service is unavailable' }, 503)
            const reminders = Array.isArray(response.data.reminders)
                ? response.data.reminders.filter(item => reminderRoom(item) === c.req.param('id'))
                    .map(item => withTerminalState(store, c.req.param('id'), item as RoomReminder)) : []
            c.header('Cache-Control', 'no-store')
            return c.json({ reminders })
        } catch (error) { return unavailable(c, error) }
    })

    owner.post('/rooms/:id/reminders', async c => {
        const parsed = RoomScheduledReminderSchema.safeParse(await c.req.json().catch(() => null))
        if (!parsed.success) return c.json({ error: 'Choose an agent, message, and delay between 1 second and 365 days' }, 400)
        try {
            const snapshot = owned(c)
            if (!snapshot.members.some(member => member.id === parsed.data.memberId && member.state !== 'removed' && member.executionBackend === 'native-hapi' && !!member.sessionId
                && (member.kind === 'worker' || member.id === snapshot.room.managerMemberId))) {
                return c.json({ error: 'Choose an enrolled native Room agent or Manager' }, 422)
            }
            const response = await monitorRequest('/api/reminders', tokenFile, 'POST', {
                kind: 'timer', message: parsed.data.message, after_seconds: parsed.data.afterSeconds,
                target: { room_id: snapshot.room.id, member_id: parsed.data.memberId },
                command_id: parsed.data.commandId ?? randomUUID()
            })
            if (response.status !== 201 && response.status !== 200) return c.json({ error: 'Monitor reminder service is unavailable' }, 503)
            return c.json(response.data, response.status)
        } catch (error) { return unavailable(c, error) }
    })

    owner.get('/rooms/:id/reminders/:reminderId', async c => {
        try {
            owned(c)
            const response = await monitorRequest(`/api/reminders/${encodeURIComponent(c.req.param('reminderId'))}?room_id=${encodeURIComponent(c.req.param('id'))}`, tokenFile)
            if (response.status === 404 || reminderRoom(response.data.reminder) !== c.req.param('id')) return c.json({ error: 'Reminder not found in this room' }, 404)
            if (response.status !== 200) return c.json({ error: 'Monitor reminder service is unavailable' }, 503)
            return c.json({ ...response.data, reminder: withTerminalState(store, c.req.param('id'), response.data.reminder as RoomReminder) })
        } catch (error) { return unavailable(c, error) }
    })

    owner.post('/rooms/:id/reminders/:reminderId/cancel', async c => {
        try {
            owned(c)
            const path = `/api/reminders/${encodeURIComponent(c.req.param('reminderId'))}`
            const current = await monitorRequest(`${path}?room_id=${encodeURIComponent(c.req.param('id'))}`, tokenFile)
            if (current.status === 404 || reminderRoom(current.data.reminder) !== c.req.param('id')) return c.json({ error: 'Reminder not found in this room' }, 404)
            if (current.status !== 200) return c.json({ error: 'Monitor reminder service is unavailable' }, 503)
            const response = await monitorRequest(`${path}/cancel`, tokenFile, 'POST', { room_id: c.req.param('id') })
            return c.json(response.data, response.status === 200 ? 200 : 503)
        } catch (error) { return unavailable(c, error) }
    })
    return { internal, owner }
}
