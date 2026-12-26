import { Database } from 'bun:sqlite'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'bun:test'
import { RoomStore } from './store'
import { Store } from '../store'
import { createHash } from 'node:crypto'
import { installRoomImage, normalizeRoomImage, roomImagePath } from './roomImages'
import './testImageNormalizer'
import { ROOM_SCHEMA_VERSION } from '@hapi/protocol/rooms'

const create = (store: RoomStore, userId = 1) => store.createRoom('default', userId, {
    commandId: crypto.randomUUID(), name: 'Images', directory: '', arrangement: ''
}).snapshot.room.id
const specimen = { mimeType: 'image/png' as const, width: 1, height: 1,
    size: 10 * 1024 * 1024, sha256: 'a'.repeat(64), originalName: '../../bad<script>.png' }

describe('Room image records', () => {
    it('backs up a v5 database before the v6 migration and preserves room events', () => {
        const root = mkdtempSync(join(tmpdir(), 'room-image-migration-'))
        try {
            const file = join(root, 'hapi.db')
            const initial = new Store(file)
            const room = create(initial.rooms)
            const message = initial.rooms.postHumanMessage('default', room, 1, {
                commandId: crypto.randomUUID(), text: 'Preserve this pre-image-migration message', recipientIds: []
            }).event
            initial.close()
            const old = new Database(file)
            // Remove later native/archive/purge/reader schema as well: merely
            // relabeling a current DB as v5 is not an old-schema fixture.
            old.exec(`DROP TABLE room_message_processing; DROP TABLE room_images;
                DROP TABLE room_native_delegation_policies; DROP TABLE room_native_manager_leases;
                DROP TABLE room_native_agent_profiles; DROP TABLE room_native_task_reservations;
                DROP TABLE room_native_member_operations; DROP TABLE room_native_boot_recoveries;
                DROP TABLE room_native_inputs; DROP TABLE room_purge_jobs; DROP TABLE room_message_readers;
                DROP TABLE room_pi_connections; DROP TABLE room_native_launch_setups;
                DROP TABLE room_native_agent_actions;
                DROP INDEX idx_room_members_active_machine;
                ALTER TABLE room_members DROP COLUMN execution_backend;
                CREATE UNIQUE INDEX idx_room_members_active_machine ON room_members(machine_id)
                    WHERE machine_id IS NOT NULL AND state!='removed';
                UPDATE room_schema_meta SET version=5 WHERE singleton=1;`)
            expect(old.query("SELECT name FROM sqlite_master WHERE name IN ('room_pi_connections','room_native_launch_setups','room_native_agent_actions')").all()).toEqual([])
            old.close()
            const upgraded = new Store(file)
            expect(upgraded.rooms.getSnapshot('default', room).room.id).toBe(room)
            expect(upgraded.rooms.getRoomEvent('default', room, message.id)).toEqual(message)
            const current = new Database(file, { readonly: true })
            expect((current.query('SELECT version FROM room_schema_meta WHERE singleton=1').get() as { version: number }).version).toBe(ROOM_SCHEMA_VERSION)
            current.close()
            const backups = readdirSync(join(root, 'pre-room-v6-backups'))
            expect(backups).toHaveLength(1)
            const backup = join(root, 'pre-room-v6-backups', backups[0]!)
            const manifest = JSON.parse(readFileSync(join(backup, 'manifest.json'), 'utf8')) as { roomSchemaVersion: number; files: Array<{ sha256: string }> }
            expect(manifest.roomSchemaVersion).toBe(5)
            expect(createHash('sha256').update(readFileSync(join(backup, 'hapi.db'))).digest('hex')).toBe(manifest.files[0]?.sha256)
            const oldCopy = new Database(join(backup, 'hapi.db'), { readonly: true })
            expect((oldCopy.query('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check).toBe('ok')
            expect((oldCopy.query('SELECT version FROM room_schema_meta WHERE singleton=1').get() as { version: number }).version).toBe(5)
            oldCopy.close()
            upgraded.close()
        } finally { rmSync(root, { recursive: true, force: true }) }
    })
    it('atomically reserves quota including pending images', () => {
        const store = new RoomStore(new Database(':memory:'))
        const room = create(store)
        const ids = Array.from({ length: 10 }, () => store.reserveRoomImage('default', room, 1, specimen).id)
        expect(new Set(ids).size).toBe(10)
        expect(() => store.reserveRoomImage('default', room, 1, specimen)).toThrow('quota')
        store.abortRoomImage('default', room, 1, ids[0]!)
        expect(store.reserveRoomImage('default', room, 1, specimen).id).toBeTruthy()
    })

    it('enforces per-user and global quotas across rooms and SQLite connections', () => {
        const root = mkdtempSync(join(tmpdir(), 'room-image-quota-'))
        try {
            const file = join(root, 'rooms.sqlite')
            const first = new RoomStore(new Database(file))
            const second = new RoomStore(new Database(file))
            const rooms = Array.from({ length: 6 }, () => create(first))
            for (const room of rooms.slice(0, 5)) for (let i = 0; i < 10; i++) first.reserveRoomImage('default', room, 1, specimen)
            expect(() => second.reserveRoomImage('default', rooms[5]!, 1, specimen)).toThrow('quota')
            for (const userId of [2, 3, 4]) {
                const otherRooms = Array.from({ length: 5 }, () => create(first, userId))
                for (const room of otherRooms) for (let i = 0; i < 10; i++) second.reserveRoomImage('default', room, userId, specimen)
            }
            const lastRoom = create(first, 5)
            for (let i = 0; i < 4; i++) second.reserveRoomImage('default', lastRoom, 5, specimen)
            expect(() => first.reserveRoomImage('default', lastRoom, 5, specimen)).toThrow('quota')
        } finally { rmSync(root, { recursive: true, force: true }) }
    })

    it('allows only one of two concurrent final-slot reservations', async () => {
        const root = mkdtempSync(join(tmpdir(), 'room-image-race-'))
        try {
            const file = join(root, 'rooms.sqlite')
            const first = new RoomStore(new Database(file)), second = new RoomStore(new Database(file))
            const room = create(first)
            for (let i = 0; i < 9; i++) first.reserveRoomImage('default', room, 1, specimen)
            const results = await Promise.allSettled([
                Promise.resolve().then(() => first.reserveRoomImage('default', room, 1, specimen)),
                Promise.resolve().then(() => second.reserveRoomImage('default', room, 1, specimen))
            ])
            expect(results.map(result => result.status).sort()).toEqual(['fulfilled', 'rejected'])
            expect(() => first.reserveRoomImage('default', room, 1, specimen)).toThrow('quota')
        } finally { rmSync(root, { recursive: true, force: true }) }
    })

    it('keeps a delete reservation until the file is gone and recovers interrupted uploads', () => {
        const root = mkdtempSync(join(tmpdir(), 'room-image-recover-'))
        const previous = process.env.AGENT_ROOM_MEDIA_ROOT
        process.env.AGENT_ROOM_MEDIA_ROOT = join(root, 'media')
        try {
            const db = new Database(join(root, 'rooms.sqlite'))
            const first = new RoomStore(db)
            const room = create(first)
            const image = first.reserveRoomImage('default', room, 1, { ...specimen, size: 42 })
            installRoomImage(image, Buffer.alloc(42, 7))
            first.finishRoomImage('default', room, 1, image.id)
            first.beginDiscardRoomImage('default', room, 1, image.id)
            expect(() => first.postHumanMessage('default', room, 1, { commandId: crypto.randomUUID(), text: '', imageIds: [image.id], recipientIds: [] })).toThrow('unavailable')
            const pending = first.reserveRoomImage('default', room, 1, { ...specimen, size: 42 })
            installRoomImage(pending, Buffer.alloc(42, 8))
            const stale = first.reserveRoomImage('default', room, 1, { ...specimen, size: 42 })
            installRoomImage(stale, Buffer.alloc(42, 9))
            first.finishRoomImage('default', room, 1, stale.id)
            db.prepare('UPDATE room_images SET created_at=? WHERE id=?').run(Date.now() - 25 * 60 * 60 * 1000, stale.id)
            new RoomStore(db)
            expect(existsSync(roomImagePath(image))).toBe(false)
            expect(existsSync(roomImagePath(pending))).toBe(false)
            expect(existsSync(roomImagePath(stale))).toBe(false)
            expect(first.interruptedRoomImages()).toEqual([])
        } finally {
            if (previous === undefined) delete process.env.AGENT_ROOM_MEDIA_ROOT
            else process.env.AGENT_ROOM_MEDIA_ROOT = previous
            rmSync(root, { recursive: true, force: true })
        }
    })

    it('attaches images in the same transaction as one idempotent message event', () => {
        const store = new RoomStore(new Database(':memory:'))
        const room = create(store), foreign = create(store)
        const image = store.reserveRoomImage('default', room, 1, { ...specimen, size: 42 })
        store.finishRoomImage('default', room, 1, image.id)
        expect(() => store.postHumanMessage('default', foreign, 1, { commandId: crypto.randomUUID(), text: '', imageIds: [image.id], recipientIds: [] })).toThrow('Image is unavailable')
        const input = { commandId: crypto.randomUUID(), text: '', imageIds: [image.id], recipientIds: [] }
        const first = store.postHumanMessage('default', room, 1, input)
        const retry = store.postHumanMessage('default', room, 1, input)
        expect(first.event.id).toBe(retry.event.id)
        expect(first.event.payload.images).toMatchObject([{ id: image.id, width: 1, height: 1, sha256: specimen.sha256 }])
        expect(() => store.postHumanMessage('default', room, 1, { ...input, commandId: crypto.randomUUID() })).toThrow('already attached')
        expect(() => store.beginDiscardRoomImage('default', room, 1, image.id)).toThrow()
    })

    it('keeps archived media in audit but refuses upload and normal access', () => {
        const store = new RoomStore(new Database(':memory:'))
        const room = create(store)
        const image = store.reserveRoomImage('default', room, 1, { ...specimen, size: 42 })
        store.finishRoomImage('default', room, 1, image.id)
        store.deleteRoom('default', room, 1, { commandId: crypto.randomUUID(), confirmation: 'Images' })
        expect(() => store.getRoomImage('default', room, image.id)).toThrow()
        expect(() => store.reserveRoomImage('default', room, 1, { ...specimen, size: 42 })).toThrow()
    })

    it('refuses to finalize an upload if the room was archived after reservation', () => {
        const store = new RoomStore(new Database(':memory:'))
        const room = create(store)
        const image = store.reserveRoomImage('default', room, 1, { ...specimen, size: 42 })
        store.deleteRoom('default', room, 1, { commandId: crypto.randomUUID(), confirmation: 'Images' })
        expect(() => store.finishRoomImage('default', room, 1, image.id)).toThrow()
        store.abortRoomImage('default', room, 1, image.id)
        expect(store.interruptedRoomImages()).toEqual([])
    })
})

describe('Room image normalizer', () => {
    const png = readFileSync(resolve(import.meta.dir, '../../../web/public/pwa-192x192.png'))
    const crc32 = (bytes: Uint8Array) => {
        let crc = 0xffffffff
        for (const byte of bytes) {
            crc ^= byte
            for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0)
        }
        return (crc ^ 0xffffffff) >>> 0
    }
    it('decodes and re-encodes a PNG with bounded dimensions and a verified hash', async () => {
        const output = await normalizeRoomImage(png, 'image/png')
        expect(output.mimeType).toBe('image/png')
        expect([output.width, output.height]).toEqual([192, 192])
        expect(output.sha256).toHaveLength(64)
        const decodedAgain = await normalizeRoomImage(output.bytes, 'image/png')
        expect([decodedAgain.width, decodedAgain.height]).toEqual([192, 192])
    })
    it('decodes a single-frame WebP into bounded PNG pixels', async () => {
        // A lossless 2x3 fixture derived from the product's own icon.
        const webp = Buffer.from('UklGRkYAAABXRUJQVlA4TDoAAAAvAYAAECegJgABNmadCmlFTQACbMx6pZICmYDFcKqjnu4CgSSE/SVXiP8n0RaIbUEgm4Z2llSK6H80', 'base64')
        const output = await normalizeRoomImage(webp, 'image/webp')
        expect(output.mimeType).toBe('image/png')
        expect([output.width, output.height]).toEqual([2, 3])
        expect((await normalizeRoomImage(output.bytes, 'image/png')).sha256).toHaveLength(64)
    })
    it('sweeps a stale private normalization directory after an interrupted process', async () => {
        const stale = mkdtempSync(join(tmpdir(), 'agent-room-image-normalize-'))
        mkdirSync(join(stale, 'nested'), { mode: 0o700 })
        writeFileSync(join(stale, 'nested', 'input'), png, { mode: 0o600 })
        utimesSync(stale, new Date(Date.now() - 2 * 60 * 60 * 1000), new Date(Date.now() - 2 * 60 * 60 * 1000))
        await normalizeRoomImage(png, 'image/png')
        expect(existsSync(stale)).toBe(false)
    })
    it('rejects forged MIME, unsupported GIF, and oversized bytes', async () => {
        await expect(normalizeRoomImage(png, 'image/jpeg')).rejects.toThrow('MIME')
        await expect(normalizeRoomImage(Buffer.from('GIF89a'), 'image/gif')).rejects.toThrow('MIME')
        await expect(normalizeRoomImage(Buffer.alloc(10 * 1024 * 1024 + 1), 'image/png')).rejects.toThrow('10 MiB')
    })
    it('rejects animated PNG and WebP before decoding', async () => {
        const animatedPng = Buffer.concat([png.subarray(0, 33), Buffer.from([0, 0, 0, 0, 97, 99, 84, 76, 0, 0, 0, 0]), png.subarray(33)])
        await expect(normalizeRoomImage(animatedPng, 'image/png')).rejects.toThrow('Animated')
        const animatedWebp = Buffer.from('RIFF\u000c\u0000\u0000\u0000WEBPVP8X\u0001\u0000\u0000\u0000\u0002\u0000', 'binary')
        await expect(normalizeRoomImage(animatedWebp, 'image/webp')).rejects.toThrow('Animated')
    })
    it('rejects a valid PNG header claiming an excessive pixel count before decoding', async () => {
        const huge = Buffer.from(png)
        huge.writeUInt32BE(8001, 16)
        huge.writeUInt32BE(8001, 20)
        huge.writeUInt32BE(crc32(huge.subarray(12, 29)), 29)
        await expect(normalizeRoomImage(huge, 'image/png')).rejects.toThrow(/pixel limit/)
    })
    it('removes PNG text metadata containing location information', async () => {
        const body = Buffer.from('Comment\0GPSLatitude=33.5')
        const chunk = Buffer.alloc(body.length + 12)
        chunk.writeUInt32BE(body.length, 0)
        chunk.write('tEXt', 4)
        body.copy(chunk, 8)
        chunk.writeUInt32BE(crc32(chunk.subarray(4, 8 + body.length)), 8 + body.length)
        const tagged = Buffer.concat([png.subarray(0, 33), chunk, png.subarray(33)])
        expect(tagged.includes(Buffer.from('GPSLatitude'))).toBe(true)
        const output = await normalizeRoomImage(tagged, 'image/png')
        expect(output.bytes.includes(Buffer.from('GPSLatitude'))).toBe(false)
        expect(output.bytes.includes(Buffer.from('tEXt'))).toBe(false)
    })

    it('strips EXIF/GPS source metadata during JPEG re-encoding', async () => {
        const root = mkdtempSync(join(tmpdir(), 'room-image-exif-'))
        try {
            const jpeg = join(root, 'source.jpg')
            const converted = Bun.spawnSync(['/usr/bin/sips', '-z', '100', '200', '-s', 'format', 'jpeg', '-o', jpeg, resolve(import.meta.dir, '../../../web/public/pwa-192x192.png')])
            expect(converted.exitCode).toBe(0)
            const source = readFileSync(jpeg)
            const tiff = Buffer.alloc(56)
            tiff.write('II', 0); tiff.writeUInt16LE(42, 2); tiff.writeUInt32LE(8, 4)
            tiff.writeUInt16LE(2, 8)
            tiff.writeUInt16LE(0x0112, 10); tiff.writeUInt16LE(3, 12); tiff.writeUInt32LE(1, 14); tiff.writeUInt16LE(6, 18)
            tiff.writeUInt16LE(0x8825, 22); tiff.writeUInt16LE(4, 24); tiff.writeUInt32LE(1, 26); tiff.writeUInt32LE(38, 30)
            tiff.writeUInt16LE(1, 38); tiff.writeUInt16LE(1, 40); tiff.writeUInt16LE(2, 42); tiff.writeUInt32LE(2, 44); tiff.write('N', 48)
            const payload = Buffer.concat([Buffer.from('Exif\0\0'), tiff])
            const marker = Buffer.alloc(4); marker.writeUInt16BE(0xffe1, 0); marker.writeUInt16BE(payload.length + 2, 2)
            const tagged = Buffer.concat([source.subarray(0, 2), marker, payload, source.subarray(2)])
            expect(tagged.includes(Buffer.from('Exif'))).toBe(true)
            const normalized = await normalizeRoomImage(tagged, 'image/jpeg')
            expect(normalized.mimeType).toBe('image/jpeg')
            expect([normalized.width, normalized.height]).toEqual([100, 200])
            expect(normalized.bytes.includes(Buffer.from('Exif'))).toBe(false)
            expect(normalized.bytes.includes(Buffer.from('GPS'))).toBe(false)
            const decodedAgain = await normalizeRoomImage(normalized.bytes, 'image/jpeg')
            expect([decodedAgain.width, decodedAgain.height]).toEqual([100, 200])
        } finally { rmSync(root, { recursive: true, force: true }) }
    })
})
