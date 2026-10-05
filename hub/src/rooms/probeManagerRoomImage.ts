/** Disposable loopback Room MCP fixture. Never connects to the production Hub. */
import { createHash } from 'node:crypto'
import { chmodSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { Hono } from 'hono'
import type { WebAppEnv } from '../web/middleware/auth'
import { Store } from '../store'
import { installRoomImage } from './roomImages'
import { createRoomToolRoutes } from '../web/routes/roomTools'

const root = resolve(process.argv[2] ?? '')
const imagePath = resolve(process.argv[3] ?? '')
if (!root.startsWith('/private/var/folders/') && !root.startsWith('/var/folders/')) throw new Error('Probe needs a disposable macOS temp root')
if (!imagePath.startsWith(root + '/')) throw new Error('Fixture image must be under the disposable root')
if (process.env.AGENT_ROOM_MEDIA_ROOT !== join(root, 'media')) throw new Error('Probe media root mismatch')
const bytes = readFileSync(imagePath)
const store = new Store(join(root, 'fixture.db'))
const room = store.rooms.createRoom('probe', 1, { commandId: crypto.randomUUID(), name: 'Disposable image probe', directory: '', arrangement: '' }).snapshot.room
const manager = store.rooms.createManagerCredential('probe', room.id)
const image = store.rooms.reserveRoomImage('probe', room.id, 1, {
    mimeType: 'image/png', width: 450, height: 450, size: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'), originalName: 'visual-fixture.png'
})
installRoomImage(image, bytes)
store.rooms.finishRoomImage('probe', room.id, 1, image.id)
const event = store.rooms.postHumanMessage('probe', room.id, 1, {
    commandId: crypto.randomUUID(), text: 'Look at the attached image and report the colored cell location, color and white glyph. Use room_image to inspect the pixels.',
    imageIds: [image.id], recipientIds: []
}).event
const app = new Hono<WebAppEnv>()
app.route('/api', createRoomToolRoutes(store, () => null, join(root, 'artifacts')))
const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: app.fetch })
const state = join(root, 'fixture-state.json')
writeFileSync(state, JSON.stringify({ roomId: room.id, imageId: image.id, eventId: event.id,
    port: server.port, credential: manager.token }), { mode: 0o600, flag: 'wx' })
chmodSync(state, 0o600)
console.log(JSON.stringify({ ready: true, port: server.port, roomId: room.id, imageId: image.id, eventId: event.id }))
process.on('SIGTERM', () => { server.stop(); store.close(); process.exit(0) })
await new Promise(() => {})
