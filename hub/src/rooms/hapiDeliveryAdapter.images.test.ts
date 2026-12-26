import { afterEach, expect, test } from 'bun:test'
import type { Server } from 'socket.io'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import type { RoomNativeEnrollmentInspectionRequest } from '@hapi/protocol/roomAgentPolicy'
import { Store } from '../store'
import { MessageService } from '../sync/messageService'
import type { EventPublisher } from '../sync/eventPublisher'
import type { SyncEngine } from '../sync/syncEngine'
import { createRoomToolRoutes } from '../web/routes/roomTools'
import { RoomDeliveryDispatcher } from './dispatcher'
import { HapiRoomDeliveryAdapter } from './hapiDeliveryAdapter'
import { installRoomImage, verifiedRoomImagePath } from './roomImages'

const cleanups: Array<() => void> = []
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup() })

function fixture(protocolVersion: number) {
    const root = mkdtempSync(join(tmpdir(), 'native-room-image-adapter-'))
    const previous = process.env.AGENT_ROOM_MEDIA_ROOT
    process.env.AGENT_ROOM_MEDIA_ROOT = join(root, 'media')
    const store = new Store(':memory:')
    let disposed = false
    const dispose = () => {
        if (disposed) return
        disposed = true
        store.close()
        if (previous === undefined) delete process.env.AGENT_ROOM_MEDIA_ROOT
        else process.env.AGENT_ROOM_MEDIA_ROOT = previous
        rmSync(root, { recursive: true, force: true })
    }
    cleanups.push(dispose)
    const room = store.rooms.createRoom('default', 1, {
        commandId: crypto.randomUUID(), name: 'Native images', directory: root, arrangement: '', native: true
    }).snapshot.room
    const native = (provider: 'claude' | 'codex') => {
        const machineId = crypto.randomUUID(), nativeId = crypto.randomUUID(), sessionId = crypto.randomUUID()
        store.machines.getOrCreateMachine(machineId, { host: 'fixture' }, null, 'default')
        // The private Store owns this DB; no Runner or provider process is launched.
        const db = (store as unknown as { db: import('bun:sqlite').Database }).db
        db.query('UPDATE machines SET active=1 WHERE id=?').run(machineId)
        const reservation = store.rooms.native.reservePermanentAgent('default', room.id, 1, {
            commandId: crypto.randomUUID(), role: 'worker', displayName: `${provider} image`, provider,
            workspace: root, machineId, contextPolicy: { mode: 'off' }
        }).reservation
        store.rooms.native.markLaunchStarted(room.id, reservation.commandId)
        store.sessions.getOrCreateSession(sessionId, {
            path: root, host: 'fixture', startedBy: 'runner', machineId, flavor: provider,
            nativeRoomProtocolVersion: protocolVersion,
            ...(provider === 'claude' ? {
                claudeSessionId: nativeId, claudeStoreFingerprint: 'a'.repeat(64),
                claudeNativeIdentitySource: 'sdk-session-start'
            } : { codexSessionId: nativeId, codexStoreFingerprint: 'a'.repeat(64), capabilities: { concurrentClients: true } })
        }, null, 'default', undefined, undefined, undefined, sessionId)
        const receipt = {
            roomId: room.id, commandId: reservation.commandId, memberId: reservation.memberId,
            launchNonce: reservation.launchNonce, provider, nativeSessionKey: nativeId,
            providerStoreFingerprint: 'a'.repeat(64), hapiSessionId: sessionId, machineId, runnerGeneration: 'fixture-runner'
        }
        store.rooms.native.bindTaskSession('default', receipt)
        const issued = store.rooms.prepareNativeTaskEnrollment('default', room.id, reservation.commandId)
        store.rooms.activateNativeTaskEnrollment('default', room.id, reservation.commandId,
            issued.credentialId, issued.token, sessionId, receipt.runnerGeneration)
        return { receipt, issued }
    }
    const members = [native('claude'), native('codex')]
    const bytes = readFileSync(join(import.meta.dir, '../../../web/public/pwa-192x192.png'))
    const image = store.rooms.reserveRoomImage('default', room.id, 1, {
        mimeType: 'image/png', width: 192, height: 192, size: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'), originalName: 'picture.png'
    })
    installRoomImage(image, bytes)
    store.rooms.finishRoomImage('default', room.id, 1, image.id)
    const posted = store.rooms.postHumanMessage('default', room.id, 1, {
        commandId: crypto.randomUUID(), text: '@claude-image @codex-image inspect the same picture', imageIds: [image.id],
        recipientIds: members.map(member => member.receipt.memberId)
    })
    const transport: Array<{ destination: string; event: string; update: { body: { message: { localId: string } } } }> = []
    const io = { of: () => ({ to: (destination: string) => ({ emit: (event: string, update: typeof transport[number]['update']) => {
        transport.push({ destination, event, update })
    } }) }) } as unknown as Server
    const service = new MessageService(store, io, { emit: () => {} } as unknown as EventPublisher)
    const inspections: string[] = []
    const engine = {
        getSessionByNamespace: (id: string, namespace: string) => store.sessions.getSessionByNamespace(id, namespace),
        inspectNativeRoomEnrollment: async (request: RoomNativeEnrollmentInspectionRequest) => {
            const member = members.find(member => member.receipt.hapiSessionId === request.hapiSessionId)!
            expect(request.nativeSessionKey).toBe(member.receipt.nativeSessionKey)
            expect(request.credentialId).toBe(member.issued.credentialId)
            inspections.push(request.hapiSessionId)
            return { hapiSessionId: request.hapiSessionId, credentialId: request.credentialId, runnerGeneration: member.receipt.runnerGeneration }
        },
        sendMessage: service.sendMessage.bind(service)
    } as unknown as SyncEngine
    const dispatcher = new RoomDeliveryDispatcher(store.rooms, new HapiRoomDeliveryAdapter(store.rooms, () => engine))
    const app = new Hono()
    app.route('/api', createRoomToolRoutes(store, () => null, root))
    const readImage = (token: string, roomId = room.id) => app.request(`/api/room-tools/image?roomId=${roomId}&imageId=${image.id}`,
        { headers: { authorization: `Bearer ${token}` } })
    return { store, room, members, bytes, image, posted, transport, inspections, dispatcher, readImage,
        dispose }
}

test.each([6, 2])('native Claude and Codex queue the same authenticated image reference (protocol %s)', async protocol => {
    const f = fixture(protocol)
    try {
        expect((await f.dispatcher.dispatchOne())?.state).toBe('accepted')
        expect((await f.dispatcher.dispatchOne())?.state).toBe('accepted')
        expect(await f.dispatcher.dispatchOne()).toBeNull()
        expect(f.inspections.sort()).toEqual(f.members.map(member => member.receipt.hapiSessionId).sort())
        expect(f.transport).toHaveLength(2)
        for (const member of f.members) {
            const delivery = f.posted.deliveries.find(delivery => delivery.memberId === member.receipt.memberId)!
            const queue = f.store.messages.getUninvokedLocalMessages(member.receipt.hapiSessionId)
            expect(queue).toHaveLength(1)
            expect(queue[0]).toMatchObject({ localId: delivery.id, invokedAt: null })
            const content = queue[0]!.content as { content: { text: string }; meta: unknown }
            expect(content.meta).toMatchObject({ deliveryMode: 'queue', nativeRoomCredentialId: member.issued.credentialId })
            const references = content.content.text.split('\nRoom images: ')[1]
            expect(JSON.parse(references!)).toEqual({ ...(protocol >= 6 ? { roomId: f.room.id } : {}), imageId: f.image.id, sha256: f.image.sha256 })
            expect(content.content.text).not.toContain('Local path:')
            expect(f.transport.find(item => item.destination === `session:${member.receipt.hapiSessionId}`)?.update.body.message.localId).toBe(delivery.id)
            const response = await f.readImage(member.issued.token)
            expect(response.status).toBe(200)
            expect(response.headers.get('x-room-image-sha256')).toBe(f.image.sha256)
            expect(Buffer.from(await response.arrayBuffer())).toEqual(f.bytes)
        }
        expect(readFileSync(verifiedRoomImagePath(f.image))).toEqual(f.bytes)
        expect(f.store.rooms.messageReaders('default', f.room.id, 1, [f.posted.event.id])).toEqual([])
    } finally { f.dispose() }
})

test('native image reads reject foreign Room references and changed bytes without changing queued input', async () => {
    const f = fixture(6)
    try {
        const dispatched = await f.dispatcher.dispatchOne()
        expect(dispatched?.state).toBe('accepted')
        const member = f.members.find(member => member.receipt.memberId === dispatched!.memberId)!
        const before = f.store.messages.getUninvokedLocalMessages(member.receipt.hapiSessionId)
        expect(before).toHaveLength(1)
        const foreign = f.store.rooms.createRoom('default', 1, {
            commandId: crypto.randomUUID(), name: 'Other', directory: '', arrangement: ''
        }).snapshot.room
        expect((await f.readImage(member.issued.token, foreign.id)).status).toBe(403)
        const path = verifiedRoomImagePath(f.image)
        writeFileSync(path, Buffer.alloc(f.bytes.length, 0))
        expect(() => verifiedRoomImagePath(f.image)).toThrow('checksum')
        const rejected = await f.readImage(member.issued.token)
        expect(rejected.status).toBe(404)
        expect(await rejected.text()).not.toContain(f.bytes.toString('base64'))
        expect(f.store.messages.getUninvokedLocalMessages(member.receipt.hapiSessionId)).toEqual(before)
        expect(f.transport).toHaveLength(1)
    } finally { f.dispose() }
})
