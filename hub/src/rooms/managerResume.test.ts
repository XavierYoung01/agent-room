import { afterEach, beforeEach, expect, it, spyOn } from 'bun:test'
import { Database } from 'bun:sqlite'
import { Hono } from 'hono'
import { RoomStore } from './store'
import { createRoomToolRoutes } from '../web/routes/roomTools'
import { createRoomsRoutes } from '../web/routes/rooms'
import { SSEManager } from '../sse/sseManager'
import { VisibilityTracker } from '../visibility/visibilityTracker'
import type { SyncEvent } from '@hapi/protocol/schemas'
import type { SyncEngine } from '../sync/syncEngine'
import type { WebAppEnv } from '../web/middleware/auth'
import { NativeRoomRecovery } from './nativeRecovery'

// T-190 / D-080: a Manager resumes a delegated Agent's stopped session through the same coordinator the
// owner's Resume button uses; an unknown earlier attempt is inspected first; nothing is ever started twice.

let warnings: unknown[][] = []
let warn: ReturnType<typeof spyOn>
beforeEach(() => { warnings = []; warn = spyOn(console, 'warn').mockImplementation((...args: unknown[]) => { warnings.push(args) }) })
afterEach(() => warn.mockRestore())

function fixture() {
    const db = new Database(':memory:')
    db.exec(`PRAGMA foreign_keys=ON;CREATE TABLE sessions(id TEXT PRIMARY KEY,namespace TEXT,machine_id TEXT,metadata TEXT);
        CREATE TABLE machines(id TEXT PRIMARY KEY,namespace TEXT,active INTEGER);INSERT INTO machines VALUES ('runner','test',1)`)
    const rooms = new RoomStore(db), ns = 'test'
    const room = rooms.createRoom(ns, 1, { commandId: crypto.randomUUID(), name: 'Resume', directory: '/tmp', arrangement: '', native: true }).snapshot.room
    const enroll = (r: ReturnType<RoomStore['native']['reserveTaskAgent']>['reservation']) => {
        if (r.lifecycle === 'task') rooms.native.selectLaunchMachine(ns, room.id, r.commandId, 'runner')
        rooms.native.markLaunchStarted(room.id, r.commandId)
        const sid = crypto.randomUUID(), nativeId = crypto.randomUUID(), fingerprint = 'a'.repeat(64)
        db.prepare('INSERT INTO sessions VALUES (?,?,?,?)').run(sid, ns, 'runner', JSON.stringify({ startedBy: 'runner', machineId: 'runner', flavor: 'codex', codexSessionId: nativeId, codexStoreFingerprint: fingerprint, capabilities: { concurrentClients: true } }))
        rooms.native.bindTaskSession(ns, { roomId: room.id, commandId: r.commandId, memberId: r.memberId, launchNonce: r.launchNonce, provider: 'codex', hapiSessionId: sid, nativeSessionKey: nativeId, providerStoreFingerprint: fingerprint, machineId: 'runner', runnerGeneration: 'generation' })
        const issue = rooms.prepareNativeTaskEnrollment(ns, room.id, r.commandId)
        const member = rooms.activateNativeTaskEnrollment(ns, room.id, r.commandId, issue.credentialId, issue.token, sid, 'generation')
        return { r, issue, member }
    }
    const manager = enroll(rooms.native.reservePermanentAgent(ns, room.id, 1, { commandId: crypto.randomUUID(), role: 'manager', provider: 'codex', displayName: 'Manager', workspace: '/tmp', machineId: 'runner', contextPolicy: { mode: 'off' } }).reservation)
    const child = enroll(rooms.native.reserveTaskAgent(ns, room.id, manager.issue.credentialId, { commandId: crypto.randomUUID(), provider: 'codex', workspace: '/tmp' }, 'available').reservation)
    const standing = enroll(rooms.native.reservePermanentAgent(ns, room.id, 1, { commandId: crypto.randomUUID(), role: 'worker', provider: 'codex', displayName: 'Robin', workspace: '/tmp', machineId: 'runner', contextPolicy: { mode: 'off' } }).reservation)

    // A Runner whose every outcome can be chosen per call.
    const runner = { launches: [] as any[], inspections: [] as any[], enrollments: [] as any[],
        launch: 'bound' as 'bound' | 'throw' | 'unknown', inspect: 'failed' as 'failed' | 'bound' | 'absent' | 'unknown_attempt' | 'starting' | 'throw', launchDelayMs: 0, startedAt: 1 }
    const receiptFor = (command: any) => ({ roomId: command.roomId, commandId: command.commandId, memberId: command.memberId, launchNonce: command.launchNonce,
        provider: command.provider, nativeSessionKey: command.resume.nativeSessionId, providerStoreFingerprint: command.resume.providerStoreFingerprint,
        hapiSessionId: child.member.sessionId, machineId: command.machineId, runnerGeneration: 'generation' })
    const engine = {
        stopNativeRoomSession: async (request: any) => ({ operationId: request.operationId, hapiSessionId: request.hapiSessionId, state: 'stopped' }),
        launchNativeRoomTask: async (command: any) => {
            runner.launches.push(command)
            if (runner.launchDelayMs) await new Promise(resolve => setTimeout(resolve, runner.launchDelayMs))
            if (runner.launch === 'throw') throw new Error('Runner could not start the session')
            if (runner.launch === 'unknown') return { state: 'unknown_attempt' }
            return { state: 'bound', receipt: receiptFor(command) }
        },
        inspectNativeRoomTask: async (request: any) => {
            runner.inspections.push(request)
            if (runner.inspect === 'throw') throw new Error('Runner unreachable')
            if (runner.inspect === 'failed') return { state: 'failed', proof: { ...receiptFor(request), reason: 'verified_exit' } }
            if (runner.inspect === 'bound') return { state: 'bound', receipt: receiptFor(request) }
            return { state: runner.inspect }
        },
        enrollNativeRoomTask: async (request: any) => {
            runner.enrollments.push(request)
            return { hapiSessionId: request.hapiSessionId, credentialId: request.credentialId, runnerGeneration: request.binding.runnerGeneration }
        },
        applySessionConfig: async () => ({}), getSession: () => undefined, getSessionByNamespace: () => undefined,
        getMachine: () => ({ id: 'runner', namespace: 'test', active: true, runnerState: { status: 'running', startedAt: runner.startedAt } })
    } as unknown as SyncEngine

    const app = new Hono<WebAppEnv>()
    app.use('*', async (c, next) => { c.set('namespace', 'test'); c.set('userId', Number(c.req.header('uid') ?? 1)); await next() })
    app.route('/api', createRoomToolRoutes({ rooms } as any, () => null, '/unused', undefined, undefined, undefined, undefined, () => engine))
    const broadcasts: Array<{ event: SyncEvent; inTransaction: boolean }> = []
    const foreignEvents: SyncEvent[] = []
    const sse = new SSEManager(0, new VisibilityTracker())
    sse.subscribe({ id: 'room-tab', namespace: ns, all: true,
        send(event) { broadcasts.push({ event, inTransaction: db.inTransaction }) }, sendHeartbeat() {} })
    sse.subscribe({ id: 'other-tab', namespace: 'other', all: true,
        send(event) { foreignEvents.push(event) }, sendHeartbeat() {} })
    app.route('/api', createRoomsRoutes({ rooms } as any, () => sse, undefined, undefined, () => engine))
    const expectLiveJoin = (commandId: string) => {
        const joins = rooms.listEvents(ns, room.id, 0, 100).events.filter(event =>
            event.kind === 'member_added' && event.commandId === commandId)
        expect(joins).toHaveLength(1)
        const [joined] = joins
        expect(joined.payload.memberId).toBe(child.member.id)
        expect(broadcasts.filter(({ event }) => event.type === 'room-event' && event.eventId === joined.id)).toEqual([
            { event: { type: 'room-event', namespace: ns, roomId: room.id, eventId: joined.id, seq: joined.seq }, inTransaction: false }
        ])
        expect(foreignEvents).toHaveLength(0)
    }
    const post = (path: string, input: any, credential = manager.issue.token) => app.request('/api/' + path, { method: 'POST', headers: { authorization: 'Bearer ' + credential, 'content-type': 'application/json' }, body: JSON.stringify(input) })
    const action = (name: string, commandId = crypto.randomUUID(), agent = 'alex', credential = manager.issue.token) => post('room-tools/agent', { commandId, agent, action: name }, credential)
    const ownerResume = (commandId = crypto.randomUUID()) => app.request(`/api/rooms/${room.id}/native/agents/${child.member.id}/resume`, {
        method: 'POST', headers: { 'content-type': 'application/json', origin: 'http://localhost' }, body: JSON.stringify({ commandId, expectedControlEpoch: member()!.controlEpoch }) })
    const roomVersion = () => rooms.getSnapshot(ns, room.id).room.rosterVersion
    const setStanding = (standing: boolean, target = member()!, rosterVersion = roomVersion(), headers?: Record<string, string>) =>
        app.request(`/api/rooms/${room.id}/native/agents/${target.id}/lifecycle`, {
            method: 'PUT', headers: { 'content-type': 'application/json', ...headers },
            body: JSON.stringify({
                lifecycle: standing ? 'permanent' : 'task',
                expectedControlEpoch: target.controlEpoch,
                expectedRosterVersion: rosterVersion
            })
        })
    const member = () => rooms.getSnapshot(ns, room.id).members.find(m => m.id === child.member.id)
    const reservations = () => db.prepare('SELECT command_id,state FROM room_native_task_reservations WHERE member_id=? AND resume_session_id IS NOT NULL ORDER BY created_at,rowid').all(child.member.id) as { command_id: string; state: string }[]
    /** The state the Manager meets: the Agent finished its work, was archived, and has now been restored. */
    const restored = async () => {
        expect((await action('archive')).status).toBe(200)
        expect((await action('restore')).status).toBe(200)
    }
    return { db, rooms, room, ns, manager, child, standing, runner, engine, app, post, action, ownerResume, member, reservations, restored, setStanding, roomVersion, broadcasts, expectLiveJoin }
}

it('a Manager resumes a restored Agent as the same session and enrolls it', async () => {
    const f = fixture(); try {
        await f.restored()
        expect(f.member()).toMatchObject({ state: 'offline', sessionId: f.child.member.sessionId })
        const response = await f.action('resume')
        expect(response.status).toBe(200)
        expect(await response.json()).toMatchObject({ resumed: true, handle: 'alex', memberId: f.child.member.id, state: 'ready' })
        expect(f.runner.launches).toHaveLength(1)
        const first = f.rooms.native.getReservation(f.ns, f.room.id, f.child.r.commandId)!
        expect(first.nativeSessionKey).toBeTruthy()
        expect(f.runner.launches[0].resume).toEqual({ nativeSessionId: first.nativeSessionKey, providerStoreFingerprint: first.providerStoreFingerprint })
        expect(f.member()).toMatchObject({ state: 'ready', sessionId: f.child.member.sessionId, automationHeld: false })
        expect(f.reservations().map(r => r.state)).toEqual(['active'])
    } finally { f.db.close() }
})

it('restore tells the Manager to resume, and an archived Agent must be restored first', async () => {
    const f = fixture(); try {
        expect((await f.action('archive')).status).toBe(200)
        const refused = await f.action('resume')
        expect(refused.status).toBe(409); expect((await refused.json() as any).error).toContain('Restore the archived Agent')
        expect(f.runner.launches).toHaveLength(0)
        const restore = await f.action('restore')
        expect(await restore.json()).toMatchObject({ restored: true, nextAction: 'resume_agent' })
    } finally { f.db.close() }
})

it('resuming an Agent that already runs is a no-op success, never a second process', async () => {
    const f = fixture(); try {
        const response = await f.action('resume')
        expect(response.status).toBe(200)
        expect(await response.json()).toMatchObject({ resumed: true, alreadyRunning: true })
        expect(f.runner.launches).toHaveLength(0)
    } finally { f.db.close() }
})

it('the Manager itself, a standing Agent and a non-Manager credential cannot use resume', async () => {
    const f = fixture(); try {
        await f.restored()
        expect((await f.action('resume', crypto.randomUUID(), 'manager')).status).toBe(401)
        expect((await f.action('resume', crypto.randomUUID(), 'robin')).status).toBe(401)
        expect((await f.action('resume', crypto.randomUUID(), 'alex', f.child.issue.token)).status).toBe(401)
        expect(f.runner.launches).toHaveLength(0)
    } finally { f.db.close() }
})

it('repeating a finished resume with the same commandId returns the recorded result and starts nothing', async () => {
    const f = fixture(); try {
        await f.restored()
        const commandId = crypto.randomUUID()
        const first = await (await f.action('resume', commandId)).json()
        const again = await f.action('resume', commandId)
        expect(again.status).toBe(200)
        expect(await again.json()).toMatchObject({ resumed: true, memberId: (first as any).memberId })
        expect(f.runner.launches).toHaveLength(1)
        expect((await f.post('room-tools/agent', { commandId, agent: 'alex', action: 'resume', expectedControlEpoch: 99 })).status).toBe(409)
    } finally { f.db.close() }
})

it('a Runner that cannot start the session is an outcome, and the next resume checks that attempt first', async () => {
    const f = fixture(); try {
        await f.restored()
        // The Runner's answer is lost and it cannot be asked just now: the one case that stays unknown (D-084 I2).
        f.runner.launch = 'throw'; f.runner.inspect = 'unknown_attempt'
        const failed = await f.action('resume')
        expect(failed.status).toBe(200)
        expect(await failed.json()).toMatchObject({ resumed: false, state: 'not_started', reason: 'Runner could not start the session' })
        expect(f.member()).toMatchObject({ state: 'offline' })
        expect(f.reservations().map(r => r.state)).toEqual(['unknown_attempt'])
        expect(warnings.some(w => String(w[1]).includes('"phase":"launch"') && String(w[1]).includes('Runner could not start the session'))).toBe(true)

        f.runner.launch = 'bound'; f.runner.inspect = 'failed'
        const retry = await f.action('resume')
        expect(retry.status).toBe(200)
        expect(await retry.json()).toMatchObject({ resumed: true })
        expect(f.runner.inspections).toHaveLength(2)
        expect(f.runner.launches).toHaveLength(2)
        expect(f.reservations().map(r => r.state)).toEqual(['failed', 'active'])
    } finally { f.db.close() }
})

it('an earlier attempt that is still unknown blocks a new one, with nothing started', async () => {
    const f = fixture(); try {
        await f.restored()
        f.runner.launch = 'throw'; f.runner.inspect = 'unknown_attempt'; await f.action('resume')
        for (const inspect of ['unknown_attempt', 'starting', 'absent'] as const) {
            f.runner.inspect = inspect
            const response = await f.action('resume')
            expect(response.status).toBe(409)
            expect((await response.json() as any).error).toContain('not settled yet')
        }
        // A Runner that cannot answer the inspection leaves the attempt unsettled: refused, never launched around.
        f.runner.inspect = 'throw'
        const unreachable = await f.action('resume')
        expect(unreachable.status).toBe(409)
        expect((await unreachable.json() as any).error).toContain('An earlier resume is unfinished')
        expect(warnings.some(w => String(w[1]).includes('"phase":"inspect"') && String(w[1]).includes('Runner unreachable'))).toBe(true)
        expect(f.runner.launches).toHaveLength(1)
        expect(f.member()).toMatchObject({ state: 'offline' })
    } finally { f.db.close() }
})

it('an earlier attempt that turns out to be running is adopted, never started a second time', async () => {
    const f = fixture(); try {
        await f.restored()
        f.runner.launch = 'unknown'; f.runner.inspect = 'starting'
        const first = await f.action('resume')
        expect((await first.json() as any).resumed).toBe(false)
        expect(f.broadcasts).toHaveLength(0)
        f.runner.inspect = 'bound'
        const second = await f.action('resume')
        expect(second.status).toBe(200)
        expect(await second.json()).toMatchObject({ resumed: true, adoptedCommandId: f.reservations()[0]!.command_id })
        expect(f.runner.launches).toHaveLength(1)
        expect(f.member()).toMatchObject({ state: 'ready' })
        f.expectLiveJoin(f.reservations()[0]!.command_id)
    } finally { f.db.close() }
})

it('an attempt that was reserved but never dispatched (Hub stopped in between) is finished, not stranded', async () => {
    const f = fixture(); try {
        await f.restored()
        const stranded = crypto.randomUUID()
        f.rooms.native.reservePermanentResume(f.ns, f.room.id, 1, f.child.member.id, stranded, f.member()!.controlEpoch)
        const response = await f.action('resume')
        expect(response.status).toBe(200)
        expect(f.runner.launches.map(l => l.commandId)).toEqual([stranded])
        expect(f.member()).toMatchObject({ state: 'ready' })
    } finally { f.db.close() }
})

it('after three failures in ten minutes the Manager is told to report to the owner instead of retrying', async () => {
    const f = fixture(); try {
        await f.restored()
        f.runner.launch = 'throw'
        for (let attempt = 0; attempt < 3; attempt++) expect((await (await f.action('resume')).json() as any).resumed).toBe(false)
        const fourth = await f.action('resume')
        expect(fourth.status).toBe(409)
        expect((await fourth.json() as any).error).toContain('report it to the owner')
        expect(f.runner.launches).toHaveLength(3)
    } finally { f.db.close() }
})

it('the owner delegation switch and provider limits still gate a Manager resume', async () => {
    const f = fixture(); try {
        await f.restored()
        const { revision, policy } = f.rooms.native.getDelegationPolicy(f.ns, f.room.id)
        f.rooms.native.setDelegationPolicy(f.ns, f.room.id, 1, revision, { ...policy, managerMayCreateTaskAgents: false })
        const refused = await f.action('resume')
        expect(refused.status).toBe(409)
        expect(f.runner.launches).toHaveLength(0)
    } finally { f.db.close() }
})

it('two calls with the same commandId share one attempt; another command for the same Agent is refused meanwhile', async () => {
    const f = fixture(); try {
        await f.restored()
        f.runner.launchDelayMs = 60
        const commandId = crypto.randomUUID()
        const first = f.action('resume', commandId)
        const joined = f.action('resume', commandId)
        const other = f.action('resume')
        const [a, b, c] = await Promise.all([first, joined, other])
        expect([a.status, b.status]).toEqual([200, 200])
        expect(c.status).toBe(409)
        expect((await c.json() as any).error).toContain('already running')
        expect(f.runner.launches).toHaveLength(1)
        expect(f.reservations().map(r => r.state)).toEqual(['active'])
    } finally { f.db.close() }
})

it('ROOM_AGENT_V1 through room_post can resume for tools whose schema was loaded before resume existed', async () => {
    const f = fixture(); try {
        await f.restored()
        const response = await f.post('room-tools/post', { commandId: crypto.randomUUID(), text: `ROOM_AGENT_V1 ${JSON.stringify({ action: 'resume', agent: 'alex' })}` })
        expect(response.status).toBe(200)
        expect(await response.json()).toMatchObject({ resumed: true })
        expect(f.runner.launches).toHaveLength(1)
    } finally { f.db.close() }
})

it('the owner Resume button no longer stops at "check the earlier attempt": the Morgan sequence now completes', async () => {
    const f = fixture(); try {
        await f.restored()
        f.runner.launch = 'throw'; f.runner.inspect = 'throw'
        const first = await f.ownerResume()
        expect(first.status).toBe(503)
        expect(f.reservations().map(r => r.state)).toEqual(['unknown_attempt'])

        f.runner.launch = 'bound'; f.runner.inspect = 'failed'
        const second = await f.ownerResume()
        expect(second.status).toBe(200)
        expect(await second.json()).toMatchObject({ member: { id: f.child.member.id, state: 'ready' } })
        expect(f.reservations().map(r => r.state)).toEqual(['failed', 'active'])
        expect(f.runner.inspections).toHaveLength(2)
    } finally { f.db.close() }
})

it('the owner path still refuses an unsettled attempt it cannot prove, and repeats of one command do not start twice', async () => {
    const f = fixture(); try {
        await f.restored()
        f.runner.launch = 'throw'; f.runner.inspect = 'unknown_attempt'
        await f.ownerResume()
        const refused = await f.ownerResume()
        expect(refused.status).toBe(409)
        expect(f.runner.launches).toHaveLength(1)

        f.runner.inspect = 'failed'; f.runner.launch = 'bound'
        const commandId = crypto.randomUUID()
        const [a, b] = await Promise.all([f.ownerResume(commandId), f.ownerResume(commandId)])
        expect([a.status, b.status]).toEqual([200, 200])
        expect(f.runner.launches).toHaveLength(2)
        f.expectLiveJoin(commandId)
    } finally { f.db.close() }
})


it('lets only the owner change the standing setting and preserves the enrolled session and launch record', async () => {
    const f = fixture()
    try {
        const member = f.member()!
        const version = f.roomVersion()
        const before = f.rooms.native.getReservation(f.ns, f.room.id, f.child.r.commandId)!
        const delivered = f.rooms.postHumanMessage(f.ns, f.room.id, 1, {
            commandId: crypto.randomUUID(), text: '@alex Keep this queued', recipientIds: [member.id]
        }).deliveries[0]!
        expect((await f.setStanding(true, member, version, { uid: '2' })).status).toBe(403)
        expect((await f.setStanding(true, member, version, { origin: 'https://outside.test' })).status).toBe(403)
        expect((await f.setStanding(false, f.manager.member)).status).toBe(409)
        expect((await f.setStanding(true, { ...member, controlEpoch: member.controlEpoch + 1 })).status).toBe(409)
        const promoted = await f.setStanding(true, member, version)
        expect(promoted.status).toBe(200)
        expect(await promoted.json()).toEqual({ lifecycle: 'permanent', rosterVersion: version + 1 })
        expect((await f.setStanding(true)).status).toBe(200)
        expect(f.roomVersion()).toBe(version + 1)
        const state = await f.app.request(`/api/rooms/${f.room.id}/native/state`)
        const { members } = await state.json() as { members: Array<{ id: string }> }
        expect(members.find(item => item.id === member.id)).toMatchObject({
            sessionId: member.sessionId, profile: { lifecycle: 'permanent', revision: 1 }
        })
        expect((await f.setStanding(false, member, version)).status).toBe(409)
        expect((await f.action('archive')).status).toBe(401)
        expect((await f.action('delete')).status).toBe(401)
        expect((await f.action('resume')).status).toBe(401)
        expect(f.rooms.native.getReservation(f.ns, f.room.id, before.commandId)).toEqual(before)
        expect(f.rooms.readForWorker(f.child.issue.token, 0, 10).events.length).toBeGreaterThan(0)
        expect(f.db.prepare('SELECT state FROM room_deliveries WHERE id=?').get(delivered.id)).toEqual({ state: 'pending' })

        expect((await f.setStanding(false)).status).toBe(200)
        expect(f.rooms.native.getAgentProfile(f.ns, f.room.id, member.id)?.lifecycle).toBe('task')
        expect(f.member()).toEqual(member)
        expect((await f.action('resume')).status).toBe(200)
        expect((await f.setStanding(false, f.standing.member)).status).toBe(200)
        expect((await f.action('delete', crypto.randomUUID(), 'robin')).status).toBe(401)
        expect(f.runner.launches).toHaveLength(0)
    } finally { f.db.close() }
})

it('uses the saved setting for boot recovery even when the original launch was temporary', async () => {
    const f = fixture()
    try {
        const previousBoot = 'darwin:11111111-1111-4111-8111-111111111111'
        const nextBoot = 'darwin:22222222-2222-4222-8222-222222222222'
        f.db.exec('ALTER TABLE machines ADD COLUMN metadata TEXT')
        f.db.prepare("UPDATE machines SET metadata=? WHERE id='runner'").run(JSON.stringify({ nativeBootId: nextBoot }))
        f.db.prepare("UPDATE sessions SET metadata=json_set(metadata,'$.nativeBootId',?,'$.lifecycleState','running')")
            .run(previousBoot)
        const recover = (member: typeof f.child.member) =>
            f.rooms.native.reserveBootRecovery(f.ns, f.room.id, member.id, member.controlEpoch, nextBoot)
        expect((await f.setStanding(false, f.standing.member)).status).toBe(200)
        expect(() => recover(f.standing.member)).toThrow('Automatic recovery identity')
        expect(() => recover(f.child.member)).toThrow('Automatic recovery identity')
        expect((await f.setStanding(true)).status).toBe(200)
        const { reservation } = recover(f.child.member)
        const original = f.rooms.native.getReservation(f.ns, f.room.id, f.child.r.commandId)!
        expect(original.lifecycle).toBe('task')
        expect(reservation).toMatchObject({
            lifecycle: 'permanent',
            resume: { nativeSessionId: original.nativeSessionKey, providerStoreFingerprint: original.providerStoreFingerprint }
        })
        expect((await f.setStanding(false)).status).toBe(409)
    } finally { f.db.close() }
})

it('changes a stopped Agent in place and uses the new setting on explicit resume', async () => {
    const f = fixture()
    try {
        expect((await f.action('archive')).status).toBe(200)
        expect((await f.setStanding(true)).status).toBe(409)
        expect((await f.action('restore')).status).toBe(200)
        expect((await f.setStanding(true)).status).toBe(200)
        expect(f.member()).toMatchObject({ state: 'offline', sessionId: f.child.member.sessionId })
        expect((await f.action('resume')).status).toBe(401)
        expect((await f.ownerResume()).status).toBe(200)
        expect(f.runner.launches).toHaveLength(1)
        const resume = f.rooms.native.getReservation(f.ns, f.room.id, f.runner.launches[0].commandId)
        expect(resume).toMatchObject({ lifecycle: 'permanent', hapiSessionId: f.child.member.sessionId })
    } finally { f.db.close() }
})

// T-208 / D-084: a start has three outcomes. A failure the Runner can prove is never left "unknown", every
// failure leaves a reason, and no open start outlives its Agent.

const startEvents = (f: ReturnType<typeof fixture>) => f.rooms.listEvents(f.ns, f.room.id, 0, 200).events
    .filter(event => event.kind === 'member_controlled' && /failed$/.test(String(event.payload.action)))

it('a start the Runner can prove failed is settled in the same call, with one event naming the Agent', async () => {
    const f = fixture(); try {
        await f.restored()
        f.runner.launch = 'unknown'; f.runner.inspect = 'failed'
        const manager = await f.action('resume')
        expect(manager.status).toBe(200)
        expect(await manager.json()).toMatchObject({ resumed: false, state: 'not_started', settled: true })
        expect(f.reservations().map(r => r.state)).toEqual(['failed'])
        expect(f.runner.launches).toHaveLength(1)
        const events = startEvents(f)
        expect(events).toHaveLength(1)
        expect(events[0]!.payload).toMatchObject({ action: 'Agent resume failed', memberId: f.child.member.id,
            launchCommandId: f.reservations()[0]!.command_id, proof: 'verified_exit' })

        const owner = await f.ownerResume()
        expect(owner.status).toBe(409)
        expect(await owner.json()).toMatchObject({ current: { state: 'failed', launchFailed: true } })
        expect(f.reservations().map(r => r.state)).toEqual(['failed', 'failed'])
        expect(startEvents(f)).toHaveLength(2)
        expect(f.member()).toMatchObject({ state: 'offline' })
    } finally { f.db.close() }
})

it('an Agent with an open start cannot be removed or archived until the Runner settles it', async () => {
    const f = fixture(); try {
        await f.restored()
        f.runner.launch = 'throw'; f.runner.inspect = 'unknown_attempt'
        await f.ownerResume()
        expect(f.reservations().map(r => r.state)).toEqual(['unknown_attempt'])
        const path = (name: string) => `/api/rooms/${f.room.id}/native/agents/${f.child.member.id}/${name}`
        const call = (name: string) => f.app.request(path(name), { method: 'POST', headers: { 'content-type': 'application/json', origin: 'http://localhost' },
            body: JSON.stringify({ commandId: crypto.randomUUID(), expectedControlEpoch: f.member()!.controlEpoch }) })
        for (const name of ['remove-stopped', 'archive-stopped']) {
            const refused = await call(name)
            expect(refused.status).toBe(409)
            expect((await refused.json() as any).error).toContain('still unconfirmed')
        }
        expect(f.member()).toMatchObject({ state: 'offline' })
        expect(f.reservations().map(r => r.state)).toEqual(['unknown_attempt'])

        f.runner.inspect = 'failed'
        const removed = await call('remove-stopped')
        expect(removed.status).toBe(200)
        expect(f.member()).toBeUndefined()
        expect(f.reservations().map(r => r.state)).toEqual(['failed'])
        expect(f.runner.launches).toHaveLength(1)
    } finally { f.db.close() }
})

it('the Manager cannot delete an Agent around an open start either', async () => {
    const f = fixture(); try {
        await f.restored()
        f.runner.launch = 'throw'; f.runner.inspect = 'unknown_attempt'
        await f.ownerResume()
        const refused = await f.action('delete')
        expect(refused.status).toBe(409)
        expect((await refused.json() as any).error).toContain('still unconfirmed')
        expect(f.member()).toMatchObject({ state: 'offline' })
        f.runner.inspect = 'failed'
        expect((await f.action('delete')).status).toBe(200)
        expect(f.member()).toBeUndefined()
        expect(f.reservations().map(r => r.state)).toEqual(['failed'])
    } finally { f.db.close() }
})

it('a start left open by an Agent removed under the old rules is closed by the sweep on the same Runner proof', async () => {
    const f = fixture(); try {
        await f.restored()
        f.runner.launch = 'throw'; f.runner.inspect = 'unknown_attempt'
        await f.ownerResume()
        // What v188 did: the member left the roster while its resume was still unknown.
        f.db.prepare("UPDATE room_members SET state='removed',control_epoch=control_epoch+1 WHERE id=?").run(f.child.member.id)
        expect(f.reservations().map(r => r.state)).toEqual(['unknown_attempt'])
        const recovery = new NativeRoomRecovery(f.rooms, () => f.engine)

        await recovery.settleUnknownStarts(f.engine)
        expect(f.reservations().map(r => r.state)).toEqual(['unknown_attempt'])
        const asked = f.runner.inspections.length
        // Unanswered: not asked again at once, only after the backoff or a Runner restart.
        await recovery.settleUnknownStarts(f.engine)
        expect(f.runner.inspections).toHaveLength(asked)

        f.runner.inspect = 'failed'; f.runner.startedAt = 2
        await recovery.settleUnknownStarts(f.engine)
        expect(f.runner.inspections).toHaveLength(asked + 1)
        expect(f.reservations().map(r => r.state)).toEqual(['failed'])
        expect(f.runner.launches).toHaveLength(1)
        await recovery.settleUnknownStarts(f.engine)
        expect(f.runner.inspections).toHaveLength(asked + 1)
    } finally { f.db.close() }
})

it('the sweep adopts a start that turns out to be running, and never treats a wrong proof as an exit', async () => {
    const f = fixture(); try {
        await f.restored()
        f.runner.launch = 'unknown'; f.runner.inspect = 'starting'
        await f.ownerResume()
        const recovery = new NativeRoomRecovery(f.rooms, () => f.engine)
        f.runner.inspect = 'bound'
        await recovery.settleUnknownStarts(f.engine)
        expect(f.reservations().map(r => r.state)).toEqual(['active'])
        expect(f.member()).toMatchObject({ state: 'ready' })
        expect(f.runner.launches).toHaveLength(1)

        // A proof for another session must not close an attempt.
        const g = fixture(); try {
            await g.restored()
            g.runner.launch = 'throw'; g.runner.inspect = 'unknown_attempt'
            await g.ownerResume()
            const attempt = g.rooms.native.getReservation(g.ns, g.room.id, g.reservations()[0]!.command_id)!
            expect(() => g.rooms.native.settleExitedResume(g.ns, { roomId: g.room.id, commandId: attempt.commandId, memberId: attempt.memberId,
                launchNonce: attempt.launchNonce, provider: 'codex', nativeSessionKey: attempt.resume!.nativeSessionId,
                providerStoreFingerprint: attempt.resume!.providerStoreFingerprint, hapiSessionId: crypto.randomUUID(),
                machineId: 'runner', runnerGeneration: 'generation', reason: 'verified_exit' })).toThrow('differs from the current fixed Agent identity')
            expect(g.reservations().map(r => r.state)).toEqual(['unknown_attempt'])
        } finally { g.db.close() }
    } finally { f.db.close() }
})

// T-208 phase B: the Runner's explanation travels with the settlement, and a lost saved session is known before anyone presses Resume.
const explain = (f: ReturnType<typeof fixture>, code: string | null, calls: any[] = []) => {
    (f.engine as any).nativeRoomDiagnostics = async (request: any) => {
        calls.push(request)
        if (code === 'throw') throw new Error('RPC method not registered')
        return { launches: (request.launches ?? []).map((l: any) => ({ ...l, reason: code ? { code, phase: 'preflight', message: 'Exact saved Claude session is unavailable in this workspace', at: 5 } : null })),
            identities: (request.identities ?? []).map((i: any) => ({ nativeSessionId: i.nativeSessionId, health: code === 'session_lost' ? 'lost' : 'resumable' })) }
    }
    return calls
}

it('carries the Runner\'s reason into the Room event, the owner\'s answer and the Manager\'s result', async () => {
    const f = fixture(); try {
        await f.restored()
        const calls = explain(f, 'session_lost')
        f.runner.launch = 'unknown'; f.runner.inspect = 'failed'
        const manager = await (await f.action('resume')).json() as any
        expect(manager).toMatchObject({ resumed: false, state: 'not_started', settled: true, reasonCode: 'session_lost', reasonKind: 'permanent' })
        expect(manager.next).toContain('cannot be resumed')
        expect(manager.reason).toContain('no longer exists on this computer')
        expect(startEvents(f)[0]!.payload).toMatchObject({ action: 'Agent resume failed', proof: 'verified_exit', reason: { code: 'session_lost', phase: 'preflight' } })
        expect(calls[0]).toMatchObject({ namespace: 'test', machineId: 'runner', launches: [{ roomId: f.room.id, commandId: f.reservations()[0]!.command_id }] })
        expect(f.rooms.native.startFailureReasons(f.room.id).get(f.reservations()[0]!.command_id)?.code).toBe('session_lost')

        explain(f, 'session_in_use')
        const owner = await f.ownerResume()
        expect(owner.status).toBe(409)
        const body = await owner.json() as any
        expect(body.current.reason).toMatchObject({ code: 'session_in_use', kind: 'transient' })
        expect(body.error).toContain('still held by another process')
    } finally { f.db.close() }
})

it('settles exactly as before when the Runner cannot explain: older Runner, no answer, or no reason on record', async () => {
    for (const code of ['throw', null]) {
        const f = fixture(); try {
            await f.restored()
            explain(f, code)
            f.runner.launch = 'unknown'; f.runner.inspect = 'failed'
            const manager = await (await f.action('resume')).json() as any
            expect(manager).toMatchObject({ resumed: false, state: 'not_started', settled: true })
            expect(manager.reasonCode).toBeUndefined()
            expect(f.reservations().map(r => r.state)).toEqual(['failed'])
            expect(startEvents(f)[0]!.payload.reason).toBeUndefined()
        } finally { f.db.close() }
    }
})

it('learns from the Runner which stopped Agents have lost their saved session, and forgets the answer once they run', async () => {
    const f = fixture(); try {
        await f.restored()
        const recovery = new NativeRoomRecovery(f.rooms, () => f.engine)
        const stopped = f.rooms.native.listStoppedIdentities()
        expect(stopped.map(item => item.memberId)).toEqual([f.child.member.id])
        expect(stopped[0]).toMatchObject({ namespace: 'test', machineId: 'runner', provider: 'codex', providerStoreFingerprint: 'a'.repeat(64) })
        expect(f.rooms.native.getIdentityHealth(f.child.member.id)).toBeNull()

        const calls = explain(f, 'session_lost')
        await recovery.refreshIdentityHealth(f.engine)
        expect(calls[0].identities).toEqual([{ provider: 'codex', workspace: stopped[0]!.workspace, nativeSessionId: stopped[0]!.nativeSessionId, providerStoreFingerprint: 'a'.repeat(64) }])
        expect(f.rooms.native.getIdentityHealth(f.child.member.id)).toBe('lost')
        // A Runner that stops answering does not erase what it said.
        explain(f, 'throw')
        await recovery.refreshIdentityHealth(f.engine)
        expect(f.rooms.native.getIdentityHealth(f.child.member.id)).toBe('lost')
        // Nothing in the database changed: health is an observation, not lifecycle state.
        expect(f.member()).toMatchObject({ state: 'offline' })

        explain(f, null)
        f.runner.launch = 'bound'
        expect((await f.ownerResume()).status).toBe(200)
        await recovery.refreshIdentityHealth(f.engine)
        expect(f.rooms.native.listStoppedIdentities()).toEqual([])
        expect(f.rooms.native.getIdentityHealth(f.child.member.id)).toBeNull()
    } finally { f.db.close() }
})

// T-208 phase C: the executable model (D-084 I1–I6). Random sequences of owner and Manager actions against the real
// RoomStore and routes, with a Runner whose every answer is chosen at random: started, proven failed, unknown, reply lost.
// The invariants are checked after every step. The same model with the removal guard disabled (what v188 did) must fail.
function lifecycleModel(seed: number, sequences: number, steps: number, oldWiring = false) {
    let state = seed >>> 0
    const random = () => { state = (state + 0x6D2B79F5) >>> 0; let t = state; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296 }
    const pick = <T,>(items: readonly T[]) => items[Math.floor(random() * items.length)]!
    return (async () => {
        const violations: string[] = []
        let resumes = 0, removed = 0, settledBySweep = 0
        for (let sequence = 0; sequence < sequences; sequence++) {
            const f = fixture()
            const recovery = new NativeRoomRecovery(f.rooms, () => f.engine)
            if (oldWiring) (f.rooms.native as any).unsettledAttempts = () => []
            const open = () => (f.db.prepare("SELECT COUNT(*) n FROM room_native_task_reservations WHERE member_id=? AND state IN ('starting','unknown_attempt')").get(f.child.member.id) as { n: number }).n
            const call = (name: string) => f.app.request(`/api/rooms/${f.room.id}/native/agents/${f.child.member.id}/${name}`, { method: 'POST',
                headers: { 'content-type': 'application/json', origin: 'http://localhost' }, body: JSON.stringify({ commandId: crypto.randomUUID(), expectedControlEpoch: f.member()?.controlEpoch ?? 0 }) })
            const trace: string[] = []
            const check = (status: number | null) => {
                const fail = (rule: string) => { if (violations.length < 5) violations.push(`${rule} after [${trace.join(' > ')}]`) }
                if (status !== null && status >= 500 && status !== 503) fail(`server error ${status}`)
                if (open() > 1) fail('I1 more than one open start for one Agent')
                if (!f.member() && open() > 0) fail('I4 an Agent left the Room with an open start')
                const failed = f.reservations().filter(r => r.state === 'failed')
                const events = startEvents(f).map(event => event.payload.launchCommandId)
                for (const r of failed) if (events.filter(id => id === r.command_id).length !== 1) fail('I3 a settled failure without exactly one event')
                const perCommand = new Map<string, number>()
                for (const launch of f.runner.launches) perCommand.set(launch.commandId, (perCommand.get(launch.commandId) ?? 0) + 1)
                if ([...perCommand.values()].some(count => count > 1)) fail('I5 one command launched twice')
                if (f.member()?.state === 'ready' && open() > 0) fail('I2 a running Agent with an open start')
            }
            try {
                await f.restored()
                for (let step = 0; step < steps; step++) {
                    // Once the Agent has left the Room only the Runner and the sweep can still act on what it left behind.
                    const op = f.member() ? pick(['ownerResume', 'managerResume', 'ownerResume', 'managerResume', 'ownerResume', 'archive', 'restore', 'archive', 'restore', 'remove', 'managerDelete', 'sweep', 'sweep', 'sweep', 'runnerRestart', 'runnerRestart'] as const)
                        : pick(['sweep', 'runnerRestart'] as const)
                    f.runner.launch = pick(['bound', 'unknown', 'throw'] as const)
                    f.runner.inspect = pick(['failed', 'failed', 'unknown_attempt', 'bound', 'throw'] as const)
                    trace.push(`${op}(${f.runner.launch}/${f.runner.inspect})`)
                    let status: number | null = null
                    if (op === 'ownerResume') { resumes++; status = (await f.ownerResume()).status }
                    else if (op === 'managerResume') { resumes++; status = (await f.action('resume')).status }
                    else if (op === 'archive' || op === 'restore') status = (await f.action(op)).status
                    else if (op === 'remove') { status = (await call('remove-stopped')).status; if (status === 200) removed++ }
                    else if (op === 'managerDelete') { status = (await f.action('delete')).status; if (status === 200) removed++ }
                    else if (op === 'runnerRestart') f.runner.startedAt++
                    else { const before = open(); await recovery.settleUnknownStarts(f.engine); settledBySweep += before - open() }
                    check(status)
                }
                // Liveness: once the Runner can answer, nothing stays unknown.
                f.runner.inspect = 'failed'; f.runner.startedAt++
                trace.push('final sweep')
                await recovery.settleUnknownStarts(f.engine)
                if (open() > 0) violations.push(`I2 an open start survived an answering Runner after [${trace.join(' > ')}]`)
                check(null)
            } finally { f.db.close() }
        }
        return { violations, resumes, removed, settledBySweep }
    })()
}

let modelRun: unknown
it('holds the lifecycle invariants over random sequences of actions and Runner answers', async () => {
    const quiet = console.log, quietWarn = console.warn; console.log = () => {}; console.warn = () => {}
    try {
        const result = await lifecycleModel(20261224, 150, 30)
        expect(result.violations).toEqual([])
        modelRun = result
        // The run really exercised the paths it claims to gate.
        expect(result.resumes).toBeGreaterThan(300)
        expect(result.removed).toBeGreaterThan(20)
        expect(result.settledBySweep).toBeGreaterThan(8)
    } finally { console.log = quiet; console.warn = quietWarn; console.log('[lifecycle-model]', JSON.stringify(modelRun)) }
}, 120_000)

it('the same model rejects the v188 wiring, where an Agent could leave with an open start', async () => {
    const quiet = console.log, quietWarn = console.warn; console.log = () => {}; console.warn = () => {}
    try {
        const result = await lifecycleModel(20261224, 150, 30, true)
        expect(result.violations.some(v => v.startsWith('I4'))).toBe(true)
    } finally { console.log = quiet; console.warn = quietWarn }
}, 120_000)
