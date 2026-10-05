import { describe, expect, it } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import type { Database } from 'bun:sqlite'
import { Store } from '../store'
import { RoomAuthorizationError, RoomConflictError } from './errors'
import { HapiRoomDeliveryAdapter } from './hapiDeliveryAdapter'
import { RoomDeliveryDispatcher } from './dispatcher'
import { roomMemberStatuses } from './status'

const uuid = () => crypto.randomUUID()
const capabilities = { message: 'exact', interrupt: 'unavailable', resume: 'exact', takeover: 'unavailable' } as const

function fixture() {
    const store = new Store(':memory:')
    const room = store.rooms.createRoom('test', 1, { commandId: uuid(), name: 'Claude room', directory: '/tmp', arrangement: 'Work publicly.' }).snapshot.room
    store.rooms.attachManagerTerminal('test', room.id, 'web-terminal:manager-tab')
    const manager = store.rooms.createManagerCredential('test', room.id)
    const worker = store.rooms.addMember('test', room.id, 1, {
        commandId: uuid(), kind: 'worker', displayName: 'Claude Worker', role: 'Review', provider: 'claude',
        machineId: 'web-terminal:claude-tab', sessionId: null, state: 'ready', capabilities
    }).member
    const identity = { roomId: room.id, memberId: worker.id, sessionId: 'claude-session-a', paneId: '%7', socket: 'web-terminal' }
    store.rooms.bindClaudeSession(room.id, worker.id, { ...identity, controlEpoch: worker.controlEpoch })
    return { store, room, worker, manager, identity }
}

describe('bound Claude room channel', () => {
    it('archives a pending permission atomically, returns Claude to its menu, and never revives it', () => {
        const { store, room, worker, identity } = fixture()
        const requestId = uuid()
        store.rooms.registerClaudePermission(room.id, worker.id, identity.sessionId, identity.paneId, identity.socket,
            { requestId, toolName: 'Bash', toolInput: { command: 'echo private' }, cwd: '/tmp', expiresAt: Date.now() + 60_000 })
        expect(store.rooms.pollClaudePermission(room.id, worker.id, identity.sessionId, identity.paneId, identity.socket, requestId).state).toBe('pending')
        store.rooms.deleteRoom('test', room.id, 1, { commandId: uuid(), confirmation: room.name })
        expect(store.rooms.pollClaudePermission(room.id, worker.id, identity.sessionId, identity.paneId, identity.socket, requestId)).toEqual({ state: 'expired', decision: null })
        expect(() => store.rooms.listNativePrompts('test', room.id, 1)).toThrow(RoomConflictError)
        expect(() => store.rooms.nativePromptDetail('test', room.id, 1, requestId)).toThrow(RoomConflictError)
        expect(() => store.rooms.decideClaudePermission('test', room.id, 1, requestId, 'allow_once')).toThrow(RoomConflictError)
        expect(() => store.rooms.registerClaudePermission(room.id, worker.id, identity.sessionId, identity.paneId, identity.socket,
            { requestId: uuid(), toolName: 'Bash', toolInput: { command: 'echo new' }, cwd: '/tmp', expiresAt: Date.now() + 60_000 })).toThrow(RoomConflictError)
        store.rooms.restoreRoom('test', room.id, 1, uuid())
        const prompt = store.rooms.listNativePrompts('test', room.id, 1).find(item => item.requestId === requestId)
        expect(prompt?.state).toBe('expired')
        expect(() => store.rooms.decideClaudePermission('test', room.id, 1, requestId, 'allow_once')).toThrow(RoomConflictError)
        store.close()
    })
    it('keeps exact permission details owner-only and consumes one bound decision', () => {
        const { store, room, worker, identity } = fixture()
        const requestId = uuid(), expiresAt = Date.now() + 60_000
        const first = store.rooms.registerClaudePermission(room.id, worker.id, identity.sessionId, identity.paneId, identity.socket,
            { requestId, toolName: 'Bash', toolInput: { command: 'echo PRIVATE_APPROVAL_TOKEN' }, cwd: '/tmp', expiresAt })
        expect(first.inserted).toBe(true)
        expect(store.rooms.registerClaudePermission(room.id, worker.id, identity.sessionId, identity.paneId, identity.socket,
            { requestId, toolName: 'Bash', toolInput: { command: 'echo PRIVATE_APPROVAL_TOKEN' }, cwd: '/tmp', expiresAt }).inserted).toBe(false)
        expect(() => store.rooms.registerClaudePermission(room.id, worker.id, identity.sessionId, identity.paneId, identity.socket,
            { requestId, toolName: 'Bash', toolInput: { command: 'echo DIFFERENT' }, cwd: '/tmp', expiresAt })).toThrow(RoomConflictError)
        expect(JSON.stringify(first.event)).not.toContain('PRIVATE_APPROVAL_TOKEN')
        expect(store.rooms.listNativePrompts('test', room.id, 1)[0]?.requestId).toBe(requestId)
        expect(JSON.stringify(store.rooms.listNativePrompts('test', room.id, 1))).not.toContain('PRIVATE_APPROVAL_TOKEN')
        expect(() => store.rooms.nativePromptDetail('test', room.id, 2, requestId)).toThrow(RoomAuthorizationError)
        expect(store.rooms.nativePromptDetail('test', room.id, 1, requestId).detail).toMatchObject({ toolInput: { command: 'echo PRIVATE_APPROVAL_TOKEN' } })
        expect(() => store.rooms.decideClaudePermission('test', room.id, 2, requestId, 'allow_once')).toThrow(RoomAuthorizationError)
        expect(() => store.rooms.decideClaudePermission('test', room.id, 1, requestId, 'allow_once')).toThrow(RoomConflictError)
        expect(store.rooms.pollClaudePermission(room.id, worker.id, identity.sessionId, identity.paneId, identity.socket, requestId)).toEqual({ state: 'pending', decision: null })
        const decided = store.rooms.decideClaudePermission('test', room.id, 1, requestId, 'allow_once')
        expect(JSON.stringify(decided.event)).not.toContain('PRIVATE_APPROVAL_TOKEN')
        expect(store.rooms.pollClaudePermission(room.id, worker.id, identity.sessionId, identity.paneId, identity.socket, requestId)).toEqual({ state: 'consumed', decision: 'allow_once' })
        expect(store.rooms.pollClaudePermission(room.id, worker.id, identity.sessionId, identity.paneId, identity.socket, requestId)).toEqual({ state: 'consumed', decision: null })
        expect(() => store.rooms.decideClaudePermission('test', room.id, 1, requestId, 'deny')).toThrow(RoomConflictError)
        store.close()
    })

    it('rejects a permission after its control epoch changes', () => {
        const { store, room, worker, identity } = fixture()
        const requestId = uuid()
        store.rooms.registerClaudePermission(room.id, worker.id, identity.sessionId, identity.paneId, identity.socket,
            { requestId, toolName: 'Write', toolInput: { file_path: '/tmp/private' }, cwd: '/tmp', expiresAt: Date.now() + 60_000 })
        store.rooms.pollClaudePermission(room.id, worker.id, identity.sessionId, identity.paneId, identity.socket, requestId)
        store.rooms.controlMember('test', room.id, worker.id, 1,
            { commandId: uuid(), expectedControlEpoch: worker.controlEpoch, action: 'hold' })
        expect(() => store.rooms.decideClaudePermission('test', room.id, 1, requestId, 'allow_once')).toThrow(RoomConflictError)
        store.close()
    })
    it('returns a pending permission to the terminal once and rejects a stale or duplicate takeover', () => {
        const { store, room, worker, identity } = fixture()
        const requestId = uuid()
        store.rooms.registerClaudePermission(room.id, worker.id, identity.sessionId, identity.paneId, identity.socket,
            { requestId, toolName: 'Bash', toolInput: { command: 'echo PRIVATE' }, cwd: '/tmp', expiresAt: Date.now() + 20_000 })
        expect(() => store.rooms.handClaudePermissionToTerminal('test', room.id, 2, requestId)).toThrow(RoomAuthorizationError)
        expect(() => store.rooms.handClaudePermissionToTerminal('test', room.id, 1, requestId)).toThrow(RoomConflictError)
        store.rooms.pollClaudePermission(room.id, worker.id, identity.sessionId, identity.paneId, identity.socket, requestId)
        const result = store.rooms.handClaudePermissionToTerminal('test', room.id, 1, requestId)
        expect(result.prompt.state).toBe('terminal_takeover')
        expect(JSON.stringify(result.event)).not.toContain('PRIVATE')
        expect(store.rooms.pollClaudePermission(room.id, worker.id, identity.sessionId, identity.paneId, identity.socket, requestId))
            .toEqual({ state: 'terminal_takeover', decision: null })
        expect(() => store.rooms.handClaudePermissionToTerminal('test', room.id, 1, requestId)).toThrow(RoomConflictError)
        expect(() => store.rooms.decideClaudePermission('test', room.id, 1, requestId, 'allow_once')).toThrow(RoomConflictError)
        const staleId = uuid()
        store.rooms.registerClaudePermission(room.id, worker.id, identity.sessionId, identity.paneId, identity.socket,
            { requestId: staleId, toolName: 'Read', toolInput: { file_path: '/tmp/file' }, cwd: '/tmp', expiresAt: Date.now() + 20_000 })
        store.rooms.pollClaudePermission(room.id, worker.id, identity.sessionId, identity.paneId, identity.socket, staleId)
        store.rooms.bindClaudeSession(room.id, worker.id, { ...identity, sessionId: 'new-session', controlEpoch: worker.controlEpoch })
        expect(() => store.rooms.handClaudePermissionToTerminal('test', room.id, 1, staleId)).toThrow(RoomConflictError)
        const expiredId = uuid()
        store.rooms.registerClaudePermission(room.id, worker.id, 'new-session', identity.paneId, identity.socket,
            { requestId: expiredId, toolName: 'Read', toolInput: { file_path: '/tmp/file' }, cwd: '/tmp', expiresAt: Date.now() - 1 })
        expect(() => store.rooms.handClaudePermissionToTerminal('test', room.id, 1, expiredId)).toThrow(RoomConflictError)
        store.close()
    })
    it('shows a bound native wait state to Manager and reverts to inference after control changes', () => {
        const { store, room, worker, identity } = fixture()
        const inventory = [{ machineId: worker.machineId, activity: 'idle', observedAt: Date.now(), lastActivityAt: null }] as never
        store.rooms.setClaudeNativeState(room.id, worker.id, identity.sessionId, identity.paneId, identity.socket, 'waiting_user')
        const snapshot = store.rooms.getSnapshot('test', room.id)
        const native = roomMemberStatuses(snapshot, inventory, store.rooms.claudeNativeStates(room.id))
        expect(native.members.find(member => member.memberId === worker.id)).toMatchObject({ state: 'waiting_user', source: 'native' })
        store.rooms.controlMember('test', room.id, worker.id, 1, { commandId: uuid(), expectedControlEpoch: worker.controlEpoch, action: 'hold' })
        const changed = roomMemberStatuses(store.rooms.getSnapshot('test', room.id), inventory, store.rooms.claudeNativeStates(room.id))
        expect(changed.members.find(member => member.memberId === worker.id)).toMatchObject({ state: 'quiet', source: 'inferred' })
        store.close()
    })

    it('keeps an exact session/pane/control binding and peeks without consuming unread events', () => {
        const { store, room, worker, identity } = fixture()
        store.rooms.postHumanMessage('test', room.id, 1, { commandId: uuid(), text: '@claude-worker Please inspect.', recipientIds: [worker.id] })
        const first = store.rooms.claudeNativeContext(room.id, worker.id, identity.sessionId, identity.paneId, identity.socket)
        const second = store.rooms.claudeNativeContext(room.id, worker.id, identity.sessionId, identity.paneId, identity.socket)
        expect(first.unread).toEqual(second.unread)
        expect(first.unread.at(-1)?.id).toBeTruthy()
        expect(first.roster).toContain('@claude-worker (worker, ready)')
        expect(() => store.rooms.claudeNativeContext(room.id, worker.id, identity.sessionId, '%8', identity.socket)).toThrow(RoomAuthorizationError)
        store.rooms.bindClaudeSession(room.id, worker.id, { ...identity, sessionId: 'claude-session-b', controlEpoch: worker.controlEpoch })
        expect(() => store.rooms.claudeNativeContext(room.id, worker.id, identity.sessionId, identity.paneId, identity.socket)).toThrow(RoomAuthorizationError)
        store.rooms.controlMember('test', room.id, worker.id, 1, { commandId: uuid(), expectedControlEpoch: worker.controlEpoch, action: 'hold' })
        expect(() => store.rooms.claudeNativeContext(room.id, worker.id, 'claude-session-b', identity.paneId, identity.socket)).toThrow(RoomAuthorizationError)
        store.close()
    })

    it('clears a removed coworker binding and expires its pending native question', () => {
        const { store, room, worker, manager, identity } = fixture()
        const pending = store.rooms.registerClaudeQuestion(room.id, worker.id, identity.sessionId, identity.paneId, identity.socket, {
            toolUseId: 'toolu_removed', question: 'Choose a color', options: ['Blue', 'Green'], expiresAt: Date.now() + 60_000
        })
        store.rooms.setClaudeNativeState(room.id, worker.id, identity.sessionId, identity.paneId, identity.socket, 'waiting_approval')
        expect(store.rooms.claudeNativeStates(room.id).has(worker.id)).toBe(true)

        store.rooms.removeMember('test', room.id, worker.id, 1, { commandId: uuid() })

        expect(store.rooms.claudeNativeStates(room.id).has(worker.id)).toBe(false)
        expect(store.rooms.listClaudeQuestions('test', room.id, 1)).toHaveLength(0)
        expect(() => store.rooms.answerClaudeQuestion(manager.token, {
            requestId: pending.question.requestId, answer: 'Blue', commandId: uuid()
        })).toThrow(RoomConflictError)
        expect(() => store.rooms.consumeClaudeQuestion(room.id, worker.id, identity.sessionId, identity.paneId, identity.socket, pending.question.requestId)).toThrow(RoomAuthorizationError)
        store.close()
    })

    it('posts a public question and cited Manager reply, accepts one exact answer, and never queues a duplicate terminal delivery', () => {
        const { store, room, worker, manager, identity } = fixture()
        const question = store.rooms.registerClaudeQuestion(room.id, worker.id, identity.sessionId, identity.paneId, identity.socket, {
            toolUseId: 'toolu_abc', question: 'Choose a color', options: ['Blue', 'Green'], expiresAt: Date.now() + 60_000
        })
        expect(question.inserted).toBe(true)
        expect(question.event.recipientIds).toEqual([room.managerMemberId])
        expect(String(question.event.payload.text)).toContain(question.question.requestId)
        expect(store.rooms.registerClaudeQuestion(room.id, worker.id, identity.sessionId, identity.paneId, identity.socket, {
            toolUseId: 'toolu_abc', question: 'Choose a color', options: ['Blue', 'Green'], expiresAt: Date.now() + 60_000
        }).inserted).toBe(false)
        expect(() => store.rooms.answerClaudeQuestion(manager.token, { requestId: question.question.requestId, answer: 'Red', commandId: uuid() })).toThrow()
        expect(store.rooms.consumeClaudeQuestion(room.id, worker.id, identity.sessionId, identity.paneId, identity.socket, question.question.requestId)).toEqual({ state: 'pending', answer: null })
        const reply = store.rooms.answerClaudeQuestion(manager.token, { requestId: question.question.requestId, answer: 'Blue', commandId: uuid() })
        expect(reply.event.recipientIds).toEqual([worker.id])
        expect(reply.event.causeEventId).toBe(question.event.id)
        expect(reply.event.payload.replyToEventId).toBe(question.event.id)
        expect(reply.event.payload.text).toContain('@claude-worker')
        expect(store.rooms.getSnapshot('test', room.id).pendingDeliveries).toHaveLength(0)
        expect(store.rooms.consumeClaudeQuestion(room.id, worker.id, identity.sessionId, identity.paneId, identity.socket, question.question.requestId)).toEqual({ state: 'consumed', answer: 'Blue' })
        expect(store.rooms.consumeClaudeQuestion(room.id, worker.id, identity.sessionId, identity.paneId, identity.socket, question.question.requestId)).toEqual({ state: 'consumed', answer: null })
        expect(() => store.rooms.answerClaudeQuestion(manager.token, { requestId: question.question.requestId, answer: 'Green', commandId: uuid() })).toThrow(RoomConflictError)
        store.close()
    })

    it('expires pending and late answers; a new Claude session cannot consume the old request', () => {
        const { store, room, worker, manager, identity } = fixture()
        const expired = store.rooms.registerClaudeQuestion(room.id, worker.id, identity.sessionId, identity.paneId, identity.socket, {
            toolUseId: 'toolu_old', question: 'Old?', options: ['Yes', 'No'], expiresAt: Date.now() - 1
        })
        expect(store.rooms.consumeClaudeQuestion(room.id, worker.id, identity.sessionId, identity.paneId, identity.socket, expired.question.requestId)).toEqual({ state: 'expired', answer: null })
        expect(() => store.rooms.answerClaudeQuestion(manager.token, { requestId: expired.question.requestId, answer: 'Yes', commandId: uuid() })).toThrow(RoomConflictError)
        const current = store.rooms.registerClaudeQuestion(room.id, worker.id, identity.sessionId, identity.paneId, identity.socket, {
            toolUseId: 'toolu_new', question: 'New?', options: ['A', 'B'], expiresAt: Date.now() + 60_000
        })
        expect(() => store.rooms.answerClaudeQuestion(manager.token, { requestId: current.question.requestId, answer: 'A', commandId: uuid() })).toThrow(RoomConflictError)
        store.rooms.consumeClaudeQuestion(room.id, worker.id, identity.sessionId, identity.paneId, identity.socket, current.question.requestId)
        expect(store.rooms.expireClaudeQuestions(current.question.expiresAt + 1)).toBeGreaterThanOrEqual(1)
        expect(() => store.rooms.answerClaudeQuestion(manager.token, { requestId: current.question.requestId, answer: 'A', commandId: uuid() })).toThrow(RoomConflictError)
        expect(store.rooms.consumeClaudeQuestion(room.id, worker.id, identity.sessionId, identity.paneId, identity.socket, current.question.requestId)).toEqual({ state: 'expired', answer: null })
        store.rooms.bindClaudeSession(room.id, worker.id, { ...identity, sessionId: 'replaced-session', controlEpoch: worker.controlEpoch })
        expect(() => store.rooms.answerClaudeQuestion(manager.token, { requestId: current.question.requestId, answer: 'A', commandId: uuid() })).toThrow(RoomConflictError)
        expect(() => store.rooms.consumeClaudeQuestion(room.id, worker.id, identity.sessionId, identity.paneId, identity.socket, current.question.requestId)).toThrow(RoomAuthorizationError)
        store.close()
    })

    it('returns permission, payment, and irreversible choices immediately to the native menu', () => {
        const { store, room, worker, manager, identity } = fixture()
        for (const [index, question] of ['Trust this directory?', 'Pay for more quota?', '删除生产数据吗？', 'Make this change?'].entries()) {
            const pending = store.rooms.registerClaudeQuestion(room.id, worker.id, identity.sessionId, identity.paneId, identity.socket, {
                toolUseId: `toolu_sensitive_${index}`, question, options: ['Yes', 'No'], expiresAt: Date.now() + 60_000
            })
            expect(pending.event.payload.humanOnly).toBe(true)
            expect(pending.question.state).toBe('expired')
            expect(store.rooms.consumeClaudeQuestion(room.id, worker.id, identity.sessionId, identity.paneId, identity.socket, pending.question.requestId)).toEqual({ state: 'expired', answer: null })
            expect(() => store.rooms.answerClaudeQuestion(manager.token, { requestId: pending.question.requestId, answer: 'Yes', commandId: uuid() })).toThrow(RoomConflictError)
        }
        const safe = store.rooms.registerClaudeQuestion(room.id, worker.id, identity.sessionId, identity.paneId, identity.socket, {
            toolUseId: 'toolu_payload', question: 'Choose a payload format', options: ['JSON', 'Text'], expiresAt: Date.now() + 60_000
        })
        expect(safe.event.payload.humanOnly).toBe(false)
        expect(safe.question.state).toBe('pending')
        store.close()
    })

    it('lets the owner take over a pending question, releases the hook, and rejects a late Manager answer', () => {
        const { store, room, worker, manager, identity } = fixture()
        const pending = store.rooms.registerClaudeQuestion(room.id, worker.id, identity.sessionId, identity.paneId, identity.socket, {
            toolUseId: 'toolu_takeover', question: 'Choose a color', options: ['Blue', 'Green'], expiresAt: Date.now() + 60_000
        })
        expect(store.rooms.listClaudeQuestions('test', room.id, 1)).toHaveLength(1)
        expect(() => store.rooms.handClaudeQuestionToHuman('test', room.id, 2, pending.question.requestId)).toThrow(RoomAuthorizationError)
        const takeover = store.rooms.handClaudeQuestionToHuman('test', room.id, 1, pending.question.requestId)
        expect(takeover.question.state).toBe('expired')
        expect(takeover.event.causeEventId).toBe(pending.event.id)
        expect(store.rooms.listClaudeQuestions('test', room.id, 1)).toHaveLength(0)
        expect(store.rooms.consumeClaudeQuestion(room.id, worker.id, identity.sessionId, identity.paneId, identity.socket, pending.question.requestId)).toEqual({ state: 'expired', answer: null })
        expect(() => store.rooms.answerClaudeQuestion(manager.token, { requestId: pending.question.requestId, answer: 'Blue', commandId: uuid() })).toThrow(RoomConflictError)
        expect(() => store.rooms.handClaudeQuestionToHuman('test', room.id, 1, pending.question.requestId)).toThrow(RoomConflictError)
        store.close()
    })

    it('posts one visible human-attention notice per native notification window', () => {
        const { store, room, worker, identity } = fixture()
        const first = store.rooms.reportClaudeAttention(room.id, worker.id, identity.sessionId, identity.paneId, identity.socket, 'permission_prompt')
        const duplicate = store.rooms.reportClaudeAttention(room.id, worker.id, identity.sessionId, identity.paneId, identity.socket, 'permission_prompt')
        expect(first.inserted).toBe(true)
        expect(duplicate.inserted).toBe(false)
        expect(first.event.id).toBe(duplicate.event.id)
        expect(first.event.recipientIds).toEqual([room.managerMemberId])
        expect(first.event.payload.text).toContain('No option or permission has been selected automatically')
        expect(store.rooms.claudeNativeStates(room.id).get(worker.id)?.state).toBe('waiting_approval')
        store.close()
    })

    it('replaces old waiters, accepts one opaque wake, and falls back after timeout or lost heartbeat', async () => {
        const { store, room, worker, identity } = fixture()
        const firstId = uuid(), secondId = uuid()
        store.rooms.registerClaudeWaiter(room.id, worker.id, identity.sessionId, identity.paneId, identity.socket, firstId)
        store.rooms.registerClaudeWaiter(room.id, worker.id, identity.sessionId, identity.paneId, identity.socket, secondId)
        expect(store.rooms.pollClaudeWaiter(room.id, worker.id, identity.sessionId, identity.paneId, identity.socket, firstId).state).toBe('replaced')
        const event = store.rooms.postHumanMessage('test', room.id, 1, { commandId: uuid(), text: '@claude-worker Inspect this.', recipientIds: [worker.id] })
        const delivery = store.rooms.claimNextDelivery()!
        let tmuxSends = 0
        const adapter = new HapiRoomDeliveryAdapter(store.rooms, () => null, async () => { tmuxSends++; return { receipt: 'tmux' } })
        const response = adapter.send(delivery)
        await Bun.sleep(35)
        const wake = store.rooms.pollClaudeWaiter(room.id, worker.id, identity.sessionId, identity.paneId, identity.socket, secondId)
        expect(wake).toMatchObject({ state: 'wake', eventId: event.event.id })
        expect(wake.turnId).toMatch(/^[0-9a-f-]{36}$/)
        expect(store.rooms.pollClaudeWaiter(room.id, worker.id, identity.sessionId, identity.paneId, identity.socket, secondId).turnId).toBe(wake.turnId)
        expect(store.rooms.claudeWakeAcknowledged(worker.id, secondId, event.event.id)).toBe(false)
        expect(store.rooms.acknowledgeClaudeWake(room.id, worker.id, identity.sessionId, identity.paneId,
            identity.socket, secondId, event.event.id, wake.turnId!)).toBe(true)
        expect((await response).status).toBe('unknown')
        expect(store.rooms.getDeliveryById(delivery.id)?.state).toBe('sending')
        expect(store.rooms.finishClaudeReachTurn(room.id, worker.id, identity.sessionId, identity.paneId,
            identity.socket, wake.turnId!, 'success')).toBe(true)
        expect(store.rooms.getDeliveryById(delivery.id)?.state).toBe('accepted')
        expect(tmuxSends).toBe(0)
        expect(store.rooms.pollClaudeWaiter(room.id, worker.id, identity.sessionId, identity.paneId, identity.socket, firstId).state).toBe('replaced')

        store.rooms.registerClaudeWaiter(room.id, worker.id, identity.sessionId, identity.paneId, identity.socket, uuid(), -1)
        const next = store.rooms.postHumanMessage('test', room.id, 1, { commandId: uuid(), text: '@claude-worker Second.', recipientIds: [worker.id] })
        const secondDelivery = store.rooms.claimNextDelivery()!
        expect(secondDelivery.eventId).toBe(next.event.id)
        expect((await adapter.send(secondDelivery)).status).toBe('accepted')
        expect(tmuxSends).toBe(1)
        store.close()
    })

    it('does not lose a delivery queued between Stop and waiter registration', async () => {
        const { store, room, worker, identity } = fixture()
        const posted = store.rooms.postHumanMessage('test', room.id, 1, { commandId: uuid(), text: '@claude-worker Race event.', recipientIds: [worker.id] })
        const waiterId = uuid()
        store.rooms.registerClaudeWaiter(room.id, worker.id, identity.sessionId, identity.paneId, identity.socket, waiterId)
        let fallback = 0
        const adapter = new HapiRoomDeliveryAdapter(store.rooms, () => null, async () => { fallback++; return { receipt: 'tmux' } })
        const dispatch = new RoomDeliveryDispatcher(store.rooms, adapter).dispatchOne()
        await Bun.sleep(30)
        const wake = store.rooms.pollClaudeWaiter(room.id, worker.id, identity.sessionId, identity.paneId, identity.socket, waiterId)
        expect(wake).toMatchObject({ state: 'wake', eventId: posted.event.id })
        expect(wake.turnId).toMatch(/^[0-9a-f-]{36}$/)
        expect(store.rooms.acknowledgeClaudeWake(room.id, worker.id, identity.sessionId, identity.paneId,
            identity.socket, waiterId, posted.event.id, wake.turnId!)).toBe(true)
        expect((await dispatch)?.state).toBe('unknown')
        expect(store.rooms.finishClaudeReachTurn(room.id, worker.id, identity.sessionId, identity.paneId,
            identity.socket, wake.turnId!, 'success')).toBe(true)
        expect(store.rooms.getDeliveryById(posted.deliveries[0]!.id)?.state).toBe('accepted')
        expect(fallback).toBe(0)
        store.rooms.setClaudeNativeState(room.id, worker.id, identity.sessionId, identity.paneId, identity.socket, 'offline')
        expect(store.rooms.pollClaudeWaiter(room.id, worker.id, identity.sessionId, identity.paneId, identity.socket, waiterId).state).toBe('replaced')
        store.close()
    })

    it('keeps a polled wake unknown without a durable CLI acknowledgement and never pastes a duplicate', async () => {
        const { store, room, worker, identity } = fixture()
        const waiterId = uuid()
        store.rooms.registerClaudeWaiter(room.id, worker.id, identity.sessionId, identity.paneId, identity.socket, waiterId)
        store.rooms.postHumanMessage('test', room.id, 1,
            { commandId: uuid(), text: '@claude-worker Uncertain wake.', recipientIds: [worker.id] })
        const delivery = store.rooms.claimNextDelivery()!
        let terminalSends = 0
        const adapter = new HapiRoomDeliveryAdapter(store.rooms, () => null,
            async () => { terminalSends++; return { receipt: 'terminal' } })
        const pending = adapter.send(delivery)
        await Bun.sleep(30)
        const wake = store.rooms.pollClaudeWaiter(room.id, worker.id, identity.sessionId,
            identity.paneId, identity.socket, waiterId)
        expect(wake.state).toBe('wake')
        expect(store.rooms.acknowledgeClaudeWake(room.id, worker.id, identity.sessionId,
            identity.paneId, identity.socket, waiterId, uuid(), wake.turnId!)).toBe(false)
        expect((await pending).status).toBe('unknown')
        expect(terminalSends).toBe(0)
        store.close()
    })

    it('does not mark an ACKed wake accepted until the bound native turn ends, including after a lost ACK response', async () => {
        const { store, room, worker, identity } = fixture()
        const waiterId = uuid()
        store.rooms.registerClaudeWaiter(room.id, worker.id, identity.sessionId, identity.paneId, identity.socket, waiterId)
        const posted = store.rooms.postHumanMessage('test', room.id, 1,
            { commandId: uuid(), text: '@claude-worker ACK response lost.', recipientIds: [worker.id] })
        let terminalSends = 0
        const adapter = new HapiRoomDeliveryAdapter(store.rooms, () => null,
            async () => { terminalSends++; return { receipt: 'terminal' } })
        const dispatch = new RoomDeliveryDispatcher(store.rooms, adapter).dispatchOne()
        await Bun.sleep(30)
        const wake = store.rooms.pollClaudeWaiter(room.id, worker.id, identity.sessionId,
            identity.paneId, identity.socket, waiterId)
        expect(wake.state).toBe('wake')
        expect(store.rooms.acknowledgeClaudeWake(room.id, worker.id, identity.sessionId,
            identity.paneId, identity.socket, waiterId, posted.event.id, wake.turnId!)).toBe(true)
        // The hook's HTTP response is discarded after Hub commits the ACK.
        expect((await dispatch)?.state).toBe('unknown')
        expect(store.rooms.getDeliveryById(posted.deliveries[0]!.id)?.state).toBe('unknown')
        const db = (store as unknown as { db: Database }).db
        const row = () => ({ delivery: db.query(`SELECT id,event_id,member_id,control_epoch,state,attempt_count,
            native_receipt,uncertainty_reason FROM room_deliveries WHERE id=?`).get(posted.deliveries[0]!.id),
            wake: db.query(`SELECT member_id,claude_session_id,control_epoch,wake_event_id,wake_turn_id,
                wake_ack_at FROM room_claude_bindings WHERE member_id=?`).get(worker.id) })
        const afterAck = row()
        expect(await new RoomDeliveryDispatcher(store.rooms, adapter).dispatchOne()).toBeNull()
        expect(terminalSends).toBe(0)
        expect(store.rooms.finishClaudeReachTurn(room.id, worker.id, identity.sessionId,
            identity.paneId, identity.socket, wake.turnId!, 'rate_limit')).toBe(true)
        const accepted = store.rooms.getDeliveryById(posted.deliveries[0]!.id)
        expect(accepted?.state).toBe('accepted')
        expect(accepted?.nativeReceipt).toContain(wake.turnId)
        const afterNative = row()
        if (process.env.ROOM_REACH_EVIDENCE_DIR) {
            mkdirSync(process.env.ROOM_REACH_EVIDENCE_DIR, { recursive: true, mode: 0o700 })
            writeFileSync(`${process.env.ROOM_REACH_EVIDENCE_DIR}/ack-db-rows.json`,
                `${JSON.stringify({ afterAck, afterNative }, null, 2)}\n`, { mode: 0o600 })
        }
        expect(store.rooms.finishClaudeReachTurn(room.id, worker.id, identity.sessionId,
            identity.paneId, identity.socket, wake.turnId!, 'rate_limit')).toBe(false)
        expect(await new RoomDeliveryDispatcher(store.rooms, adapter).dispatchOne()).toBeNull()
        expect(terminalSends).toBe(0)
        store.close()
    })
})
