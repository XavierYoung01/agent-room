import { afterEach, describe, expect, it } from 'bun:test'
import { Hono } from 'hono'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { Store } from '../../store'
import { installRoomImage } from '../../rooms/roomImages'
import type { WebAppEnv } from '../middleware/auth'
import { createRoomAgentBridgeRoutes } from './roomAgentBridge'

const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

describe('local Web Terminal room bridge', () => {
    it('exposes only posted, checksum-verified images to active room members', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'room-image-bridge-'))
        dirs.push(dir)
        const previous = process.env.AGENT_ROOM_MEDIA_ROOT
        process.env.AGENT_ROOM_MEDIA_ROOT = join(dir, 'media')
        try {
            const tokenFile = join(dir, 'token')
            writeFileSync(tokenFile, 'bridge-secret', { mode: 0o600 })
            const store = new Store(':memory:')
            const room = store.rooms.createRoom('default', 1, { commandId: crypto.randomUUID(), name: 'Images', directory: '', arrangement: '' }).snapshot.room.id
            const worker = store.rooms.addMember('default', room, 1, {
                commandId: crypto.randomUUID(), kind: 'worker', displayName: 'Reader', role: 'Read image', provider: 'codex',
                sessionId: null, machineId: 'web-terminal:reader', state: 'ready',
                capabilities: { message: 'exact', interrupt: 'unavailable', resume: 'exact', takeover: 'unavailable' }
            }).member
            const app = new Hono<WebAppEnv>()
            app.route('/bridge', createRoomAgentBridgeRoutes(store, () => null, tokenFile))
            const get = (memberId: string, imageId: string, token = 'bridge-secret') => app.request(`/bridge/image-path?roomId=${room}&memberId=${memberId}&imageId=${imageId}`, {
                headers: { 'x-agent-room-token': token }
            })
            const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8AAAAMBAQD/jH4fAAAAAElFTkSuQmCC', 'base64')
            const image = store.rooms.reserveRoomImage('default', room, 1, { mimeType: 'image/png', width: 1, height: 1,
                size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), originalName: 'visual.png' })
            installRoomImage(image, bytes)
            store.rooms.finishRoomImage('default', room, 1, image.id)
            expect((await get(worker.id, image.id)).status).toBe(404)
            store.rooms.postHumanMessage('default', room, 1, { commandId: crypto.randomUUID(), text: '@reader inspect', imageIds: [image.id], recipientIds: [worker.id] })
            expect((await get(worker.id, image.id, 'wrong')).status).toBe(401)
            const response = await get(worker.id, image.id)
            expect(response.status).toBe(200)
            const result = await response.json() as { image: { sha256: string; width: number; height: number }; path: string }
            expect(readFileSync(result.path)).toEqual(bytes)
            expect(result.image).toMatchObject({ sha256: image.sha256, width: 1, height: 1 })
            store.rooms.removeMember('default', room, worker.id, 1, { commandId: crypto.randomUUID() })
            expect((await get(worker.id, image.id)).status).toBe(403)
            store.close()
        } finally {
            if (previous === undefined) delete process.env.AGENT_ROOM_MEDIA_ROOT
            else process.env.AGENT_ROOM_MEDIA_ROOT = previous
        }
    })
    it('derives the worker identity, posts publicly, and rejects the member after a kick', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'room-agent-bridge-'))
        dirs.push(dir)
        const tokenFile = join(dir, 'token')
        writeFileSync(tokenFile, 'bridge-secret\n', { mode: 0o600 })
        const store = new Store(':memory:')
        const created = store.rooms.createRoom('default', 1, { commandId: crypto.randomUUID(), name: 'Room', directory: '', arrangement: '' })
        const worker = store.rooms.addMember('default', created.snapshot.room.id, 1, {
            commandId: crypto.randomUUID(), kind: 'worker', displayName: 'Worker One', role: 'Web Terminal', provider: 'codex',
            sessionId: null, machineId: 'web-terminal:test-tab', state: 'ready',
            capabilities: { message: 'exact', interrupt: 'unavailable', resume: 'exact', takeover: 'unavailable' }
        }).member
        const broadcasts: unknown[] = [], wakes: string[] = []
        const app = new Hono<WebAppEnv>()
        app.route('/api/internal/agent-room/member-tools', createRoomAgentBridgeRoutes(
            store, () => ({ broadcast: (event: unknown) => broadcasts.push(event) }) as never, tokenFile,
            (_namespace, roomId) => wakes.push(roomId)
        ))
        const request = (path: string, init?: RequestInit) => app.request(`/api/internal/agent-room/member-tools${path}`, {
            ...init, headers: { 'x-agent-room-token': 'bridge-secret', 'content-type': 'application/json', ...init?.headers }
        })
        expect((await request(`/members?roomId=${created.snapshot.room.id}&memberId=${worker.id}`)).status).toBe(200)
        const post = await request('/post', { method: 'POST', body: JSON.stringify({
            roomId: created.snapshot.room.id, memberId: worker.id, commandId: crypto.randomUUID(), text: 'Hello everyone.'
        }) })
        expect(post.status).toBe(201)
        const postResult = await post.json() as { event: { id: string; seq: number; actor: { id: string; kind: string; displayName: string } } }
        expect(postResult.event.actor).toEqual({ id: worker.id, kind: 'worker', displayName: 'Worker One' })
        expect(broadcasts).toHaveLength(1)
        expect(wakes).toEqual([created.snapshot.room.id])
        const sourceEvent = postResult.event
        const cited = await request('/post', { method: 'POST', body: JSON.stringify({
            roomId: created.snapshot.room.id, memberId: worker.id, commandId: crypto.randomUUID(),
            text: 'Explicit sequence reply', replyToEventId: `#${sourceEvent.seq}`
        }) })
        expect(cited.status).toBe(201)
        expect((await cited.json() as { event: { causeEventId: string; payload: { replyToEventId: string } } }).event).toMatchObject({
            causeEventId: sourceEvent.id, payload: { replyToEventId: sourceEvent.id }
        })
        const auto = await request('/post', { method: 'POST', body: JSON.stringify({
            roomId: created.snapshot.room.id, memberId: worker.id, commandId: crypto.randomUUID(),
            text: 'Never guess source', replyToEventId: 'auto'
        }) })
        expect(auto.status).toBe(400)
        const otherRoom = store.rooms.createRoom('default', 1, {
            commandId: crypto.randomUUID(), name: 'Other', directory: '', arrangement: ''
        }).snapshot.room.id
        const foreign = store.rooms.postHumanMessage('default', otherRoom, 1, {
            commandId: crypto.randomUUID(), text: 'Another room', recipientIds: []
        }).event
        const beforeInvalid = store.rooms.getSnapshot('default', created.snapshot.room.id).room.eventSeq
        for (const replyToEventId of [created.event.id, foreign.id, `#${beforeInvalid + 100}`]) {
            const invalid = await request('/post', { method: 'POST', body: JSON.stringify({
                roomId: created.snapshot.room.id, memberId: worker.id, commandId: crypto.randomUUID(),
                text: 'Invalid source', replyToEventId
            }) })
            expect(invalid.status).toBe(422)
        }
        expect(store.rooms.getSnapshot('default', created.snapshot.room.id).room.eventSeq).toBe(beforeInvalid)
        const unread = await request(`/read?roomId=${created.snapshot.room.id}&memberId=${worker.id}`)
        const unreadPage = await unread.json() as { events: Array<{ id: string }> }
        expect(unreadPage.events).toHaveLength(2)
        expect((await (await request(`/read?roomId=${created.snapshot.room.id}&memberId=${worker.id}`)).json() as { events: unknown[] }).events).toHaveLength(0)
        const badMention = await request('/post', { method: 'POST', body: JSON.stringify({
            roomId: created.snapshot.room.id, memberId: worker.id, commandId: crypto.randomUUID(), text: '@worker-ond please act'
        }) })
        expect(badMention.status).toBe(422)
        expect((await badMention.json() as { error: string }).error).toContain('Unknown room member @worker-ond')
        const unrelated = await request('/post', { method: 'POST', body: JSON.stringify({
            roomId: created.snapshot.room.id, memberId: worker.id, commandId: crypto.randomUUID(), text: 'Install @xterm/xterm; see @Override'
        }) })
        expect(unrelated.status).toBe(201)
        const unrelatedResult = await unrelated.json() as { event: { recipientIds: string[] }; deliveries: unknown[]; warnings: string[] }
        expect(unrelatedResult.event.recipientIds).toEqual([])
        expect(unrelatedResult.deliveries).toEqual([])
        expect(unrelatedResult.warnings).toHaveLength(1)

        store.rooms.postHumanMessage('default', created.snapshot.room.id, 1, {
            commandId: crypto.randomUUID(), text: '@worker-one please check', recipientIds: [worker.id]
        })
        const sending = store.rooms.claimNextDelivery()
        expect(sending?.attemptId).toBeTruthy()
        store.rooms.markDeliveryAccepted(sending!.id, sending!.attemptId!, 'terminal-receipt')
        const read = await request(`/read?roomId=${created.snapshot.room.id}&memberId=${worker.id}&afterSeq=0&limit=100`)
        const page = await read.json() as { events: Array<{ kind: string; payload: { state?: string } }>; nextAfterSeq: number }
        expect(page.events.some(event => event.kind === 'delivery_updated' && event.payload.state === 'accepted')).toBe(false)
        expect(page.nextAfterSeq).toBeGreaterThan(0)

        store.rooms.removeMember('default', created.snapshot.room.id, worker.id, 1, { commandId: crypto.randomUUID() })
        const denied = await request('/post', { method: 'POST', body: JSON.stringify({
            roomId: created.snapshot.room.id, memberId: worker.id, commandId: crypto.randomUUID(), text: 'Still here.'
        }) })
        expect(denied.status).toBe(403)
        expect((await app.request(`/api/internal/agent-room/member-tools/members?roomId=${created.snapshot.room.id}&memberId=${worker.id}`)).status).toBe(401)
        store.close()
    })
})
