import { afterEach, describe, expect, it } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import type { WebAppEnv } from '../middleware/auth'
import { Store } from '../../store'
import { createRoomToolRoutes } from './roomTools'
import { installRoomImage, roomImagePath } from '../../rooms/roomImages'
import { createSafeAccessLogger } from '../middleware/accessLogger'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
const id = () => crypto.randomUUID()
const bytes = readFileSync(join(import.meta.dir, '../../../../web/public/pwa-192x192.png'))
const sha256 = createHash('sha256').update(bytes).digest('hex')

function setup() {
    const root = mkdtempSync(join(tmpdir(), 'room-mcp-image-'))
    roots.push(root)
    const previousMedia = process.env.AGENT_ROOM_MEDIA_ROOT
    process.env.AGENT_ROOM_MEDIA_ROOT = join(root, 'media')
    const database = join(root, 'hapi.db')
    const store = new Store(database)
    const first = store.rooms.createRoom('default', 1, { commandId: id(), name: 'First', directory: '', arrangement: '' }).snapshot.room
    const second = store.rooms.createRoom('default', 1, { commandId: id(), name: 'Second', directory: '', arrangement: '' }).snapshot.room
    const manager = store.rooms.createManagerCredential('default', first.id)
    const otherManager = store.rooms.createManagerCredential('default', second.id)
    const worker = store.rooms.addMember('default', first.id, 1, { commandId: id(), kind: 'worker', displayName: 'Worker', role: '', provider: 'codex', sessionId: 'codex-fixture', state: 'ready', capabilities: { message: 'exact', interrupt: 'exact', resume: 'exact', takeover: 'exact' } }).member
    const workerToken = store.rooms.createWorkerCredential('default', first.id, worker.id, 1).token
    const image = store.rooms.reserveRoomImage('default', first.id, 1, { mimeType: 'image/png', width: 192, height: 192, size: bytes.length, sha256, originalName: 'no-visual-answer.png' })
    installRoomImage(image, bytes)
    store.rooms.finishRoomImage('default', first.id, 1, image.id)
    const app = new Hono<WebAppEnv>()
    const accessLogs: string[] = []
    app.use('*', createSafeAccessLogger(line => accessLogs.push(line)))
    app.route('/api', createRoomToolRoutes(store, () => null, join(root, 'artifacts')))
    const url = `/api/room-tools/image?roomId=${first.id}&imageId=${image.id}`
    const get = (requestUrl: string, token: string) => app.request(requestUrl, { headers: { authorization: `Bearer ${token}` } })
    const cleanup = () => { store.close(); if (previousMedia === undefined) delete process.env.AGENT_ROOM_MEDIA_ROOT; else process.env.AGENT_ROOM_MEDIA_ROOT = previousMedia }
    return { store, root, database, first, second, manager, otherManager, worker, workerToken, image, app, url, get, cleanup, accessLogs }
}

describe('Manager Room image MCP bridge', () => {
    it('returns only a posted, same-room, active image to the current Manager and survives Hub restart', async () => {
        const fixture = setup()
        try {
            expect((await fixture.get(fixture.url, fixture.manager.token)).status).toBe(404)
            const posted = fixture.store.rooms.postHumanMessage('default', fixture.first.id, 1, { commandId: id(), text: 'See attached image', imageIds: [fixture.image.id], recipientIds: [] })
            const beforeRead = fixture.store.rooms.managerReadSeq('default', fixture.first.id)
            expect((await fixture.get('/api/room-tools/capabilities', fixture.manager.token)).status).toBe(200)
            expect((await fixture.get('/api/room-tools/members', fixture.manager.token)).status).toBe(200)
            expect(fixture.store.rooms.managerReadSeq('default', fixture.first.id)).toBe(beforeRead)
            const response = await fixture.get(fixture.url, fixture.manager.token)
            expect(response.status).toBe(200)
            expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes)
            expect(response.headers.get('x-room-image-sha256')).toBe(sha256)
            expect(response.headers.get('x-room-image-width')).toBe('192')
            expect(response.headers.get('cache-control')).toContain('no-store')
            const read = await fixture.get('/api/room-tools/read?afterSeq=0&limit=100', fixture.manager.token)
            const json = await read.json() as { events: Array<{ id: string; payload: Record<string, unknown> }> }
            const event = json.events.find(item => item.id === posted.event.id)!
            expect(event.payload).toMatchObject({ hasImages: true, imageCount: 1, imageIds: [fixture.image.id] })
            expect(event.payload.images).toBeUndefined()
            expect(fixture.store.rooms.managerReadSeq('default', fixture.first.id)).toBeGreaterThanOrEqual(posted.event.seq)
            expect(JSON.stringify(json)).not.toContain(roomImagePath(fixture.image))
            expect(fixture.accessLogs.join('\n')).not.toContain(fixture.manager.token)
            expect(fixture.accessLogs.join('\n')).not.toContain(roomImagePath(fixture.image))
            expect(fixture.accessLogs.join('\n')).not.toContain(bytes.toString('base64'))
            fixture.store.close()
            const restarted = new Store(fixture.database)
            const restartedApp = new Hono<WebAppEnv>()
            restartedApp.route('/api', createRoomToolRoutes(restarted, () => null, join(fixture.root, 'artifacts')))
            expect((await restartedApp.request(fixture.url, { headers: { authorization: `Bearer ${fixture.manager.token}` } })).status).toBe(200)
            restarted.close()
        } finally { fixture.cleanup() }
    })

    it('rejects workers, foreign or revoked Managers, unposted or discarded images, and archived rooms', async () => {
        const fixture = setup()
        try {
            const capabilities = async (credential: string) => {
                const response = await fixture.get('/api/room-tools/capabilities', credential)
                return { status: response.status, body: await response.json() as { roomImage?: boolean } }
            }
            expect(await capabilities(fixture.manager.token)).toEqual({ status: 200, body: { roomImage: true } })
            expect(await capabilities(fixture.workerToken)).toEqual({ status: 200, body: { roomImage: false } })
            expect(await capabilities(fixture.otherManager.token)).toEqual({ status: 200, body: { roomImage: true } })
            expect((await fixture.get(fixture.url, fixture.workerToken)).status).toBe(403)
            expect((await fixture.get(fixture.url, fixture.otherManager.token)).status).toBe(403)
            expect((await fixture.get(fixture.url, 'room_wrong')).status).toBe(403)
            expect((await fixture.get(fixture.url, '')).status).toBe(401)
            const discarded = fixture.store.rooms.reserveRoomImage('default', fixture.first.id, 1, { mimeType: 'image/png', width: 192, height: 192,
                size: bytes.length, sha256, originalName: 'discarded.png' })
            installRoomImage(discarded, bytes)
            fixture.store.rooms.finishRoomImage('default', fixture.first.id, 1, discarded.id)
            fixture.store.rooms.beginDiscardRoomImage('default', fixture.first.id, 1, discarded.id)
            expect((await fixture.get(`/api/room-tools/image?roomId=${fixture.first.id}&imageId=${discarded.id}`, fixture.manager.token)).status).toBe(404)
            fixture.store.rooms.postHumanMessage('default', fixture.first.id, 1, { commandId: id(), text: '', imageIds: [fixture.image.id], recipientIds: [] })
            expect((await fixture.get(fixture.url, fixture.manager.token)).status).toBe(200)
            const currentManager = fixture.store.rooms.createManagerCredential('default', fixture.first.id)
            expect((await capabilities(fixture.manager.token)).status).toBe(401)
            expect((await capabilities(currentManager.token)).body).toEqual({ roomImage: true })
            expect((await fixture.get(fixture.url, fixture.manager.token)).status).toBe(403)
            expect((await fixture.get(fixture.url, currentManager.token)).status).toBe(200)
            fixture.store.rooms.deleteRoom('default', fixture.first.id, 1, { commandId: id(), confirmation: 'First' })
            expect((await capabilities(currentManager.token)).body).toEqual({ roomImage: false })
            expect((await fixture.get(fixture.url, currentManager.token)).status).toBe(404)
        } finally { fixture.cleanup() }
    })

    it('fails closed for changed size, hash, dimensions, file symlink and room directory symlink without leaking a path', async () => {
        const fixture = setup()
        try {
            fixture.store.rooms.postHumanMessage('default', fixture.first.id, 1, { commandId: id(), text: '', imageIds: [fixture.image.id], recipientIds: [] })
            const path = roomImagePath(fixture.image)
            const denied = async () => {
                const response = await fixture.get(fixture.url, fixture.manager.token)
                expect(response.status).toBe(404)
                expect(await response.text()).not.toContain(fixture.root)
            }
            writeFileSync(path, bytes.subarray(0, -1)); await denied()
            writeFileSync(path, Buffer.alloc(bytes.length)); await denied()
            writeFileSync(path, Buffer.from(bytes));
            writeFileSync(path, Buffer.from(bytes).fill(0, 20, 24)); await denied()
            rmSync(path); symlinkSync(join(fixture.root, 'other.png'), path); await denied()
            rmSync(path); writeFileSync(path, bytes)
            const roomDir = join(fixture.root, 'media', fixture.first.id)
            const renamed = join(fixture.root, 'moved-room')
            const { renameSync } = await import('node:fs')
            renameSync(roomDir, renamed); symlinkSync(renamed, roomDir); await denied()
        } finally { fixture.cleanup() }
    })
})
