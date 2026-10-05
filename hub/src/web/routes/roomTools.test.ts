import { describe, expect, it } from 'bun:test'
import { Hono } from 'hono'
import { SignJWT } from 'jose'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../../store'
import type { WebAppEnv } from '../middleware/auth'
import { createAuthMiddleware } from '../middleware/auth'
import { createRoomToolRoutes } from './roomTools'
import { createRoomsRoutes } from './rooms'

const secret = new TextEncoder().encode('room-tools-secret')
const id = () => crypto.randomUUID()
const capabilities = { message: 'exact', interrupt: 'exact', resume: 'exact', takeover: 'exact' } as const

describe('room worker tools', () => {
    it('accepts exact Manager status syntax without a message or wake and rejects worker impersonation', async () => {
        const store = new Store(':memory:')
        const room = store.rooms.createRoom('default', 1, { commandId: id(), name: 'Status', directory: '', arrangement: '' }).snapshot.room
        const worker = store.rooms.addMember('default', room.id, 1, {
            commandId: id(), kind: 'worker', displayName: 'Reader', role: 'Read', provider: 'codex',
            machineId: 'web-terminal:reader-status', state: 'ready', capabilities
        }).member
        const human = store.rooms.postHumanMessage('default', room.id, 1, { commandId: id(),
            text: '@reader inspect', recipientIds: [worker.id] }).event
        const manager = store.rooms.createManagerCredential('default', room.id)
        const workerToken = store.rooms.createWorkerCredential('default', room.id, worker.id, 1)
        const wakes: string[] = [], broadcasts: unknown[] = []
        const app = new Hono<WebAppEnv>()
        app.use('/api/*', createAuthMiddleware(secret))
        app.route('/api', createRoomsRoutes(store, () => null))
        app.route('/api', createRoomToolRoutes(store, () => ({ broadcast: (value: unknown) => broadcasts.push(value) }) as never,
            '/tmp/unused', (_namespace, roomId) => wakes.push(roomId)))
        const command = { commandId: id(), recipientIds: [] as string[],
            text: `ROOM_STATUS_V1 ${JSON.stringify({ eventId: human.id, expectedVersion: 1, state: 'queued', reason: 'Assigned' })}` }
        const post = (credential: string, body = command) => app.request('/api/room-tools/post', {
            method: 'POST', headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' },
            body: JSON.stringify(body)
        })
        expect((await post(workerToken.token)).status).toBe(401)
        expect((await post(manager.token, { ...command, recipientIds: [worker.id] })).status).toBe(422)
        expect((await post(manager.token, { ...command, text: 'ROOM_STATUS_V1 maybe done' })).status).toBe(422)
        const accepted = await post(manager.token)
        expect(accepted.status).toBe(200)
        expect((await accepted.json() as { event: { kind: string }; deliveries: unknown[] }).event.kind).toBe('processing_updated')
        expect((await post(manager.token)).status).toBe(200)
        expect(broadcasts).toHaveLength(1)
        expect(wakes).toEqual([])
        const read = await app.request('/api/room-tools/read?afterSeq=0&limit=100', {
            headers: { authorization: `Bearer ${manager.token}` }
        })
        expect((await read.json() as { events: Array<{ kind: string }> }).events.some(event => event.kind === 'processing_updated')).toBe(true)
        const owner = await new SignJWT({ uid: 1, ns: 'default' }).setProtectedHeader({ alg: 'HS256' }).sign(secret)
        const stranger = await new SignJWT({ uid: 2, ns: 'default' }).setProtectedHeader({ alg: 'HS256' }).sign(secret)
        const path = `/api/rooms/${room.id}/processing/${human.id}`
        const next = { commandId: id(), eventId: human.id, expectedVersion: 2, state: 'processing', reason: 'Started' }
        const ownerPost = (jwt: string, body = next) => app.request(path, { method: 'POST',
            headers: { authorization: `Bearer ${jwt}`, 'content-type': 'application/json' }, body: JSON.stringify(body) })
        expect((await ownerPost(stranger)).status).toBe(403)
        expect((await ownerPost(owner, { ...next, eventId: id() })).status).toBe(400)
        expect((await ownerPost(owner)).status).toBe(201)
        expect((await ownerPost(owner)).status).toBe(200)
        expect((await ownerPost(owner, { ...next, commandId: id() })).status).toBe(409)
        store.close()
    })
    it('keeps the retired terminal question route unavailable even for the owner', async () => {
        const store = new Store(':memory:')
        const room = store.rooms.createRoom('default', 1, { commandId: id(), name: 'Choices', directory: '/tmp', arrangement: 'Review.' }).snapshot.room
        const worker = store.rooms.addMember('default', room.id, 1, {
            commandId: id(), kind: 'worker', displayName: 'Claude Worker', role: 'Choices', provider: 'claude',
            machineId: 'web-terminal:claude-tab', sessionId: null, state: 'ready', capabilities
        }).member
        store.rooms.bindClaudeSession(room.id, worker.id, { sessionId: 'claude-session', socket: 'web-terminal', paneId: '%1', controlEpoch: worker.controlEpoch })
        const question = store.rooms.registerClaudeQuestion(room.id, worker.id, 'claude-session', '%1', 'web-terminal', {
            toolUseId: 'toolu_takeover', question: 'Pick one color', options: ['Blue', 'Green'], expiresAt: Date.now() + 30_000
        })
        const app = new Hono<WebAppEnv>()
        app.use('/api/*', createAuthMiddleware(secret))
        app.route('/api', createRoomsRoutes(store, () => null))
        app.route('/api', createRoomToolRoutes(store, () => null, '/tmp/unused'))
        const owner = await new SignJWT({ uid: 1, ns: 'default' }).setProtectedHeader({ alg: 'HS256' }).sign(secret)
        const stranger = await new SignJWT({ uid: 2, ns: 'default' }).setProtectedHeader({ alg: 'HS256' }).sign(secret)
        const path = `/api/rooms/${room.id}/claude-questions`
        expect((await app.request(path, { headers: { authorization: `Bearer ${owner}` } })).status).toBe(404)
        expect((await app.request(path, { headers: { authorization: `Bearer ${stranger}` } })).status).toBe(404)
        const takeoverPath = `${path}/${question.question.requestId}/takeover`
        for (const jwt of [owner, stranger]) {
            expect((await app.request(takeoverPath, { method: 'POST', headers: { authorization: `Bearer ${jwt}` } })).status).toBe(404)
        }
        expect(store.rooms.consumeClaudeQuestion(room.id, worker.id, 'claude-session', '%1', 'web-terminal', question.question.requestId).state).toBe('pending')
        store.close()
    })

    it('accepts one Manager-only visible answer to an exact Claude requestId', async () => {
        const store = new Store(':memory:')
        const room = store.rooms.createRoom('default', 1, { commandId: id(), name: 'Choices', directory: '/tmp', arrangement: 'Review.' }).snapshot.room
        const worker = store.rooms.addMember('default', room.id, 1, {
            commandId: id(), kind: 'worker', displayName: 'Claude Worker', role: 'Choices', provider: 'claude',
            machineId: 'web-terminal:claude-tab', sessionId: null, state: 'ready', capabilities
        }).member
        store.rooms.bindClaudeSession(room.id, worker.id, { sessionId: 'claude-session', socket: 'web-terminal', paneId: '%1', controlEpoch: worker.controlEpoch })
        const question = store.rooms.registerClaudeQuestion(room.id, worker.id, 'claude-session', '%1', 'web-terminal', {
            toolUseId: 'toolu_choice', question: 'Choose a color', options: ['Blue', 'Green'], expiresAt: Date.now() + 30_000
        })
        store.rooms.consumeClaudeQuestion(room.id, worker.id, 'claude-session', '%1', 'web-terminal', question.question.requestId)
        const manager = store.rooms.createManagerCredential('default', room.id)
        const workerCredential = store.rooms.createWorkerCredential('default', room.id, worker.id, 1)
        const app = new Hono<WebAppEnv>()
        app.route('/api', createRoomToolRoutes(store, () => null, '/tmp/unused'))
        const body = { commandId: id(), requestId: question.question.requestId, answer: 'Blue' }
        const submit = (token: string) => app.request('/api/room-tools/answer-question', {
            method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body)
        })
        expect((await submit(workerCredential.token)).status).toBe(401)
        const accepted = await submit(manager.token)
        expect(accepted.status).toBe(200)
        const result = await accepted.json() as { event: { causeEventId: string; payload: { text: string } } }
        expect(result.event.causeEventId).toBe(question.event.id)
        expect(result.event.payload.text).toContain('@claude-worker')
        expect((await submit(manager.token)).status).toBe(409)
        expect(store.rooms.consumeClaudeQuestion(room.id, worker.id, 'claude-session', '%1', 'web-terminal', question.question.requestId)).toEqual({ state: 'consumed', answer: 'Blue' })
        const fallbackQuestion = store.rooms.registerClaudeQuestion(room.id, worker.id, 'claude-session', '%1', 'web-terminal', {
            toolUseId: 'toolu_fallback', question: 'Choose a shape', options: ['Circle', 'Square'], expiresAt: Date.now() + 30_000
        })
        store.rooms.consumeClaudeQuestion(room.id, worker.id, 'claude-session', '%1', 'web-terminal', fallbackQuestion.question.requestId)
        const legacyPost = (text: string) => app.request('/api/room-tools/post', {
            method: 'POST', headers: { authorization: `Bearer ${manager.token}`, 'content-type': 'application/json' },
            body: JSON.stringify({ commandId: id(), recipientIds: [worker.id], text })
        })
        expect((await legacyPost('@claude-worker /answer-question bad Square')).status).toBe(422)
        const fallback = await legacyPost(`@claude-worker /answer-question ${fallbackQuestion.question.requestId} Square`)
        expect(fallback.status).toBe(200)
        const fallbackBody = await fallback.json() as { event: { causeEventId: string }; deliveries: unknown[] }
        expect(fallbackBody.event.causeEventId).toBe(fallbackQuestion.event.id)
        expect(fallbackBody.deliveries).toEqual([])
        expect(store.rooms.consumeClaudeQuestion(room.id, worker.id, 'claude-session', '%1', 'web-terminal', fallbackQuestion.question.requestId)).toEqual({ state: 'consumed', answer: 'Square' })
        store.close()
    })

    it('uses a revocable scoped credential and derives worker identity server-side', async () => {
        const store = new Store(':memory:')
        const room = store.rooms.createRoom('default', 1, { commandId: id(), name: 'Room', directory: '', arrangement: 'Draft.' })
        const worker = store.rooms.addMember('default', room.snapshot.room.id, 1, {
            commandId: id(), kind: 'worker', displayName: 'Student', role: 'Draft', provider: 'codex', sessionId: 'codex-1', state: 'ready', capabilities
        }).member
        const reviewer = store.rooms.addMember('default', room.snapshot.room.id, 1, {
            commandId: id(), kind: 'worker', displayName: 'Reviewer', role: 'Review', provider: 'codex', sessionId: 'codex-2', state: 'ready', capabilities
        }).member
        const human = store.rooms.postHumanMessage('default', room.snapshot.room.id, 1, { commandId: id(), text: 'Begin.', recipientIds: [] })
        const current = store.rooms.getSnapshot('default', room.snapshot.room.id)
        const assignment = store.rooms.commitManagerDecision('default', room.snapshot.room.id, {
            sourceCursor: current.room.eventSeq, instructionRevision: current.room.arrangementRevision,
            actions: [{ type: 'dispatch', memberId: worker.id, instruction: 'Draft.', sourceEventIds: [human.event.id] }], reason: 'Assigned by role.'
        }, { model: 'fake', promptVersion: 'test', requestId: 'req', latencyMs: 1 }).events[0]!

        const app = new Hono<WebAppEnv>()
        const artifactRoot = mkdtempSync(join(tmpdir(), 'room-tool-artifacts-'))
        const broadcasts: unknown[] = []
        const wakes: string[] = []
        let deliveryWakes = 0
        app.use('/api/*', createAuthMiddleware(secret))
        app.route('/api', createRoomsRoutes(store, () => null, undefined, artifactRoot))
        app.route('/api', createRoomToolRoutes(store, () => ({ broadcast: (event: unknown) => broadcasts.push(event) }) as never, artifactRoot, (_namespace, roomId) => wakes.push(roomId), () => { deliveryWakes++ }, async () => [{
            machineId: null, activity: 'idle', activitySource: 'inferred', observedAt: 1234, lastActivityAt: null
        } as never]))
        const jwt = await new SignJWT({ uid: 1, ns: 'default' }).setProtectedHeader({ alg: 'HS256' }).sign(secret)
        const credentialResponse = await app.request(`/api/rooms/${room.snapshot.room.id}/members/${worker.id}/credential`, { method: 'POST', headers: { authorization: `Bearer ${jwt}` } })
        expect(credentialResponse.status).toBe(404) // Public arbitrary credential issuance is retired.
        const credential = store.rooms.createWorkerCredential('default', room.snapshot.room.id, worker.id, 1).token
        const workerHeaders = { authorization: `Bearer ${credential}`, 'content-type': 'application/json' }
        const hiddenDispatch = await app.request('/api/room-tools/post', { method: 'POST', headers: workerHeaders, body: JSON.stringify({
            commandId: id(), text: 'Hidden delivery.', recipientIds: [reviewer.id]
        }) })
        expect(hiddenDispatch.status).toBe(422)
        const post = await app.request('/api/room-tools/post', { method: 'POST', headers: workerHeaders, body: JSON.stringify({
            commandId: id(), text: '@reviewer Draft ready.', recipientIds: [reviewer.id], actor: { kind: 'human', id: 'forged' }
        }) })
        expect(post.status).toBe(200)
        expect((await post.json() as { event: { actor: { id: string; kind: string; displayName: string } } }).event.actor).toEqual({ id: worker.id, kind: 'worker', displayName: 'Student' })
        expect(broadcasts).toHaveLength(1)
        expect(wakes).toEqual([room.snapshot.room.id])
        expect(deliveryWakes).toBe(1)

        const managerCredential = store.rooms.createManagerCredential('default', room.snapshot.room.id).token
        const managerPost = await app.request('/api/room-tools/post', { method: 'POST', headers: {
            authorization: `Bearer ${managerCredential}`, 'content-type': 'application/json'
        }, body: JSON.stringify({ commandId: id(), text: 'Manager reply.', recipientIds: [] }) })
        expect(managerPost.status).toBe(200)
        expect((await managerPost.json() as { event: { actor: { kind: string } } }).event.actor.kind).toBe('manager')
        expect(wakes).toEqual([room.snapshot.room.id])
        const status = await app.request('/api/room-tools/status', { headers: { authorization: `Bearer ${managerCredential}` } })
        expect(status.status).toBe(200)
        const statusBody = await status.json() as { members: Array<{ memberId: string; source: string; state: string }> }
        expect(statusBody.members.find(member => member.memberId === worker.id)).toMatchObject({ source: 'inferred', state: 'offline' })

        const artifactResponse = await app.request('/api/room-tools/artifacts', { method: 'POST', headers: workerHeaders, body: JSON.stringify({
            commandId: id(), assignmentId: assignment.assignmentId, displayPath: 'proposal.md', originalPath: '/tmp/attached-project/proposal.md',
            mimeType: 'text/markdown', contentBase64: Buffer.from('# Proposal').toString('base64')
        }) })
        expect(artifactResponse.status).toBe(200)
        const artifact = (await artifactResponse.json() as { artifact: { id: string; contentHash: string; originalPath: string } }).artifact
        expect(artifact.contentHash).toHaveLength(64)
        expect(artifact.originalPath).toBe('/tmp/attached-project/proposal.md')
        const relativeArtifact = await app.request('/api/room-tools/artifacts', { method: 'POST', headers: workerHeaders, body: JSON.stringify({
            commandId: id(), displayPath: 'bad.md', originalPath: '../bad.md', mimeType: 'text/markdown',
            contentBase64: Buffer.from('bad').toString('base64')
        }) })
        expect(relativeArtifact.status).toBe(422)
        const unauthenticatedArtifact = await app.request('/api/room-tools/artifacts', { method: 'POST', headers: {
            authorization: 'Bearer room_wrong', 'content-type': 'application/json'
        }, body: JSON.stringify({ commandId: id(), displayPath: 'bad.md', originalPath: '/tmp/bad.md', mimeType: 'text/markdown',
            contentBase64: Buffer.from('bad').toString('base64') }) })
        expect(unauthenticatedArtifact.status).toBe(401)
        const download = await app.request(`/api/rooms/${room.snapshot.room.id}/artifacts/${artifact.id}`, { headers: { authorization: `Bearer ${jwt}` } })
        expect(download.status).toBe(200)
        expect(await download.text()).toBe('# Proposal')
        const unsafeUpload = await app.request('/api/room-tools/artifacts', { method: 'POST', headers: workerHeaders, body: JSON.stringify({
            commandId: id(), displayPath: 'report.html', originalPath: '/tmp/attached-project/report.html',
            mimeType: 'text/html', contentBase64: Buffer.from('<script>window.pwned=1</script>').toString('base64')
        }) })
        expect(unsafeUpload.status).toBe(200)
        const unsafeId = (await unsafeUpload.json() as { artifact: { id: string } }).artifact.id
        const unsafeDownload = await app.request(`/api/rooms/${room.snapshot.room.id}/artifacts/${unsafeId}`, {
            headers: { authorization: `Bearer ${jwt}` }
        })
        expect(unsafeDownload.headers.get('content-disposition')).toStartWith('attachment;')
        expect(unsafeDownload.headers.get('content-type')).toStartWith('application/octet-stream')
        expect(unsafeDownload.headers.get('content-security-policy')).toBe('sandbox')

        const completionBody = { commandId: id(), assignmentId: assignment.assignmentId, nativeTurnId: 'turn-1', status: 'completed', outcome: 'Drafted.', artifactIds: [artifact.id] }
        const complete = await app.request('/api/room-tools/complete', { method: 'POST', headers: workerHeaders, body: JSON.stringify(completionBody) })
        expect(complete.status).toBe(200)
        const completionEvent = (await complete.json() as { event: { kind: string } }).event
        expect(completionEvent.kind).toBe('completion_reported')
        expect(broadcasts).toHaveLength(5)
        expect(wakes).toEqual([room.snapshot.room.id, room.snapshot.room.id])
        const retry = await app.request('/api/room-tools/complete', { method: 'POST', headers: workerHeaders, body: JSON.stringify(completionBody) })
        expect((await retry.json() as { inserted: boolean }).inserted).toBe(false)
        const {nativeTurnId: _unused, ...unknownTurn} = completionBody
        const unknown = await app.request('/api/room-tools/complete', {method:'POST',headers:workerHeaders,
            body:JSON.stringify({...unknownTurn,commandId:id(),outcome:'Verified; details in worklog.'})})
        expect(unknown.status).toBe(200)
        expect((await unknown.json() as {event:{payload:{nativeTurnId:null}}}).event.payload.nativeTurnId).toBeNull()


        const denied = await app.request('/api/room-tools/read', { headers: { authorization: 'Bearer room_wrong' } })
        expect(denied.status).toBe(401)
        store.close()
        rmSync(artifactRoot, { recursive: true, force: true })
    })

    it('deduplicates reminder cycles under a room-scoped credential', async () => {
        const store = new Store(':memory:')
        const room = store.rooms.createRoom('default', 1, { commandId: id(), name: 'Room', directory: '/tmp/room', arrangement: 'Follow up.' })
        const app = new Hono<WebAppEnv>()
        app.use('/api/*', createAuthMiddleware(secret))
        app.route('/api', createRoomsRoutes(store, () => null))
        app.route('/api', createRoomToolRoutes(store, () => null, '/tmp/unused'))
        const jwt = await new SignJWT({ uid: 1, ns: 'default' }).setProtectedHeader({ alg: 'HS256' }).sign(secret)
        const credentialResponse = await app.request(`/api/rooms/${room.snapshot.room.id}/reminder-credential`, { method: 'POST', headers: { authorization: `Bearer ${jwt}` } })
        const credential = (await credentialResponse.json() as { token: string }).token
        const body = { commandId: id(), provider: 'reminder-queue', reminderId: 'follow-up', cycleId: '2026-09-25T08:00Z', text: 'Check the draft.' }
        const request = () => app.request('/api/room-reminders/events', { method: 'POST', headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' }, body: JSON.stringify(body) })
        expect((await request()).status).toBe(201)
        const retry = await request()
        expect(retry.status).toBe(200)
        expect((await retry.json() as { inserted: boolean }).inserted).toBe(false)
        expect(store.rooms.listEvents('default', room.snapshot.room.id, 0, 20).events.filter(event => event.kind === 'reminder_received')).toHaveLength(1)
        const otherRoom = store.rooms.createRoom('default', 1, { commandId: id(), name: 'Other Room', directory: '/tmp/other', arrangement: '' })
        const otherCredential = store.rooms.createReminderCredential('default', otherRoom.snapshot.room.id, 1)
        expect(() => store.rooms.receiveReminder(otherCredential.token, body)).toThrow('another room')
        expect(store.rooms.listEvents('default', otherRoom.snapshot.room.id, 0, 20).events.filter(event => event.kind === 'reminder_received')).toHaveLength(0)
        store.rooms.deleteRoom('default', room.snapshot.room.id, 1, { commandId: id(), confirmation: 'Room' })
        expect((await request()).status).toBe(409)
        expect(store.rooms.listEvents('default', room.snapshot.room.id, 0, 20).events.filter(event => event.kind === 'reminder_received')).toHaveLength(1)
        store.close()
    })
})
