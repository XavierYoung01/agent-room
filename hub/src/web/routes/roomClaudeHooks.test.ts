import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import { Store } from '../../store'
import { createRoomClaudeHookRoutes } from './roomClaudeHooks'

const paths: string[] = []
afterEach(() => { for (const path of paths.splice(0)) rmSync(path, { recursive: true, force: true }) })

describe('isolated Claude hook bridge', () => {
    it('binds only the enrolled Claude pane, reports native state, and creates one structured question', async () => {
        const store = new Store(':memory:')
        const room = store.rooms.createRoom('test', 1, { commandId: crypto.randomUUID(), name: 'Test', directory: '/tmp', arrangement: 'Test' }).snapshot.room
        const member = store.rooms.addMember('test', room.id, 1, {
            commandId: crypto.randomUUID(), kind: 'worker', displayName: 'Claude Worker', role: 'test', provider: 'claude',
            sessionId: null, machineId: 'web-terminal:tab-1', state: 'ready',
            capabilities: { message: 'exact', interrupt: 'unavailable', resume: 'exact', takeover: 'unavailable' }
        }).member
        const dir = mkdtempSync(join(tmpdir(), 'room-claude-route-')); paths.push(dir)
        const tokenFile = join(dir, 'token'); writeFileSync(tokenFile, 'local-secret\n', { mode: 0o600 })
        const app = new Hono()
        let wakes = 0
        app.route('/hooks', createRoomClaudeHookRoutes(store, tokenFile, () => null, () => { wakes++ }, undefined, async tab => tab === 'tab-1' ? '%3' : null))
        const identity = { roomId: room.id, memberId: member.id, sessionId: 'session-1', paneId: '%3', socket: 'web-terminal' }
        const request = (path: string, body: object, token = 'local-secret') => app.request(`/hooks${path}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-agent-room-token': token }, body: JSON.stringify(body) })

        expect((await request('/session-start', identity, 'wrong')).status).toBe(401)
        expect((await request('/session-start', { ...identity, paneId: '%4' })).status).toBe(403)
        expect((await request('/session-start', identity)).status).toBe(200)
        expect((await request('/context-only', identity, 'wrong')).status).toBe(401)
        expect((await request('/context-only', { ...identity, sessionId: 'wrong' })).status).toBe(403)
        const readOnlyContext = await request('/context-only', identity)
        expect(readOnlyContext.status).toBe(200)
        expect((await readOnlyContext.json() as { turnId?: string; roster: string[] }).turnId).toBeUndefined()
        const firstContext = await request('/context', identity)
        expect(firstContext.status).toBe(200)
        const turnId = (await firstContext.json() as { turnId: string }).turnId
        expect((await request('/waiter/ack', { ...identity, waiterId: crypto.randomUUID(),
            eventId: crypto.randomUUID(), turnId }, 'wrong')).status).toBe(401)
        expect((await request('/waiter/ack', { ...identity, waiterId: crypto.randomUUID(),
            eventId: crypto.randomUUID(), turnId })).status).toBe(409)
        expect((await request('/turn-end', { ...identity, turnId, outcome: 'rate_limit' }, 'wrong')).status).toBe(401)
        expect((await request('/turn-end', { ...identity, sessionId: 'wrong', turnId, outcome: 'rate_limit' })).status).toBe(403)
        expect(await (await request('/turn-end', { ...identity, turnId, outcome: 'rate_limit' })).json()).toEqual({ changed: true })
        expect(await (await request('/turn-end', { ...identity, turnId, outcome: 'rate_limit' })).json()).toEqual({ changed: false })
        expect(store.rooms.reachLimitStatuses('test', room.id)[0]?.phase).toBe('limited')
        const nextTurn = (await (await request('/context', identity)).json() as { turnId: string }).turnId
        expect(await (await request('/turn-end', { ...identity, turnId: nextTurn, outcome: 'success' })).json()).toEqual({ changed: true })
        expect(store.rooms.reachLimitStatuses('test', room.id)[0]?.phase).toBe('recovered')
        expect((await request('/state', { ...identity, state: 'waiting_approval' })).status).toBe(200)
        expect(store.rooms.claudeNativeStates(room.id).get(member.id)?.state).toBe('waiting_approval')
        const question = await request('/question', { ...identity, toolUseId: 'toolu_1', question: 'Pick one', options: ['A', 'B'] })
        expect(question.status).toBe(201)
        expect(wakes).toBe(1)
        const firstQuestion = await question.json() as { requestId: string; expiresAt: number; state: string }
        expect(firstQuestion.state).toBe('pending')
        expect(firstQuestion.expiresAt - Date.now()).toBeGreaterThan(85_000)
        expect(firstQuestion.expiresAt - Date.now()).toBeLessThanOrEqual(90_000)
        const requestId = firstQuestion.requestId
        expect((await request('/question', { ...identity, toolUseId: 'toolu_1', question: 'Pick one', options: ['A', 'B'] })).status).toBe(200)
        expect(wakes).toBe(1)
        const pending = await request('/question/consume', { ...identity, requestId })
        expect(((await pending.json()) as { state: string }).state).toBe('pending')
        const human = await request('/question', { ...identity, toolUseId: 'toolu_trust', question: 'Trust this directory?', options: ['Yes', 'No'] })
        expect(human.status).toBe(201)
        expect((await human.json() as { state: string }).state).toBe('expired')
        expect((await request('/question/consume', { ...identity, sessionId: 'wrong', requestId })).status).toBe(403)
        const nativeRequestId = crypto.randomUUID()
        const permission = await request('/permission/register', { ...identity, requestId: nativeRequestId,
            toolName: 'Bash', toolInput: { command: 'echo PRIVATE_HOOK_INPUT' }, cwd: '/tmp', expiresAt: Date.now() + 60_000 })
        expect(permission.status).toBe(201)
        expect((await permission.json() as { state: string }).state).toBe('pending')
        expect((await request('/permission/poll', { ...identity, requestId: nativeRequestId })).status).toBe(200)
        const duplicateNotice = await request('/attention', { ...identity, type: 'permission_prompt' })
        expect(await duplicateNotice.json()).toMatchObject({ inserted: false, coveredByNativePrompt: true })
        const fallback = await request('/permission/register', { ...identity, requestId: crypto.randomUUID(),
            toolName: 'Edit', toolInput: { file_path: '/tmp/secret', new_string: 'secret' }, cwd: '/tmp', expiresAt: Date.now() + 60_000 })
        expect((await fallback.json() as { state: string }).state).toBe('fallback')
        expect(JSON.stringify(store.rooms.listEvents('test', room.id, 0, 100))).not.toContain('PRIVATE_HOOK_INPUT')
        expect((await request('/state', { ...identity, state: 'offline' })).status).toBe(200)
        expect(store.rooms.claudeNativeStates(room.id).get(member.id)?.state).toBe('offline')
        store.close()
    })
})
