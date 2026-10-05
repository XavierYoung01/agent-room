import { describe, expect, it } from 'bun:test'
import { mkdtempSync, chmodSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:net'
import { Store } from '../store'
import { RoomConflictError } from './errors'
import { CodexNativeRoomChannel, codexSubmissionProof, codexThreadMatchesEnrollment } from './codexNative'
import { CodexAppServerRejectedError, requirePrivateCodexSocket, type CodexAppServerClient } from './codexAppServer'
import type { CodexNotification } from './codexAppServer'

const uuid = () => crypto.randomUUID()
const capabilities = { message: 'exact', interrupt: 'unavailable', resume: 'exact', takeover: 'unavailable' } as const

function fixture(path = ':memory:') {
    const store = new Store(path)
    const room = store.rooms.createRoom('test', 1, { commandId: uuid(), name: 'Codex room', directory: '/tmp', arrangement: 'Work in public.' }).snapshot.room
    store.rooms.attachManagerTerminal('test', room.id, 'web-terminal:manager-tab')
    const manager = store.rooms.createManagerCredential('test', room.id)
    const worker = store.rooms.addMember('test', room.id, 1, {
        commandId: uuid(), kind: 'worker', displayName: 'Codex Worker', role: 'Build', provider: 'codex',
        machineId: 'web-terminal:codex-tab', sessionId: null, state: 'ready', capabilities
    }).member
    const issued = store.rooms.issueCodexEnrollment('test', room.id, worker.id, 1)
    store.rooms.completeCodexEnrollment('test', room.id, worker.id, 1, {
        code: issued.code, threadId: uuid(), socketPath: '/tmp/private/app-server.sock', cwd: '/tmp'
    })
    const binding = store.rooms.codexBindings().find(item => item.memberId === worker.id)!
    store.rooms.setCodexNativeState(binding.threadId, 'generation-a', 'idle')
    return { store, room, worker, manager, binding, code: issued.code }
}

describe('Codex private native channel', () => {
    it('expires structured questions on archive and never creates or answers an archived request', () => {
        const { store, room, binding } = fixture()
        const question = { threadId: binding.threadId, turnId: 'turn-archive', itemId: 'item-archive', questionId: 'q',
            connectionRequestId: 'archive-1', generation: 'generation-a', question: 'Choose a reversible option',
            options: ['A', 'B'], isBlocking: true, isSecret: false, isOther: false }
        const registered = store.rooms.registerCodexQuestion(question)!
        const requestId = String(registered.event.payload.nativeQuestionRequestId)
        const claim = store.rooms.claimCodexOwnerAnswer('test', room.id, 1, requestId, 'A')
        expect(store.rooms.codexAnswerStillSubmittable(claim.threadId, claim.generation, claim.requestId)).toBe(true)
        const pending = store.rooms.registerCodexQuestion({ ...question, itemId: 'pending-item', connectionRequestId: 'archive-pending' })!
        const pendingId = String(pending.event.payload.nativeQuestionRequestId)
        store.rooms.deleteRoom('test', room.id, 1, { commandId: uuid(), confirmation: room.name })
        expect(store.rooms.codexAnswerStillSubmittable(claim.threadId, claim.generation, claim.requestId)).toBe(false)
        expect(() => store.rooms.listCodexQuestionsForOwner('test', room.id, 1)).toThrow(RoomConflictError)
        expect(() => store.rooms.codexQuestionDetail('test', room.id, 1, requestId)).toThrow(RoomConflictError)
        expect(() => store.rooms.claimCodexOwnerAnswer('test', room.id, 1, requestId, 'A')).toThrow(RoomConflictError)
        expect(store.rooms.registerCodexQuestion({ ...question, connectionRequestId: 'archive-2', itemId: 'new-item' })).toBeNull()
        expect(store.rooms.registerCodexApprovalFallback({ threadId: binding.threadId, turnId: 't2', itemId: 'i2',
            connectionRequestId: 'archive-3', generation: 'generation-a', kind: 'command_approval', detail: { command: 'echo private' } })).toBeNull()
        store.rooms.restoreRoom('test', room.id, 1, uuid())
        expect(store.rooms.codexQuestionDetail('test', room.id, 1, requestId).state).toBe('unknown')
        expect(store.rooms.codexQuestionDetail('test', room.id, 1, pendingId).state).toBe('expired')
        expect(() => store.rooms.claimCodexOwnerAnswer('test', room.id, 1, requestId, 'A')).toThrow(RoomConflictError)
        store.close()
    })
    it('records approval requests without exposing raw commands or offering a blind answer', () => {
        const { store, room, binding } = fixture()
        const input = { threadId: binding.threadId, turnId: 'turn-1', itemId: 'item-1', connectionRequestId: '42',
            generation: 'generation-a', kind: 'command_approval' as const,
            detail: { command: 'echo PRIVATE_CODEX_TOKEN', cwd: '/private/project' } }
        const result = store.rooms.registerCodexApprovalFallback(input)!
        expect(result.inserted).toBe(true)
        expect(JSON.stringify(result.event)).not.toContain('PRIVATE_CODEX_TOKEN')
        expect(store.rooms.registerCodexApprovalFallback(input)?.inserted).toBe(false)
        const prompts = store.rooms.listNativePrompts('test', room.id, 1)
        expect(prompts[0]?.state).toBe('fallback')
        expect(JSON.stringify(prompts)).not.toContain('PRIVATE_CODEX_TOKEN')
        const detail = store.rooms.nativePromptDetail('test', room.id, 1, prompts[0]!.requestId)
        expect(detail.detail.command).toBe('echo PRIVATE_CODEX_TOKEN')
        expect(detail.availableDecisions).toEqual([])
        expect(() => store.rooms.decideClaudePermission('test', room.id, 1, detail.requestId, 'allow_once')).toThrow()
        store.rooms.resolveCodexApprovalFallback('generation-a', binding.threadId, '42')
        expect(store.rooms.listNativePrompts('test', room.id, 1)[0]?.state).toBe('resolved')
        const reused = store.rooms.registerCodexApprovalFallback({ ...input, turnId: 'turn-2', itemId: 'item-2' })!
        expect(reused.inserted).toBe(true)
        const reusedId = String(reused.event.payload.nativePromptRequestId)
        expect(store.rooms.nativePromptDetail('test', room.id, 1, reusedId).state).toBe('fallback')
        store.rooms.resolveCodexApprovalFallback('generation-a', binding.threadId, '42')
        expect(store.rooms.nativePromptDetail('test', room.id, 1, reusedId).state).toBe('resolved')
        store.close()
    })
    it('orders approval cards deterministically when timestamps tie', () => {
        const { store, room, binding } = fixture()
        const originalNow = Date.now
        const fixed = originalNow()
        try {
            Date.now = () => fixed
            const base = { threadId: binding.threadId, turnId: 'turn-a', itemId: 'item-a', connectionRequestId: '90',
                generation: 'generation-a', kind: 'command_approval' as const, detail: { command: 'echo test' } }
            const first = store.rooms.registerCodexApprovalFallback(base)!
            const second = store.rooms.registerCodexApprovalFallback({ ...base, turnId: 'turn-b', itemId: 'item-b' })!
            const cards = store.rooms.listNativePrompts('test', room.id, 1)
            expect(cards.map(card => card.eventId).slice(0, 2)).toEqual([second.event.id, first.event.id])
            expect(cards[0]?.state).toBe('fallback')
            expect(cards[1]?.state).toBe('expired')
        } finally {
            Date.now = originalNow
            store.close()
        }
    })
    it('lets only the owner claim one exact structured sensitive choice; secret or multi-question input falls back', () => {
        const { store, room, binding } = fixture()
        const input = { threadId: binding.threadId, turnId: 'turn-1', itemId: 'item-1', questionId: 'q1', connectionRequestId: '47',
            generation: 'generation-a', question: 'Delete the disposable fixture?', options: ['Yes', 'No'], isBlocking: true,
            isSecret: false, isOther: false }
        const registered = store.rooms.registerCodexQuestion(input)!
        const requestId = String(registered.event.payload.nativeQuestionRequestId)
        expect(JSON.stringify(registered.event)).not.toContain(input.question)
        expect(JSON.stringify(store.rooms.listCodexQuestionsForOwner('test', room.id, 1))).not.toContain(input.question)
        expect(store.rooms.codexQuestionDetail('test', room.id, 1, requestId).question).toBe(input.question)
        const mismatched = store.rooms.registerCodexQuestion({ ...input, itemId: 'item-mismatch', connectionRequestId: '49',
            optionDetails: [{ label: 'Yes', description: 'Confirm' }, { label: 'Different', description: 'Decline' }] })!
        const mismatchedId = String(mismatched.event.payload.nativeQuestionRequestId)
        expect(store.rooms.codexQuestionDetail('test', room.id, 1, mismatchedId).ownerAnswerable).toBe(false)
        expect(() => store.rooms.claimCodexOwnerAnswer('test', room.id, 1, mismatchedId, 'No')).toThrow(RoomConflictError)
        expect(() => store.rooms.listCodexQuestionsForOwner('test', room.id, 2)).toThrow()
        expect(() => store.rooms.claimCodexOwnerAnswer('test', room.id, 2, requestId, 'Yes')).toThrow()
        expect(() => store.rooms.claimCodexOwnerAnswer('test', room.id, 1, requestId, 'Maybe')).toThrow()
        const claim = store.rooms.claimCodexOwnerAnswer('test', room.id, 1, requestId, 'No')
        expect(claim.answer).toBe('No')
        expect(JSON.stringify(claim.event)).not.toContain('Delete the disposable fixture')
        expect(() => store.rooms.claimCodexOwnerAnswer('test', room.id, 1, requestId, 'Yes')).toThrow(RoomConflictError)
        const secret = store.rooms.registerCodexQuestion({ ...input, itemId: 'item-2', connectionRequestId: '48', isSecret: true })!
        expect(() => store.rooms.claimCodexOwnerAnswer('test', room.id, 1, String(secret.event.payload.nativeQuestionRequestId), 'No')).toThrow(RoomConflictError)
        store.close()
    })
    it('consumes enrollment once and invalidates the native binding when control changes', () => {
        const { store, room, worker, binding, code } = fixture()
        expect(() => store.rooms.issueCodexEnrollment('test', room.id, room.managerMemberId, 1)).toThrow()
        expect(() => store.rooms.completeCodexEnrollment('test', room.id, worker.id, 1, {
            code, threadId: binding.threadId, socketPath: binding.socketPath, cwd: '/tmp'
        })).toThrow(RoomConflictError)
        store.rooms.controlMember('test', room.id, worker.id, 1, {
            commandId: uuid(), expectedControlEpoch: worker.controlEpoch, action: 'hold'
        })
        expect(store.rooms.codexBindings()).toHaveLength(0)
        store.close()
    })

    it('rejects a loose socket and accepts an exact 0700/0600 Unix socket', async () => {
        const directory = mkdtempSync(join(tmpdir(), 'agentroom-codex-socket-'))
        const path = join(directory, 'app-server.sock')
        const server = createServer()
        await new Promise<void>(resolve => server.listen(path, resolve))
        try {
            chmodSync(directory, 0o700)
            chmodSync(path, 0o600)
            expect(() => requirePrivateCodexSocket(path)).not.toThrow()
            chmodSync(path, 0o666)
            expect(() => requirePrivateCodexSocket(path)).toThrow('mode 0600')
            chmodSync(path, 0o600)
            chmodSync(directory, 0o755)
            expect(() => requirePrivateCodexSocket(path)).toThrow('mode 0700')
        } finally { await new Promise<void>(resolve => server.close(() => resolve())); rmSync(directory, { recursive: true, force: true }) }
    })

    it('uses the first exact enrollment turn and rejects ambiguous submission proof', () => {
        const thread: { id: string; cwd: string; turns: Array<{ id: string; status: string; items: Array<{ type: string; clientId: string | null; content: Array<{ type: string; text: string }> }> }> } =
            { id: uuid(), cwd: '/tmp/work', turns: [{ id: uuid(), status: 'completed', items: [
            { type: 'userMessage', clientId: null, content: [{ type: 'text', text: 'ENROLL-abc' }] }
        ] }] }
        expect(codexThreadMatchesEnrollment(thread, 'ENROLL-abc', '/tmp/work')).toBe(true)
        expect(codexThreadMatchesEnrollment(thread, 'ENROLL-abc', '/tmp/other')).toBe(false)
        expect(codexThreadMatchesEnrollment(thread, 'ENROLL-abc2', '/tmp/work')).toBe(false)
        thread.turns[0]!.items.push({ type: 'userMessage', clientId: 'event-1', content: [{ type: 'text', text: 'hello' }] })
        expect(codexSubmissionProof(thread, 'event-1', 'hello')).toEqual({ turnId: thread.turns[0]!.id })
        thread.turns[0]!.items.push({ type: 'userMessage', clientId: 'event-1', content: [{ type: 'text', text: 'hello' }] })
        expect(codexSubmissionProof(thread, 'event-1', 'hello')).toBeNull()
    })

    it('reports a mismatched remote TUI version instead of a generic missing enrollment', async () => {
        const { store, binding } = fixture()
        const fake = { socketPath: binding.socketPath, connected: true, generation: 'generation-a',
            onNotification: () => () => {}, connect: async () => {},
            request: async (method: string) => method === 'thread/loaded/list'
                ? { data: ['thread-other-version'], nextCursor: null }
                : { thread: { id: 'thread-other-version', cwd: '/tmp', cliVersion: '0.158.0',
                    turns: [{ id: 'first', status: 'completed', items: [{ type: 'userMessage', content: [{ type: 'text', text: 'ENROLL-test' }] }] }] } }
        } as unknown as CodexAppServerClient
        const channel = new CodexNativeRoomChannel(store.rooms, binding.socketPath, undefined, undefined, fake)
        await expect(channel.findEnrollmentThread('ENROLL-test', '/tmp')).rejects.toThrow('App Server version mismatch')
        store.close()
    })

    it('persists a single submission and does not replay after a lost acknowledgement and Hub restart', async () => {
        const directory = mkdtempSync(join(tmpdir(), 'agentroom-codex-restart-'))
        const path = join(directory, 'hub.db')
        try {
            const { store, room, worker, binding } = fixture(path)
            const posted = store.rooms.postHumanMessage('test', room.id, 1, { commandId: uuid(), text: '@codex-worker hello', recipientIds: [worker.id] })
            const delivery = store.rooms.claimNextDelivery()!
            const text = `[Agent Room: ${room.name}]\n${store.rooms.getDeliveryEnvelope(delivery.id).text}`
            const first = store.rooms.reserveCodexSubmission(delivery, binding.threadId, text)
            expect(first.existing).toBe(false)
            expect(store.rooms.reserveCodexSubmission(delivery, binding.threadId, text).existing).toBe(true)
            expect(posted.deliveries).toHaveLength(1)
            store.close()

            const reopened = new Store(path)
            expect(reopened.rooms.getSnapshot('test', room.id).pendingDeliveries.find(item => item.id === delivery.id)?.state).toBe('unknown')
            expect(reopened.rooms.codexUncertainSubmissions()).toMatchObject([{ deliveryId: delivery.id, threadId: binding.threadId, clientMessageId: delivery.id }])
            let replayed = 0
            const fake = {
                socketPath: binding.socketPath, connected: true, generation: 'generation-b', onNotification: () => () => {},
                request: async (method: string) => {
                    if (method === 'thread/read') return { thread: { id: binding.threadId, cwd: '/tmp', turns: [{ id: 'turn-after-lost-ack', status: 'completed', items: [
                        { type: 'userMessage', clientId: delivery.id, content: [{ type: 'text', text }] }
                    ] }] } }
                    replayed++
                    throw new Error(`unexpected ${method}`)
                }
            } as unknown as CodexAppServerClient
            const channel = new CodexNativeRoomChannel(reopened.rooms, binding.socketPath, undefined, undefined, fake)
            expect(await channel.reconcileUnknown()).toBe(1)
            expect(await channel.reconcileUnknown()).toBe(0)
            expect(replayed).toBe(0)
            expect(reopened.rooms.listDeliveriesForEvent(delivery.eventId).find(item => item.id === delivery.id)?.state).toBe('accepted')
            reopened.close()
        } finally { rmSync(directory, { recursive: true, force: true }) }
    })

    it('recovers an interrupted proven-not-sent attempt as retryable after Hub restart', () => {
        const directory = mkdtempSync(join(tmpdir(), 'agentroom-codex-safe-retry-'))
        const path = join(directory, 'hub.db')
        try {
            const { store, room, worker, binding } = fixture(path)
            store.rooms.postHumanMessage('test', room.id, 1, { commandId: uuid(), text: '@codex-worker hello', recipientIds: [worker.id] })
            const delivery = store.rooms.claimNextDelivery()!
            store.rooms.reserveCodexSubmission(delivery, binding.threadId, 'exact test text')
            store.rooms.recordCodexSubmission(delivery.id, 'retryable', null)
            store.close()

            const reopened = new Store(path)
            expect(reopened.rooms.listDeliveriesForEvent(delivery.eventId).find(item => item.id === delivery.id)?.state).toBe('pending')
            expect(reopened.rooms.recoverInterruptedDeliveries()).toBe(0)
            expect(reopened.rooms.codexUncertainSubmissions()).toHaveLength(0)
            reopened.close()
        } finally { rmSync(directory, { recursive: true, force: true }) }
    })

    it('reconciles a lost turn/start acknowledgement from thread history without a second send', async () => {
        const { store, room, worker, binding } = fixture()
        const delivery = store.rooms.postHumanMessage('test', room.id, 1, { commandId: uuid(), text: '@codex-worker hello', recipientIds: [worker.id] }).deliveries[0]!
        const expected = `[Agent Room: ${room.name}]\n${store.rooms.getDeliveryEnvelope(delivery.id).text}`
        const turns: Array<{ id: string; status: string; items: Array<{ type: string; clientId: string; content: Array<{ type: string; text: string }> }> }> = []
        let starts = 0
        const fake = {
            socketPath: binding.socketPath, connected: true, generation: 'generation-a', onNotification: () => () => {},
            request: async (method: string, params: { clientUserMessageId?: string }) => {
                if (method === 'thread/read') return { thread: { id: binding.threadId, cwd: '/tmp', turns } }
                if (method === 'turn/start') {
                    starts++
                    turns.push({ id: 'turn-1', status: 'completed', items: [{ type: 'userMessage', clientId: params.clientUserMessageId!, content: [{ type: 'text', text: expected }] }] })
                    throw new Error('response lost after native submission')
                }
                throw new Error(`unexpected ${method}`)
            }
        } as unknown as CodexAppServerClient
        const channel = new CodexNativeRoomChannel(store.rooms, binding.socketPath, undefined, undefined, fake, async () => true)
        expect(await channel.send(delivery, expected, 1)).toMatchObject({ status: 'accepted', receipt: 'codex-app-server:turn-1' })
        expect(await channel.send(delivery, expected, 1)).toMatchObject({ status: 'accepted', receipt: 'codex-app-server:turn-1' })
        expect(starts).toBe(1)
        store.close()
    })

    it('marks an unproven native submission unknown and never automatically resends it', async () => {
        const { store, room, worker, binding } = fixture()
        const delivery = store.rooms.postHumanMessage('test', room.id, 1, { commandId: uuid(), text: '@codex-worker hello', recipientIds: [worker.id] }).deliveries[0]!
        let starts = 0
        const fake = {
            socketPath: binding.socketPath, connected: true, generation: 'generation-a', onNotification: () => () => {},
            request: async (method: string) => {
                if (method === 'thread/read') return { thread: { id: binding.threadId, cwd: '/tmp', turns: [] } }
                if (method === 'turn/start') { starts++; throw new Error('ack lost') }
                throw new Error(`unexpected ${method}`)
            }
        } as unknown as CodexAppServerClient
        const channel = new CodexNativeRoomChannel(store.rooms, binding.socketPath, undefined, undefined, fake, async () => true)
        const text = store.rooms.getDeliveryEnvelope(delivery.id).text
        expect(await channel.send(delivery, text, 1)).toMatchObject({ status: 'unknown' })
        expect(await channel.send(delivery, text, 1)).toMatchObject({ status: 'unknown' })
        expect(starts).toBe(1)
        store.close()
    })

    it('retries a rejected steer as turn/start after the active turn ends, submitting once', async () => {
        const { store, room, worker, binding } = fixture()
        const delivery = store.rooms.postHumanMessage('test', room.id, 1, { commandId: uuid(), text: '@codex-worker hello', recipientIds: [worker.id] }).deliveries[0]!
        let reads = 0, steers = 0, starts = 0
        const fake = { socketPath: binding.socketPath, connected: true, generation: 'generation-a', onNotification: () => () => {},
            request: async (method: string) => {
                if (method === 'thread/read') return { thread: { id: binding.threadId, cwd: '/tmp', status: reads++ === 0 ? { type: 'active' } : { type: 'idle' },
                    turns: reads === 1 ? [{ id: 'ending-turn', status: 'inProgress', items: [] }] : [] } }
                if (method === 'turn/steer') { steers++; throw new CodexAppServerRejectedError(method, -32602, 'expectedTurnId did not match') }
                if (method === 'turn/start') { starts++; return { turn: { id: 'new-turn' } } }
                throw new Error(`unexpected ${method}`)
            }
        } as unknown as CodexAppServerClient
        const channel = new CodexNativeRoomChannel(store.rooms, binding.socketPath, undefined, undefined, fake, async () => true)
        const text = store.rooms.getDeliveryEnvelope(delivery.id).text
        expect(await channel.send(delivery, text, 1)).toMatchObject({ status: 'known-failure' })
        expect(await channel.send(delivery, text, 1)).toMatchObject({ status: 'accepted', receipt: 'codex-app-server:new-turn' })
        expect({ steers, starts }).toEqual({ steers: 1, starts: 1 })
        store.close()
    })

    it('treats a failed preflight read as retryable because no turn request was sent', async () => {
        const { store, room, worker, binding } = fixture()
        const delivery = store.rooms.postHumanMessage('test', room.id, 1, { commandId: uuid(), text: '@codex-worker hello', recipientIds: [worker.id] }).deliveries[0]!
        let reads = 0, starts = 0
        const fake = { socketPath: binding.socketPath, connected: true, generation: 'generation-a', onNotification: () => () => {},
            request: async (method: string) => {
                if (method === 'thread/read') {
                    if (reads++ === 0) throw new Error('temporary read failure')
                    return { thread: { id: binding.threadId, cwd: '/tmp', status: { type: 'idle' }, turns: [] } }
                }
                if (method === 'turn/start') { starts++; return { turn: { id: 'safe-retry-turn' } } }
                throw new Error(`unexpected ${method}`)
            }
        } as unknown as CodexAppServerClient
        const channel = new CodexNativeRoomChannel(store.rooms, binding.socketPath, undefined, undefined, fake, async () => true)
        const text = store.rooms.getDeliveryEnvelope(delivery.id).text
        expect(await channel.send(delivery, text, 1)).toMatchObject({ status: 'known-failure' })
        expect(starts).toBe(0)
        expect(await channel.send(delivery, text, 1)).toMatchObject({ status: 'accepted' })
        expect(starts).toBe(1)
        store.close()
    })

    it('never pastes into tmux for an enrolled Codex member when native control is offline', async () => {
        const { store, room, worker } = fixture()
        const delivery = store.rooms.postHumanMessage('test', room.id, 1, { commandId: uuid(), text: '@codex-worker hello', recipientIds: [worker.id] }).deliveries[0]!
        let terminalSends = 0
        const { HapiRoomDeliveryAdapter } = await import('./hapiDeliveryAdapter')
        const adapter = new HapiRoomDeliveryAdapter(store.rooms, () => null, async () => { terminalSends++; return { receipt: 'tmux' } })
        expect(await adapter.send(delivery)).toMatchObject({ status: 'deferred' })
        expect(terminalSends).toBe(0)
        store.close()
    })

    it('marks a disconnected remote member offline, reminds the room once, and clears stale binding on removal', () => {
        const { store, room, worker, binding } = fixture()
        const first = store.rooms.markCodexServerOffline(binding.socketPath)
        expect(first).toHaveLength(1)
        expect(first[0]?.event.payload.text).toContain('codex resume --remote')
        expect(store.rooms.codexNativeStates(room.id).get(worker.id)?.state).toBe('offline')
        expect(store.rooms.markCodexServerOffline(binding.socketPath)).toHaveLength(0)
        store.rooms.setCodexNativeState(binding.threadId, 'generation-b', 'idle')
        expect(store.rooms.markCodexServerOffline(binding.socketPath)).toHaveLength(1)
        store.rooms.removeMember('test', room.id, worker.id, 1, { commandId: uuid() })
        expect(store.rooms.codexBindings()).toHaveLength(0)
        store.close()
    })

    it('wakes the delivery pump when startup cannot subscribe an existing remote thread', async () => {
        const { store, room, worker, binding } = fixture()
        const fake = { socketPath: binding.socketPath, connected: false, generation: 'generation-b',
            onNotification: () => () => {}, connect: async () => {},
            request: async () => { throw new Error('no rollout found') }
        } as unknown as CodexAppServerClient
        let wakes = 0
        const channel = new CodexNativeRoomChannel(store.rooms, binding.socketPath, undefined,
            () => { wakes++ }, fake, async () => true)
        await channel.start()
        expect(store.rooms.codexNativeStates(room.id).get(worker.id)?.state).toBe('offline')
        expect(wakes).toBe(1)
        expect(store.rooms.listEvents('test', room.id, 0, 100).events.some(event =>
            String(event.payload.text ?? '').includes('Codex native control is offline'))).toBe(true)
        store.close()
    })

    it('keeps failed first subscription offline and visibly reminds Manager', async () => {
        const { store, room, worker, binding } = fixture()
        const fake = { socketPath: binding.socketPath, connected: true, generation: 'generation-b',
            onNotification: () => () => {}, request: async () => { throw new Error('no rollout found') }
        } as unknown as CodexAppServerClient
        let wakes = 0
        const channel = new CodexNativeRoomChannel(store.rooms, binding.socketPath, undefined,
            () => { wakes++ }, fake)
        await expect(channel.subscribe(binding.threadId, room.id)).rejects.toThrow('no rollout found')
        expect(store.rooms.codexNativeStates(room.id).get(worker.id)?.state).toBe('offline')
        expect(wakes).toBe(1)
        store.close()
    })

    it('exposes a pinned App Server version mismatch to the Room', async () => {
        const directory = mkdtempSync(join(tmpdir(), 'agentroom-codex-version-'))
        const binary = join(directory, 'codex')
        writeFileSync(binary, '#!/bin/sh\necho codex-cli 0.158.0\n', { mode: 0o700 })
        const { store, binding } = fixture()
        const fake = { socketPath: binding.socketPath, connected: false, generation: '',
            onNotification: () => () => {}, connect: async () => { throw new Error('socket unavailable') }
        } as unknown as CodexAppServerClient
        try {
            const channel = new CodexNativeRoomChannel(store.rooms, binding.socketPath, undefined, undefined,
                fake, async () => true, binary)
            await channel.start()
            expect(channel.availabilityError).toContain('App Server version mismatch')
            expect(channel.availabilityError).toContain('0.158.0')
        } finally { store.close(); rmSync(directory, { recursive: true, force: true }) }
    })

    it('marks a vanished remote TUI offline even when App Server stays connected', async () => {
        const { store, room, worker, binding } = fixture()
        const fake = { socketPath: binding.socketPath, connected: true, generation: 'generation-a',
            onNotification: () => () => {}
        } as unknown as CodexAppServerClient
        let wakes = 0
        const channel = new CodexNativeRoomChannel(store.rooms, binding.socketPath, undefined,
            () => { wakes++ }, fake, async () => false)
        await channel.sweepRemoteTerminals()
        expect(store.rooms.codexNativeStates(room.id).get(worker.id)?.state).toBe('offline')
        expect(wakes).toBe(1)
        await channel.sweepRemoteTerminals()
        expect(wakes).toBe(1)
        store.close()
    })

    it('requires a fresh one-time TUI turn before re-enabling a disconnected binding', async () => {
        const { store, room, worker, binding } = fixture()
        store.rooms.markCodexServerOffline(binding.socketPath)
        const challenge = store.rooms.issueCodexResumeCode('test', room.id, worker.id, 1)
        const fake = { socketPath: binding.socketPath, connected: true, generation: 'generation-b', onNotification: () => () => {},
            request: async () => ({ thread: { id: binding.threadId, cliVersion: '0.157.0', cwd: '/tmp', turns: [{ id: 'resume-turn', status: 'completed', items: [
                { type: 'userMessage', content: [{ type: 'text', text: challenge.code }] }
            ] }] } })
        } as unknown as CodexAppServerClient
        const channel = new CodexNativeRoomChannel(store.rooms, binding.socketPath, undefined, undefined, fake)
        await expect(channel.verifyResumeTurn(binding.threadId, challenge.code, '/tmp')).resolves.toBeUndefined()
        await expect(channel.verifyResumeTurn(binding.threadId, 'RESUME-wrong', '/tmp')).rejects.toThrow('one-time code')
        expect(() => store.rooms.consumeCodexResumeCode('test', room.id, worker.id, 1, 'RESUME-wrong')).toThrow(RoomConflictError)
        store.rooms.consumeCodexResumeCode('test', room.id, worker.id, 1, challenge.code)
        expect(() => store.rooms.consumeCodexResumeCode('test', room.id, worker.id, 1, challenge.code)).toThrow(RoomConflictError)
        store.close()
    })

    it('lets a terminal resolution win over a late Manager answer; human-only stays human', () => {
        const { store, room, worker, manager, binding } = fixture()
        const input = { threadId: binding.threadId, turnId: 'turn-1', itemId: 'item-1', questionId: 'color',
            connectionRequestId: '0', generation: 'generation-a', question: 'Choose a color', options: ['Red', 'Blue'],
            isBlocking: true, isSecret: false, isOther: false }
        const question = store.rooms.registerCodexQuestion(input)!
        expect(question.inserted).toBe(true)
        expect(store.rooms.registerCodexQuestion(input)?.inserted).toBe(false)
        const requestId = String(question.event.payload.nativeQuestionRequestId)
        expect(store.rooms.resolveCodexQuestion('generation-a', binding.threadId, '0')?.event.payload.text).toContain('native terminal')
        expect(() => store.rooms.claimCodexAnswer(manager.token, { requestId, answer: 'Red', commandId: uuid() })).toThrow(RoomConflictError)

        const second = store.rooms.registerCodexQuestion({ ...input, itemId: 'item-2', connectionRequestId: '1' })!
        const secondId = String(second.event.payload.nativeQuestionRequestId)
        const claim = store.rooms.claimCodexAnswer(manager.token, { requestId: secondId, answer: 'Blue', commandId: uuid(), expectedMemberId: worker.id })
        expect(claim.requestId).toBe(1)
        expect(() => store.rooms.claimCodexAnswer(manager.token, { requestId: secondId, answer: 'Red', commandId: uuid() })).toThrow(RoomConflictError)

        const humanOnly = store.rooms.registerCodexQuestion({ ...input, itemId: 'item-3', connectionRequestId: '2', question: 'Approve payment?', options: ['Yes', 'No'] })!
        expect(humanOnly.humanOnly).toBe(true)
        expect(() => store.rooms.claimCodexAnswer(manager.token, { requestId: String(humanOnly.event.payload.nativeQuestionRequestId), answer: 'Yes', commandId: uuid() })).toThrow(RoomConflictError)
        store.close()
    })

    it('routes a real-shaped request and terminal-first resolved signal through one connection generation', () => {
        const { store, room, manager, binding } = fixture()
        let emit: (event: CodexNotification) => void = () => {}
        const fake = { socketPath: binding.socketPath, connected: true, generation: 'generation-a',
            onNotification: (listener: (event: CodexNotification) => void) => { emit = listener; return () => {} }
        } as unknown as CodexAppServerClient
        let wakes = 0
        new CodexNativeRoomChannel(store.rooms, binding.socketPath, undefined, () => { wakes++ }, fake)
        emit({ generation: 'generation-a', method: 'item/tool/requestUserInput', requestId: 0, params: {
            threadId: binding.threadId, turnId: 'turn-real', itemId: 'item-real', isBlocking: true,
            questions: [{ id: 'color', question: 'Which sample color?', isOther: false, isSecret: false,
                options: [{ label: 'Red', description: 'Red sample' }, { label: 'Blue', description: 'Blue sample' }] }]
        } })
        const question = store.rooms.listEvents('test', room.id, 0, 100).events.find(event => event.payload.nativeProvider === 'codex')!
        const requestId = String(question.payload.nativeQuestionRequestId)
        expect(question.payload.humanOnly).toBe(false)
        expect(wakes).toBe(1)
        emit({ generation: 'generation-a', method: 'serverRequest/resolved', params: { threadId: binding.threadId, requestId: 0 } })
        expect(() => store.rooms.claimCodexAnswer(manager.token, { requestId, answer: 'Blue', commandId: uuid() })).toThrow(RoomConflictError)
        expect(store.rooms.listEvents('test', room.id, 0, 100).events.some(event => String(event.payload.text ?? '').includes('native terminal; late Room answers'))).toBe(true)
        emit({ generation: 'generation-a', method: 'item/commandExecution/requestApproval', requestId: 7, params: {
            threadId: binding.threadId, turnId: 'turn-approval', itemId: 'item-approval', command: 'echo PRIVATE_NATIVE_COMMAND', cwd: '/tmp'
        } })
        const approval = store.rooms.listNativePrompts('test', room.id, 1)[0]!
        expect(approval.state).toBe('fallback')
        expect(JSON.stringify(store.rooms.listEvents('test', room.id, 0, 100))).not.toContain('PRIVATE_NATIVE_COMMAND')
        emit({ generation: 'generation-a', method: 'serverRequest/resolved', params: { threadId: binding.threadId, requestId: 7 } })
        expect(store.rooms.listNativePrompts('test', room.id, 1)[0]?.state).toBe('resolved')
        store.close()
    })
})
