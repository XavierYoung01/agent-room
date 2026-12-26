import { describe, expect, it } from 'bun:test'
import { Hono } from 'hono'
import { SignJWT } from 'jose'
import { Store } from '../../store'
import type { WebAppEnv } from '../middleware/auth'
import { createAuthMiddleware } from '../middleware/auth'
import { createRoomsRoutes } from './rooms'
import { requireKnownMentionHandles } from '../../rooms/mentions'

const secret = new TextEncoder().encode('owner-mention-test-secret')
const commandId = () => crypto.randomUUID()

async function headers(userId = 1) {
    const token = await new SignJWT({ uid: userId, ns: 'default' }).setProtectedHeader({ alg: 'HS256' }).setIssuedAt().setExpirationTime('1h').sign(secret)
    return { authorization: `Bearer ${token}`, 'content-type': 'application/json' }
}

function setup() {
    const store = new Store(':memory:')
    const app = new Hono<WebAppEnv>()
    app.use('/api/*', createAuthMiddleware(secret))
    app.route('/api', createRoomsRoutes(store, () => null))
    const room = store.rooms.createRoom('default', 1, { commandId: commandId(), name: 'Owner mentions', directory: '', arrangement: '' }).snapshot.room
    const other = store.rooms.createRoom('default', 1, { commandId: commandId(), name: 'Other', directory: '', arrangement: '' }).snapshot.room
    const post = (roomId: string, text: string) => store.rooms.postManagerMessage('default', roomId, { commandId: commandId(), text, recipientIds: [] }).event
    return { store, app, room, other, post }
}

describe('Room entry', () => {
    it('returns a bounded tail, earlier pages and live updates with separate cursors', async () => {
        const { store, app, room, other, post } = setup()
        try {
            const owner = await headers()
            const path = `/api/rooms/${room.id}/event-history`
            const read = (query: string) => app.request(path + query, { headers: owner })
            const first = post(room.id, 'earlier')
            post(other.id, 'elsewhere')
            const second = post(room.id, 'newer')
            const latest = post(room.id, 'latest')
            const response = await read('?limit=2')
            expect(response.status).toBe(200)
            expect(response.headers.get('cache-control')).toContain('no-store')
            expect(await response.json()).toEqual({ events: [second, latest], nextAfterSeq: latest.seq, nextBeforeSeq: second.seq })
            const update = post(room.id, 'arrived while paging')
            const older = await read(`?limit=2&beforeSeq=${second.seq}`)
            expect(await older.json()).toMatchObject({ events: [{ kind: 'room_created' }, first], nextBeforeSeq: null })
            const live = await app.request(`/api/rooms/${room.id}/events?afterSeq=${latest.seq}`, { headers: owner })
            expect(await live.json()).toEqual({ events: [update], nextAfterSeq: update.seq, hasMore: false })
            for (const query of ['?limit=201', '?beforeSeq=0', '?beforeSeq=1.5', '?afterSeq=1']) {
                expect((await read(query)).status).toBe(400)
            }
            expect((await app.request(path)).status).toBe(401)
            const foreign = await new SignJWT({ uid: 1, ns: 'other' }).setProtectedHeader({ alg: 'HS256' }).sign(secret)
            expect((await app.request(path, { headers: { authorization: `Bearer ${foreign}` } })).status).toBe(404)
            store.rooms.deleteRoom('default', room.id, 1, { commandId: commandId(), confirmation: room.name })
            expect((await app.request(path, { headers: await headers(2) })).status).toBe(404)
            expect((await read('')).status).toBe(200)
        } finally { store.close() }
    })

    it('includes only unread or starred owner previews on request, even outside the timeline', async () => {
        const { store, app, room, other, post } = setup()
        try {
            const starred = post(room.id, '@owner saved')
            const read = post(room.id, '@owner already read')
            const unseen = post(room.id, 'x'.repeat(900) + ' @房主 请确认')
            post(other.id, '@owner other')
            post(room.id, '@manager inline `@owner`')
            post(room.id, '@manager\n> @owner quoted')
            store.rooms.postHumanMessage('default', room.id, 1, { commandId: commandId(), text: '@owner me', recipientIds: [] })
            store.rooms.markOwnerMentionsRead('default', room.id, 1, [starred.id, read.id])
            store.rooms.setOwnerMessageStar('default', room.id, 1, starred.id, true)
            const path = `/api/rooms/${room.id}/message-reads?inbox=1`
            expect((await app.request(path, { headers: await headers(2) })).status).toBe(403)
            const response = await app.request(path, { headers: await headers() })
            expect(response.status).toBe(200)
            const body = await response.json() as { eventIds: string[]; inbox: { id: string; payload: { text: string } }[] }
            expect(body.eventIds.sort()).toEqual([starred.id, read.id].sort())
            expect(body.inbox.map(item => item.id)).toEqual([starred.id, unseen.id])
            expect(body.inbox[1]!.payload.text.length).toBeLessThan(900)
            expect(store.rooms.ownerMentionReads('default', room.id, 1)).not.toContain(unseen.id)
        } finally { store.close() }
    })
})

describe('@owner mention read state', () => {
    it('clears all existing mentions beyond the loaded window, persists the result, and stays in one room', async () => {
        const { store, app, room, other, post } = setup()
        const owner = await headers(1)
        const stranger = await headers(2)
        const mentions = Array.from({ length: 205 }, (_, i) => post(room.id, `@owner history ${i}`))
        const otherMention = post(other.id, '@owner other room')
        const plain = post(room.id, '@manager ordinary message')
        const human = store.rooms.postHumanMessage('default', room.id, 1, { commandId: commandId(), text: '@owner self', recipientIds: [] }).event
        expect((await app.request(`/api/rooms/${room.id}/owner-mention-reads/all`, { method: 'POST', headers: stranger })).status).toBe(403)
        expect((await app.request(`/api/rooms/${other.id}/owner-mention-reads`, { headers: owner })).status).toBe(200)
        const clear = () => app.request(`/api/rooms/${room.id}/owner-mention-reads/all`, { method: 'POST', headers: owner })
        expect(await (await clear()).json()).toEqual({ marked: 205 })
        const stored = (await (await app.request(`/api/rooms/${room.id}/owner-mention-reads`, { headers: owner })).json()) as { eventIds: string[] }
        expect(stored.eventIds).toHaveLength(205)
        expect(stored.eventIds).toContain(mentions[0]!.id)
        expect(stored.eventIds).toContain(mentions[204]!.id)
        expect(stored.eventIds).not.toContain(plain.id)
        expect(stored.eventIds).not.toContain(human.id)
        expect((await (await app.request(`/api/rooms/${other.id}/owner-mention-reads`, { headers: owner })).json()) as { eventIds: string[] }).toEqual({ eventIds: [] })
        expect(store.rooms.listEvents('default', room.id, 0, 500).events.some(event => event.id === mentions[0]!.id)).toBe(true)
        expect(await (await clear()).json()).toEqual({ marked: 0 })
        const fresh = post(room.id, '@owner after clearing')
        expect((await (await app.request(`/api/rooms/${room.id}/owner-mention-reads`, { headers: owner })).json() as { eventIds: string[] }).eventIds).not.toContain(fresh.id)
        expect(otherMention.id).toBeTruthy()
        store.close()
    })
    it('stores seen @owner mentions per owner, idempotently, and ignores anything else', async () => {
        const { store, app, room, other, post } = setup()
        const mention = post(room.id, '@owner please pick an option')
        const chinese = post(room.id, '@房主请确认发布')
        const plain = post(room.id, '@manager no owner mention here')
        const coded = post(room.id, '@manager The handle is `@owner`')
        const human = store.rooms.postHumanMessage('default', room.id, 1, { commandId: commandId(), text: '@owner note to self', recipientIds: [] }).event
        const elsewhere = post(other.id, '@owner in another room')
        const read = () => app.request(`/api/rooms/${room.id}/owner-mention-reads`, { headers: owner })
        const mark = (eventIds: string[]) => app.request(`/api/rooms/${room.id}/owner-mention-reads`, { method: 'POST', headers: owner, body: JSON.stringify({ eventIds }) })
        const owner = await headers(1)

        expect(await (await read()).json()).toEqual({ eventIds: [] })
        const first = await mark([mention.id, chinese.id, plain.id, coded.id, human.id, elsewhere.id])
        expect(first.status).toBe(200)
        // Only the two real @owner mentions from agents in this room are recorded.
        expect(await first.json()).toEqual({ marked: 2 })
        expect(((await (await read()).json()) as { eventIds: string[] }).eventIds.sort()).toEqual([mention.id, chinese.id].sort())
        expect(await (await mark([mention.id])).json()).toEqual({ marked: 0 })
        expect(((await (await read()).json()) as { eventIds: string[] }).eventIds).toHaveLength(2)
        store.close()
    })

    it('is owner-only and validates its input', async () => {
        const { store, app, room, post } = setup()
        const mention = post(room.id, '@owner check this')
        const stranger = await headers(2)
        expect((await app.request(`/api/rooms/${room.id}/owner-mention-reads`, { headers: stranger })).status).toBe(403)
        expect((await app.request(`/api/rooms/${room.id}/owner-mention-reads`, { method: 'POST', headers: stranger, body: JSON.stringify({ eventIds: [mention.id] }) })).status).toBe(403)
        expect((await app.request(`/api/rooms/${room.id}/owner-mention-reads`)).status).toBe(401)
        const owner = await headers(1)
        for (const body of [{ eventIds: [] }, { eventIds: ['not-a-uuid'] }, {}, { eventIds: Array.from({ length: 201 }, () => crypto.randomUUID()) }]) {
            expect((await app.request(`/api/rooms/${room.id}/owner-mention-reads`, { method: 'POST', headers: owner, body: JSON.stringify(body) })).status).toBe(400)
        }
        expect(store.rooms.ownerMentionReads('default', room.id, 1)).toEqual([])
        store.close()
    })
})

describe('@owner as a handle', () => {
    it('is accepted without the "not a room member" warning and never becomes a recipient', () => {
        const { store, room, post } = setup()
        const members = store.rooms.getSnapshot('default', room.id).members
        expect(requireKnownMentionHandles('@owner and @房主请看 please confirm', members)).toEqual([])
        expect(requireKnownMentionHandles('@nobody-here please confirm', members)).toHaveLength(1)
        const event = post(room.id, '@owner please confirm')
        expect(event.recipientIds).toEqual([])
        store.close()
    })

    it('tells delivered agents how to address the human owner', () => {
        const { store, room } = setup()
        const worker = store.rooms.addMember('default', room.id, 1, {
            commandId: commandId(), kind: 'worker', displayName: 'Claude', role: 'Worker', provider: 'claude',
            sessionId: null, machineId: 'web-terminal:tab-one', state: 'ready',
            capabilities: { message: 'inferred', interrupt: 'unavailable', resume: 'exact', takeover: 'exact' }
        }).member
        const delivery = store.rooms.postHumanMessage('default', room.id, 1, { commandId: commandId(), text: '@claude please review', recipientIds: [worker.id] }).deliveries[0]!
        expect(store.rooms.getDeliveryEnvelope(delivery.id).text).toContain('address the human owner as @owner')
        store.close()
    })
})

describe('Room incoming-message read state', () => {
    it('persists ordinary messages and mentions together without touching human messages or another Room', async () => {
        const { store, app, room, other, post } = setup()
        const owner = await headers(1)
        const ordinary = post(room.id, 'Ordinary message'), mention = post(room.id, '@owner decide [需处理]'), elsewhere = post(other.id, 'Other Room')
        const human = store.rooms.postHumanMessage('default', room.id, 1, { commandId: commandId(), text: 'My own message', recipientIds: [] }).event
        const mark = (eventIds: string[]) => app.request(`/api/rooms/${room.id}/message-reads`, { method: 'POST', headers: owner, body: JSON.stringify({ eventIds }) })
        expect(await (await mark([ordinary.id, ordinary.id, elsewhere.id, human.id])).json()).toEqual({ marked: 1 })
        expect(await (await mark([ordinary.id])).json()).toEqual({ marked: 0 })
        const read = () => app.request(`/api/rooms/${room.id}/message-reads`, { headers: owner })
        expect(await (await read()).json()).toEqual({ eventIds: [ordinary.id] })
        expect(store.rooms.ownerMentionReads('default', other.id, 1)).toEqual([])
        expect(await (await app.request(`/api/rooms/${room.id}/message-reads/all`, { method: 'POST', headers: owner })).json()).toEqual({ marked: 1 })
        expect(new Set(((await (await read()).json()) as {eventIds:string[]}).eventIds)).toEqual(new Set([ordinary.id, mention.id]))
        expect(store.rooms.listEvents('default', room.id, 0, 100).events.some(event => event.id === ordinary.id)).toBe(true)
        store.close()
    })
    it('rejects unauthorized, cross-namespace and oversized input', async () => {
        const { store, app, room, post } = setup()
        const event = post(room.id, 'Incoming'), stranger = await headers(2), owner = await headers(1)
        for (const suffix of ['', '/all']) {
            expect((await app.request(`/api/rooms/${room.id}/message-reads${suffix}`, { method: 'POST', headers: stranger, body: JSON.stringify({ eventIds: [event.id] }) })).status).toBe(403)
        }
        expect((await app.request(`/api/rooms/${room.id}/message-reads`, { headers: stranger })).status).toBe(403)
        const token = await new SignJWT({uid:1,ns:'wrong'}).setProtectedHeader({alg:'HS256'}).setExpirationTime('1h').sign(secret)
        expect((await app.request(`/api/rooms/${room.id}/message-reads`, {headers:{authorization:`Bearer ${token}`}})).status).toBe(404)
        for (const eventIds of [[], ['invalid'], Array.from({ length: 201 }, commandId)]) {
            expect((await app.request(`/api/rooms/${room.id}/message-reads`, { method: 'POST', headers: owner, body: JSON.stringify({eventIds}) })).status).toBe(400)
        }
        expect(store.rooms.ownerMentionReads('default', room.id, 1)).toEqual([])
        store.close()
    })
})

describe('room message stars', () => {
    it('stores the owner’s stars independently of read state and supports idempotent changes', async () => {
        const { app, store, room, other, post } = setup()
        const owner = await headers()
        const stranger = await headers(2)
        const first = post(room.id, '@owner first')
        const second = post(room.id, '@房主第二条')
        const human = store.rooms.postHumanMessage('default', room.id, 1, { commandId: commandId(), text: '@owner note to self', recipientIds: [] }).event
        const elsewhere = post(other.id, '@owner elsewhere')
        const path = `/api/rooms/${room.id}/message-stars`
        const read = (auth = owner) => app.request(path, { headers: auth })
        const set = (eventId: string, starred: boolean, auth = owner) => app.request(`${path}/${eventId}`, {
            method: 'PUT', headers: auth, body: JSON.stringify({ starred })
        })
        try {
            expect(await (await read()).json()).toEqual({ eventIds: [] })
            expect((await read(stranger)).status).toBe(403)
            expect((await set(first.id, true, stranger)).status).toBe(403)
            expect((await set(elsewhere.id, true)).status).toBe(422)
            expect((await set(human.id, true)).status).toBe(422)
            expect(await (await set(first.id, true)).json()).toEqual({ eventIds: [first.id] })
            expect(await (await set(second.id, true)).json()).toEqual({ eventIds: [second.id, first.id] })
            expect(await (await set(first.id, true)).json()).toEqual({ eventIds: [second.id, first.id] })
            expect(store.rooms.ownerMentionReads('default', room.id, 1)).toEqual([])
            expect(await (await app.request(`/api/rooms/${room.id}/message-reads/all`, { method: 'POST', headers: owner })).json()).toEqual({ marked: 2 })
            expect(await (await read()).json()).toEqual({ eventIds: [second.id, first.id] })
            expect(await (await set(first.id, false)).json()).toEqual({ eventIds: [second.id] })
            expect(await (await set(first.id, false)).json()).toEqual({ eventIds: [second.id] })
        } finally {
            store.close()
        }
    })
})
