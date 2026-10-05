import { timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { Hono } from 'hono'
import { RoomEventPageQuerySchema, RoomWorkerPostSchema } from '@hapi/protocol/rooms'
import type { Store } from '../../store'
import { RoomAuthorizationError, RoomConflictError, RoomNotFoundError, RoomValidationError } from '../../store'
import type { SSEManager } from '../../sse/sseManager'
import type { WebAppEnv } from '../middleware/auth'
import { verifiedRoomImagePath } from '../../rooms/roomImages'

function sameToken(received: string | undefined, expected: string): boolean {
    if (!received) return false
    const left = Buffer.from(received)
    const right = Buffer.from(expected)
    return left.byteLength === right.byteLength && timingSafeEqual(left, right)
}

export function createRoomAgentBridgeRoutes(
    store: Store,
    getSseManager: () => SSEManager | null,
    integrationTokenFile: string,
    wakeManager?: (namespace: string, roomId: string) => void,
    wakeDeliveries?: () => void
): Hono<WebAppEnv> {
    const app = new Hono<WebAppEnv>()
    app.use('*', async (c, next) => {
        let expected = ''
        try { expected = readFileSync(integrationTokenFile, 'utf8').trim() } catch { /* reported as unavailable below */ }
        if (!expected || !sameToken(c.req.header('x-agent-room-token'), expected)) {
            return c.json({ error: 'Invalid local Agent Room bridge credential' }, 401)
        }
        return next()
    })

    const fail = (c: Parameters<Parameters<Hono<WebAppEnv>['onError']>[0]>[1], error: unknown): Response => {
        if (error instanceof RoomAuthorizationError) return c.json({ error: error.message }, 403)
        if (error instanceof RoomConflictError) return c.json({ error: error.message }, 409)
        if (error instanceof RoomNotFoundError) return c.json({ error: error.message }, 404)
        if (error instanceof RoomValidationError) return c.json({ error: error.message }, 422)
        throw error
    }
    const identity = (c: Parameters<Parameters<Hono<WebAppEnv>['onError']>[0]>[1]) => {
        const roomId = c.req.query('roomId')
        const memberId = c.req.query('memberId')
        if (!roomId || !memberId) throw new RoomValidationError('roomId and memberId are required')
        return { roomId, memberId }
    }

    app.get('/read', c => {
        const parsed = RoomEventPageQuerySchema.safeParse(c.req.query())
        if (!parsed.success) return c.json({ error: 'Invalid event cursor' }, 400)
        try {
            const { roomId, memberId } = identity(c)
            c.header('Cache-Control', 'no-store')
            const page = c.req.query('afterSeq') === undefined
                ? store.rooms.readUnreadForLocalWorker(roomId, memberId, parsed.data.limit)
                : store.rooms.readForLocalWorker(roomId, memberId, parsed.data.afterSeq, parsed.data.limit)
            return c.json({ ...page, events: page.events.filter(event => event.kind !== 'delivery_updated' || event.payload.state !== 'accepted') })
        } catch (error) { return fail(c, error) }
    })

    app.get('/members', c => {
        try {
            const { roomId, memberId } = identity(c)
            c.header('Cache-Control', 'no-store')
            return c.json({ members: store.rooms.readForLocalWorker(roomId, memberId, Number.MAX_SAFE_INTEGER, 1).snapshot.members })
        } catch (error) { return fail(c, error) }
    })

    app.get('/image-path', c => {
        try {
            const { roomId, memberId } = identity(c)
            const imageId = c.req.query('imageId')
            if (!imageId) throw new RoomValidationError('imageId is required')
            const page = store.rooms.readForLocalWorker(roomId, memberId, Number.MAX_SAFE_INTEGER, 1)
            const image = store.rooms.getAttachedRoomImage(page.snapshot.room.namespace, roomId, imageId)
            c.header('Cache-Control', 'no-store')
            return c.json({ image, path: verifiedRoomImagePath(image) })
        } catch (error) { return fail(c, error) }
    })

    app.post('/post', async c => {
        const raw = await c.req.json().catch(() => null) as Record<string, unknown> | null
        if (!raw || typeof raw.roomId !== 'string' || typeof raw.memberId !== 'string') return c.json({ error: 'roomId and memberId are required' }, 400)
        try {
            const parsed = RoomWorkerPostSchema.safeParse(raw)
            if (!parsed.success) return c.json({ error: 'Invalid body', issues: parsed.error.flatten() }, 400)
            const result = store.rooms.postLocalWorkerMessage(raw.roomId, raw.memberId, parsed.data)
            const snapshot = store.rooms.getSnapshot(result.namespace, result.event.roomId)
            if (result.inserted) {
                getSseManager()?.broadcast({ type: 'room-event', namespace: result.namespace, roomId: result.event.roomId, eventId: result.event.id, seq: result.event.seq })
                if (!result.deliveries.some(delivery => delivery.memberId === snapshot.room.managerMemberId)) wakeManager?.(result.namespace, result.event.roomId)
                if (result.deliveries.length) wakeDeliveries?.()
            }
            return c.json(result, result.inserted ? 201 : 200)
        } catch (error) { return fail(c, error) }
    })
    return app
}
