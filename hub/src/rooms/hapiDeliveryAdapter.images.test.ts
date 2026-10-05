import { afterEach, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HapiRoomDeliveryAdapter } from './hapiDeliveryAdapter'
import { installRoomImage, roomImagePath } from './roomImages'
import { RoomStore } from './store'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

test('Claude and Codex delivery adapters receive the same verified image and no model is started', async () => {
    const root = mkdtempSync(join(tmpdir(), 'room-image-adapter-'))
    roots.push(root)
    const previous = process.env.AGENT_ROOM_MEDIA_ROOT
    process.env.AGENT_ROOM_MEDIA_ROOT = join(root, 'media')
    try {
        const store = new RoomStore(new Database(':memory:'))
        const room = store.createRoom('default', 1, { commandId: crypto.randomUUID(), name: 'Images', directory: '', arrangement: '' }).snapshot.room.id
        const add = (provider: 'claude' | 'codex', name: string) => store.addMember('default', room, 1, {
            commandId: crypto.randomUUID(), kind: 'worker', displayName: name, role: 'Image reader', provider,
            sessionId: null, machineId: `web-terminal:${provider}-fixture`, state: 'ready',
            capabilities: { message: 'exact', interrupt: 'unavailable', resume: 'exact', takeover: 'unavailable' }
        }).member
        const claude = add('claude', 'Claude Image'), codex = add('codex', 'Codex Image')
        const bytes = readFileSync(join(import.meta.dir, '../../../web/public/pwa-192x192.png'))
        const image = store.reserveRoomImage('default', room, 1, { mimeType: 'image/png', width: 192, height: 192,
            size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), originalName: 'hidden-marker.png' })
        installRoomImage(image, bytes)
        store.finishRoomImage('default', room, 1, image.id)
        store.postHumanMessage('default', room, 1, {
            commandId: crypto.randomUUID(), text: '@claude-image @codex-image inspect the picture',
            imageIds: [image.id], recipientIds: [claude.id, codex.id]
        })
        const seen: Array<{ tabId: string; text: string }> = []
        const adapter = new HapiRoomDeliveryAdapter(store, () => null, async (tabId, text) => {
            seen.push({ tabId, text }); return { receipt: `fixture:${tabId}` }
        })
        const first = store.claimNextDelivery()!, second = store.claimNextDelivery()!
        expect((await adapter.send(first)).status).toBe('accepted')
        expect((await adapter.send(second)).status).toBe('accepted')
        expect(seen.map(entry => entry.tabId).sort()).toEqual(['claude-fixture', 'codex-fixture'])
        const path = roomImagePath(image)
        expect(readFileSync(path)).toEqual(bytes)
        for (const entry of seen) {
            expect(entry.text).toContain(`sha256 ${image.sha256}`)
            expect(entry.text).toContain(`Local path: ${path}`)
            expect(entry.text).toContain(`Image ${image.id}: image/png, 192x192`)
        }
        writeFileSync(path, Buffer.alloc(bytes.length, 0))
        expect((await adapter.send(first)).status).toBe('known-failure')
        expect(seen).toHaveLength(2)
    } finally {
        if (previous === undefined) delete process.env.AGENT_ROOM_MEDIA_ROOT
        else process.env.AGENT_ROOM_MEDIA_ROOT = previous
    }
})
