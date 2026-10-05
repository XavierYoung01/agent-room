import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Database } from 'bun:sqlite'
import { Store } from '../store'
import { RoomAuthorizationError } from './errors'
import { CodexNativeRoomChannel } from './codexNative'
import type { CodexAppServerClient, CodexNotification } from './codexAppServer'

const uuid = () => crypto.randomUUID()
const capabilities = { message: 'exact', interrupt: 'unavailable', resume: 'exact', takeover: 'unavailable' } as const
const turn1 = '0199a001-0000-7000-8000-000000000001'
const turn2 = '0199a001-0000-7000-8000-000000000002'
const turn3 = '0199a001-0000-7000-8000-000000000003'
const directories: string[] = []
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }) })

function claudeFixture(path = ':memory:') {
    const store = new Store(path)
    const room = store.rooms.createRoom('test', 1, { commandId: uuid(), name: 'Reach limit', directory: '/tmp', arrangement: 'Test' }).snapshot.room
    const worker = store.rooms.addMember('test', room.id, 1, { commandId: uuid(), kind: 'worker', displayName: 'Claude Worker',
        role: 'test', provider: 'claude', sessionId: null, machineId: 'web-terminal:claude-tab', state: 'ready', capabilities }).member
    const identity = { roomId: room.id, memberId: worker.id, sessionId: 'claude-session-a', paneId: '%7', socket: 'web-terminal' }
    store.rooms.bindClaudeSession(room.id, worker.id, { ...identity, controlEpoch: worker.controlEpoch })
    return { store, room, worker, identity }
}

function codexFixture() {
    const store = new Store(':memory:')
    const room = store.rooms.createRoom('test', 1, { commandId: uuid(), name: 'Codex limit', directory: '/tmp', arrangement: 'Test' }).snapshot.room
    const worker = store.rooms.addMember('test', room.id, 1, { commandId: uuid(), kind: 'worker', displayName: 'Codex Worker',
        role: 'test', provider: 'codex', sessionId: null, machineId: 'web-terminal:codex-tab', state: 'ready', capabilities }).member
    const issued = store.rooms.issueCodexEnrollment('test', room.id, worker.id, 1)
    store.rooms.completeCodexEnrollment('test', room.id, worker.id, 1, { code: issued.code, threadId: uuid(),
        socketPath: '/tmp/private/reach-limit.sock', cwd: '/tmp' })
    const binding = store.rooms.codexBindings().find(item => item.memberId === worker.id)!
    store.rooms.setCodexNativeState(binding.threadId, 'generation-a', 'idle')
    let emit: ((event: CodexNotification) => void) | null = null
    const fake = { socketPath: binding.socketPath, connected: true, generation: 'generation-a',
        onNotification: (handler: (event: CodexNotification) => void) => { emit = handler; return () => {} } } as unknown as CodexAppServerClient
    let wakeCount = 0
    new CodexNativeRoomChannel(store.rooms, binding.socketPath, undefined, () => { wakeCount++ }, fake)
    const notification = (method: string, turn: Record<string, unknown>, generation = 'generation-a') => {
        emit!({ method, generation, params: { threadId: binding.threadId, turn } })
    }
    return { store, room, worker, binding, notification, wakeCount: () => wakeCount }
}

describe('native reach-limit state machine', () => {
    it('pairs a Room waiter wake with one same-session turn and fences later pending after StopFailure', () => {
        const { store, room, worker, identity } = claudeFixture()
        const initial = store.rooms.beginClaudeReachTurn(identity.roomId, identity.memberId,
            identity.sessionId, identity.paneId, identity.socket)
        store.rooms.finishClaudeReachTurn(identity.roomId, identity.memberId,
            identity.sessionId, identity.paneId, identity.socket, initial, 'success')
        const waiterId = uuid()
        store.rooms.registerClaudeWaiter(identity.roomId, identity.memberId,
            identity.sessionId, identity.paneId, identity.socket, waiterId)
        const posted = store.rooms.postHumanMessage('test', room.id, 1,
            { commandId: uuid(), text: '@claude-worker wake', recipientIds: [worker.id] })
        const claimed = store.rooms.claimNextDelivery()!
        expect(store.rooms.reserveClaudeWake(claimed)).toBe(waiterId)
        const wake = store.rooms.pollClaudeWaiter(identity.roomId, identity.memberId,
            identity.sessionId, identity.paneId, identity.socket, waiterId)
        expect(wake).toMatchObject({ state: 'wake', eventId: posted.event.id })
        expect(store.rooms.pollClaudeWaiter(identity.roomId, identity.memberId,
            identity.sessionId, identity.paneId, identity.socket, waiterId).turnId).toBe(wake.turnId)
        expect(store.rooms.beginClaudeReachTurn(identity.roomId, identity.memberId,
            identity.sessionId, identity.paneId, identity.socket)).toBe(wake.turnId!)
        store.rooms.markDeliveryAccepted(claimed.id, claimed.attemptId!, `claude-hook:${waiterId}`)
        expect(store.rooms.finishClaudeReachTurn(identity.roomId, identity.memberId,
            identity.sessionId, identity.paneId, identity.socket, wake.turnId!, 'rate_limit')).toBe(true)
        expect(store.rooms.finishClaudeReachTurn(identity.roomId, identity.memberId,
            identity.sessionId, identity.paneId, identity.socket, wake.turnId!, 'rate_limit')).toBe(false)
        const later = store.rooms.postHumanMessage('test', room.id, 1,
            { commandId: uuid(), text: '@claude-worker later', recipientIds: [worker.id] })
        expect(store.rooms.claimNextDelivery()).toBeNull()
        expect(store.rooms.listDeliveriesForEvent(later.event.id)[0]?.state).toBe('pending')
        expect(store.rooms.reachLimitStatuses('test', room.id)[0]?.phase).toBe('limited')
        store.close()
    })

    it('lets a Room waiter wake finish normally without claiming recovery or replaying a turn', () => {
        const { store, room, worker, identity } = claudeFixture()
        const waiterId = uuid()
        store.rooms.registerClaudeWaiter(identity.roomId, identity.memberId,
            identity.sessionId, identity.paneId, identity.socket, waiterId)
        store.rooms.postHumanMessage('test', room.id, 1,
            { commandId: uuid(), text: '@claude-worker wake', recipientIds: [worker.id] })
        const claimed = store.rooms.claimNextDelivery()!
        expect(store.rooms.reserveClaudeWake(claimed)).toBe(waiterId)
        const wake = store.rooms.pollClaudeWaiter(identity.roomId, identity.memberId,
            identity.sessionId, identity.paneId, identity.socket, waiterId)
        expect(store.rooms.finishClaudeReachTurn(identity.roomId, identity.memberId,
            identity.sessionId, identity.paneId, identity.socket, wake.turnId!, 'success')).toBe(true)
        expect(store.rooms.getDeliveryById(claimed.id)?.state).toBe('accepted')
        expect(store.rooms.pollClaudeWaiter(identity.roomId, identity.memberId,
            identity.sessionId, identity.paneId, identity.socket, waiterId).state).toBe('replaced')
        expect(store.rooms.reachLimitStatuses('test', room.id)[0]?.phase).toBe('unknown')
        store.close()
    })

    it('holds only the exact bound Claude session pending delivery and persists across restart', () => {
        const directory = mkdtempSync(join(tmpdir(), 'room-reach-limit-')); directories.push(directory)
        const path = join(directory, 'hub.db')
        const { store, room, worker, identity } = claudeFixture(path)
        const firstTurn = store.rooms.beginClaudeReachTurn(identity.roomId, identity.memberId, identity.sessionId, identity.paneId, identity.socket)
        expect(store.rooms.finishClaudeReachTurn(identity.roomId, identity.memberId, identity.sessionId, identity.paneId, identity.socket,
            firstTurn, 'rate_limit')).toBe(true)
        expect(store.rooms.finishClaudeReachTurn(identity.roomId, identity.memberId, identity.sessionId, identity.paneId, identity.socket,
            firstTurn, 'rate_limit')).toBe(false)
        const post = store.rooms.postHumanMessage('test', room.id, 1, { commandId: uuid(), text: '@claude-worker hello', recipientIds: [worker.id] })
        expect(post.deliveries[0]?.state).toBe('pending')
        expect(store.rooms.getSnapshot('test', room.id).pendingDeliveries.some(item => item.id === post.deliveries[0]?.id)).toBe(true)
        const otherRoom = store.rooms.createRoom('test', 1,
            { commandId: uuid(), name: 'Other room', directory: '/tmp', arrangement: 'Test' }).snapshot.room
        const otherWorker = store.rooms.addMember('test', otherRoom.id, 1,
            { commandId: uuid(), kind: 'worker', displayName: 'Other Claude', role: 'test', provider: 'claude',
                sessionId: null, machineId: 'web-terminal:other-tab', state: 'ready', capabilities }).member
        const otherPost = store.rooms.postHumanMessage('test', otherRoom.id, 1,
            { commandId: uuid(), text: '@other-claude Other room work', recipientIds: [otherWorker.id] })
        expect(store.rooms.claimNextDelivery()?.id).toBe(otherPost.deliveries[0]?.id)
        // A documented reset hint only changes the label; it never lifts the claim fence.
        const raw = new Database(path)
        raw.prepare('UPDATE room_reach_limit_signals SET reset_at=? WHERE member_id=?').run(Date.now() - 1, worker.id)
        raw.close()
        expect(store.rooms.reachLimitStatuses('test', room.id)[0]?.phase).toBe('recheck_due')
        store.rooms.setClaudeNativeState(identity.roomId, identity.memberId, identity.sessionId,
            identity.paneId, identity.socket, 'running') // e.g. an auto-resume notification is not a successful turn
        expect(store.rooms.claimNextDelivery(Date.now() + 7 * 24 * 60 * 60_000)).toBeNull() // time never clears a limit
        expect(store.rooms.listDeliveriesForEvent(post.event.id)[0]?.state).toBe('pending')
        expect(store.rooms.reachLimitStatuses('test', room.id)[0]?.phase).toBe('recheck_due')
        store.close()
        const reopened = new Store(path)
        expect(reopened.rooms.claimNextDelivery()).toBeNull()
        expect(reopened.rooms.reachLimitStatuses('test', room.id)[0]?.phase).toBe('recheck_due')
        expect(reopened.rooms.finishClaudeReachTurn(identity.roomId, identity.memberId, identity.sessionId, identity.paneId,
            identity.socket, firstTurn, 'success')).toBe(false) // old/duplicate turn cannot recover
        // A human/out-of-band prompt on this bound native session is required;
        // the held Room delivery cannot cause its own recovery turn.
        const secondTurn = reopened.rooms.beginClaudeReachTurn(identity.roomId, identity.memberId, identity.sessionId, identity.paneId, identity.socket)
        expect(reopened.rooms.finishClaudeReachTurn(identity.roomId, identity.memberId, identity.sessionId, identity.paneId,
            identity.socket, secondTurn, 'success')).toBe(true)
        expect(reopened.rooms.reachLimitStatuses('test', room.id)[0]?.phase).toBe('recovered')
        expect(reopened.rooms.claimNextDelivery()?.id).toBe(post.deliveries[0]?.id)
        reopened.close()
    })

    it('does not fence owner control or archive and never rewrites an already accepted receipt', () => {
        const first = claudeFixture()
        const accepted = first.store.rooms.postHumanMessage('test', first.room.id, 1,
            { commandId: uuid(), text: '@claude-worker accepted first', recipientIds: [first.worker.id] })
        const claimed = first.store.rooms.claimNextDelivery()!
        expect(claimed.id).toBe(accepted.deliveries[0]?.id)
        first.store.rooms.markDeliveryAccepted(claimed.id, claimed.attemptId!, 'test-receipt')
        const uncertain = first.store.rooms.postHumanMessage('test', first.room.id, 1,
            { commandId: uuid(), text: '@claude-worker uncertain first', recipientIds: [first.worker.id] })
        const uncertainClaim = first.store.rooms.claimNextDelivery()!
        first.store.rooms.markDeliveryUnknown(uncertainClaim.id, uncertainClaim.attemptId!, 'post-send uncertainty')
        const turn = first.store.rooms.beginClaudeReachTurn(first.identity.roomId, first.identity.memberId,
            first.identity.sessionId, first.identity.paneId, first.identity.socket)
        first.store.rooms.finishClaudeReachTurn(first.identity.roomId, first.identity.memberId, first.identity.sessionId,
            first.identity.paneId, first.identity.socket, turn, 'rate_limit')
        expect(first.store.rooms.listDeliveriesForEvent(accepted.event.id)[0]?.state).toBe('accepted')
        expect(first.store.rooms.listDeliveriesForEvent(uncertain.event.id)[0]?.state).toBe('unknown')
        const recoveryTurn = first.store.rooms.beginClaudeReachTurn(first.identity.roomId, first.identity.memberId,
            first.identity.sessionId, first.identity.paneId, first.identity.socket)
        first.store.rooms.finishClaudeReachTurn(first.identity.roomId, first.identity.memberId, first.identity.sessionId,
            first.identity.paneId, first.identity.socket, recoveryTurn, 'success')
        expect(first.store.rooms.claimNextDelivery()).toBeNull()
        expect(first.store.rooms.controlMember('test', first.room.id, first.worker.id, 1,
            { commandId: uuid(), expectedControlEpoch: first.worker.controlEpoch, action: 'hold' }).member.automationHeld).toBe(true)
        first.store.close()

        const second = claudeFixture()
        const secondTurn = second.store.rooms.beginClaudeReachTurn(second.identity.roomId, second.identity.memberId,
            second.identity.sessionId, second.identity.paneId, second.identity.socket)
        second.store.rooms.finishClaudeReachTurn(second.identity.roomId, second.identity.memberId, second.identity.sessionId,
            second.identity.paneId, second.identity.socket, secondTurn, 'rate_limit')
        expect(second.store.rooms.deleteRoom('test', second.room.id, 1,
            { commandId: uuid(), confirmation: second.room.name }).snapshot.room.lifecycleState).toBe('deleted')
        second.store.close()
    })

    it('rejects late and cross-epoch Claude evidence, and a new binding starts unknown', () => {
        const { store, room, worker, identity } = claudeFixture()
        const oldTurn = store.rooms.beginClaudeReachTurn(identity.roomId, identity.memberId, identity.sessionId, identity.paneId, identity.socket)
        const newerTurn = store.rooms.beginClaudeReachTurn(identity.roomId, identity.memberId, identity.sessionId, identity.paneId, identity.socket)
        expect(store.rooms.finishClaudeReachTurn(identity.roomId, identity.memberId, identity.sessionId, identity.paneId,
            identity.socket, oldTurn, 'rate_limit')).toBe(false)
        expect(() => store.rooms.finishClaudeReachTurn(uuid(), identity.memberId, identity.sessionId, identity.paneId,
            identity.socket, newerTurn, 'rate_limit')).toThrow(RoomAuthorizationError)
        expect(store.rooms.finishClaudeReachTurn(identity.roomId, identity.memberId, identity.sessionId, identity.paneId,
            identity.socket, newerTurn, 'rate_limit')).toBe(true)
        store.rooms.controlMember('test', room.id, worker.id, 1, { commandId: uuid(), expectedControlEpoch: worker.controlEpoch, action: 'hold' })
        expect(() => store.rooms.finishClaudeReachTurn(identity.roomId, identity.memberId, identity.sessionId, identity.paneId,
            identity.socket, newerTurn, 'success')).toThrow(RoomAuthorizationError)
        expect(store.rooms.reachLimitStatuses('test', room.id)[0]?.phase).toBe('unknown')
        const currentEpoch = store.rooms.getSnapshot('test', room.id).members.find(item => item.id === worker.id)!.controlEpoch
        store.rooms.bindClaudeSession(room.id, worker.id, { ...identity, sessionId: 'claude-session-b', controlEpoch: currentEpoch })
        expect(store.rooms.reachLimitStatuses('test', room.id)[0]?.phase).toBe('unknown')
        store.close()
    })

    it('records only final typed Codex failures for one enrolled thread and ordered UUIDv7 turns', () => {
        const { store, room, binding, notification, wakeCount } = codexFixture()
        notification('turn/started', { id: turn1 })
        notification('turn/completed', { id: turn1, status: 'failed', error: { codexErrorInfo: 'serverOverloaded' } })
        expect(store.rooms.reachLimitStatuses('test', room.id)[0]?.phase).toBe('unknown')
        notification('turn/started', { id: turn2 }, 'stale-generation')
        notification('turn/completed', { id: turn2, status: 'failed', error: { codexErrorInfo: 'rateLimitExceeded' } }, 'stale-generation')
        expect(store.rooms.reachLimitStatuses('test', room.id)[0]?.phase).toBe('unknown')
        notification('turn/started', { id: turn2 })
        notification('turn/completed', { id: turn2, status: 'failed', error: { codexErrorInfo: 'rateLimitExceeded' } })
        expect(store.rooms.reachLimitStatuses('test', room.id)[0]?.phase).toBe('limited')
        expect(store.rooms.reachLimitStatuses('test', room.id)[0]?.resetAt).toBeNull()
        const wakes = wakeCount()
        notification('turn/started', { id: turn1 }) // old UUIDv7 start cannot reopen the old turn
        notification('turn/completed', { id: turn1, status: 'completed' })
        notification('turn/completed', { id: turn2, status: 'completed' })
        expect(store.rooms.reachLimitStatuses('test', room.id)[0]?.phase).toBe('limited')
        expect(wakeCount()).toBe(wakes)
        notification('turn/started', { id: turn3 })
        notification('turn/completed', { id: turn3, status: 'completed' })
        expect(store.rooms.reachLimitStatuses('test', room.id)[0]?.phase).toBe('recovered')
        expect(wakeCount()).toBe(wakes + 1)
        expect(store.rooms.beginCodexReachTurn(binding.threadId, 'wrong-generation', '0199a001-0000-7000-8000-000000000004')).toBe(false)
        store.close()
    })

    it('backs up v9 before v10 and rejects an incomplete pre-existing reach table', () => {
        const directory = mkdtempSync(join(tmpdir(), 'room-reach-migration-')); directories.push(directory)
        const path = join(directory, 'hub.db')
        const initial = new Store(path)
        const room = initial.rooms.createRoom('test', 1, { commandId: uuid(), name: 'Migration', directory: '/tmp', arrangement: 'Test' }).snapshot.room
        initial.close()
        const old = new Database(path)
        old.exec('DROP TABLE room_reach_limit_signals; UPDATE room_schema_meta SET version=9 WHERE singleton=1')
        old.close()
        const upgraded = new Store(path)
        expect(upgraded.rooms.getSnapshot('test', room.id).room.id).toBe(room.id)
        upgraded.close()
        const backup = join(directory, 'pre-room-v10-backups')
        expect(new Bun.Glob('**/manifest.json').scanSync({ cwd: backup }).next().done).toBe(false)
        const broken = new Database(path)
        broken.exec('DROP TABLE room_reach_limit_signals; CREATE TABLE room_reach_limit_signals (bad INTEGER)')
        broken.close()
        expect(() => new Store(path)).toThrow('Room reach-limit schema')
    })
})
