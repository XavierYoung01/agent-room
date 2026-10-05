import { afterEach, describe, expect, it } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RoomStore } from './store'
import { RoomTermination } from './roomTermination'

const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })
const uuid = () => crypto.randomUUID()
const waitFor = async (condition: () => boolean) => {
    for (let i = 0; i < 50; i++) { if (condition()) return; await new Promise(resolve => setTimeout(resolve, 10)) }
    throw new Error('Timed out waiting for termination result')
}

function fixture(fetcher: typeof fetch, quiesce: () => Promise<void> = async () => {}) {
    const dir = mkdtempSync(join(tmpdir(), 'room-terminate-service-'))
    dirs.push(dir)
    const tokenFile = join(dir, 'wt-token')
    writeFileSync(tokenFile, 'fixture-secret', { mode: 0o600 })
    const db = new Database(':memory:')
    const store = new RoomStore(db)
    const notices: string[] = []
    const room = store.createRoom('test', 1, { commandId: uuid(), name: 'Fixture Room', directory: '', arrangement: '' }).snapshot.room
    const external = store.addMember('test', room.id, 1, { commandId: uuid(), kind: 'worker',
        displayName: 'External', role: 'Other task', provider: 'codex', machineId: 'web-terminal:tab-external', state: 'ready',
        capabilities: { message: 'exact', interrupt: 'exact', resume: 'exact', takeover: 'exact' } }).member
    const service = new RoomTermination(store, { internalUrl: 'http://wt.invalid', tokenFile, fetcher, quiesce,
        onEvent: (_, event) => notices.push(event.id) })
    return { db, store, room, external, service, notices }
}

function wtFetcher(roomId: () => string, memberId: () => string, onTerminate: () => Response = () => Response.json({ state: 'stopped' })) {
    return (async (url: string) => {
        if (url.endsWith('/capabilities')) return Response.json({ owned_room_terminate_v1: true })
        if (url.includes('/room-inventory/')) return Response.json({ room_id: roomId(), instance_id: 'test-instance', tabs: [] })
        if (url.endsWith('/termination-preflight')) return Response.json({
            kind: 'manager', room_id: roomId(), member_id: memberId(), integration_key: `agent-room-manager:${roomId()}`,
            generation: 1, instance_id: 'test-instance', state: 'never-created', tab_id: null, observer_present: false
        })
        if (url.endsWith('/terminate')) return onTerminate()
        return new Response('{}', { status: 404 })
    }) as typeof fetch
}

describe('owner Room termination service', () => {
    it('uses a fenced WT result to resolve unknown Manager launch and replays one command', async () => {
        let calls = 0
        const fetcher = (async (url: string) => {
            if (url.endsWith('/managers/resolve-unknown')) {
                calls++
                return Response.json({ state: 'failed', reason: 'fenced before generation claim' })
            }
            return new Response('{}', { status: 404 })
        }) as typeof fetch
        const f = fixture(fetcher)
        const launchId = uuid(), resolveId = uuid()
        f.store.reserveManagerLaunch('test', f.room.id, 1, launchId, 'start')
        f.store.finishManagerLaunch('test', f.room.id, launchId, 'unknown')
        expect(await f.service.resolveUnknownManager('test', f.room.id, 1, resolveId,
            'RESOLVE MANAGER LAUNCH')).toEqual({ state: 'failed', tabId: null })
        expect(await f.service.resolveUnknownManager('test', f.room.id, 1, resolveId,
            'RESOLVE MANAGER LAUNCH')).toEqual({ state: 'failed', tabId: null })
        expect(calls).toBe(1)
        expect(f.store.unknownManagerLaunch('test', f.room.id, 1)).toBeNull()
        f.db.close()
    })
    it('persists an untracked WT tab and requires explicit owner acceptance without killing it', async () => {
        let roomId = '', memberId = '', stops = 0
        const foreignKey = () => `agent-room-worker:${roomId}:${uuid()}`
        let unknownKey = ''
        const fetcher = (async (url: string) => {
            if (url.endsWith('/capabilities')) return Response.json({ owned_room_terminate_v1: true })
            if (url.includes('/room-inventory/')) return Response.json({ room_id: roomId, instance_id: 'test-instance',
                tabs: [{ integration_key: unknownKey, tab_id: 'tab-123456789abc', tmux_session: 'wt-foreign' }] })
            if (url.endsWith('/termination-preflight')) return Response.json({ kind: 'manager', room_id: roomId,
                member_id: memberId, integration_key: `agent-room-manager:${roomId}`, generation: 1,
                instance_id: 'test-instance', state: 'never-created', tab_id: null, observer_present: false })
            if (url.endsWith('/terminate')) { stops++; return Response.json({ state: 'stopped' }) }
            return new Response('{}', { status: 404 })
        }) as typeof fetch
        const f = fixture(fetcher)
        roomId = f.room.id; memberId = f.room.managerMemberId; unknownKey = foreignKey()
        const impact = await f.service.impact('test', roomId, 1)
        expect(impact.anomalies.map(item => item.integrationKey)).toEqual([unknownKey])
        await f.service.start('test', roomId, 1, { commandId: uuid(), confirmation: f.room.name,
            stopConfirmation: 'STOP ROOM AGENTS', expectedRosterVersion: impact.rosterVersion,
            expectedDecisionGeneration: impact.decisionGeneration, targetDigest: impact.targetDigest })
        await waitFor(() => f.store.getTerminationJob('test', roomId, 1)?.targets[0]?.state === 'stopped')
        expect(stops).toBe(1)
        expect(f.store.getSnapshot('test', roomId).room.lifecycleState).toBe('deleting')
        expect(f.store.getTerminationJob('test', roomId, 1)?.anomalies[0]?.state).toBe('blocked')
        await f.service.acceptAnomaly('test', roomId, 1, unknownKey, uuid(), 'ACCEPT UNCONFIRMED CLEANUP')
        await waitFor(() => f.store.getSnapshot('test', roomId).room.lifecycleState === 'closed')
        expect(stops).toBe(1)
        expect(f.store.getTerminationJob('test', roomId, 1)?.anomalies[0]?.state).toBe('unresolved-by-owner')
        f.db.close()
    })

    it('detects a new untracked tab at the final inventory rather than closing', async () => {
        let roomId = '', memberId = '', inventoryCalls = 0
        const fetcher = (async (url: string) => {
            if (url.endsWith('/capabilities')) return Response.json({ owned_room_terminate_v1: true })
            if (url.includes('/room-inventory/')) {
                inventoryCalls++
                return Response.json({ room_id: roomId, instance_id: 'test-instance', tabs: inventoryCalls >= 4
                    ? [{ integration_key: `agent-room-worker:${roomId}:${uuid()}`, tab_id: 'tab-123456789abc', tmux_session: 'wt-late' }]
                    : [] })
            }
            if (url.endsWith('/termination-preflight')) return Response.json({ kind: 'manager', room_id: roomId,
                member_id: memberId, integration_key: `agent-room-manager:${roomId}`, generation: 1,
                instance_id: 'test-instance', state: 'never-created', tab_id: null, observer_present: false })
            if (url.endsWith('/terminate')) return Response.json({ state: 'stopped' })
            return new Response('{}', { status: 404 })
        }) as typeof fetch
        const f = fixture(fetcher)
        roomId = f.room.id; memberId = f.room.managerMemberId
        const impact = await f.service.impact('test', roomId, 1)
        await f.service.start('test', roomId, 1, { commandId: uuid(), confirmation: f.room.name,
            stopConfirmation: 'STOP ROOM AGENTS', expectedRosterVersion: impact.rosterVersion,
            expectedDecisionGeneration: impact.decisionGeneration, targetDigest: impact.targetDigest })
        await waitFor(() => Boolean(f.store.getTerminationJob('test', roomId, 1)?.anomalies.length))
        expect(f.store.getSnapshot('test', roomId).room.lifecycleState).toBe('deleting')
        f.db.close()
    })
    it('stops only exact owned targets, freezes Room before WT call and leaves attachments intact', async () => {
        let roomId = '', memberId = '', stopCalls = 0, stateAtStop = ''
        let f: ReturnType<typeof fixture>
        const fetcher = wtFetcher(() => roomId, () => memberId, () => {
            stopCalls++
            stateAtStop = f.store.getSnapshot('test', roomId).room.lifecycleState
            return Response.json({ state: 'stopped' })
        })
        f = fixture(fetcher)
        roomId = f.room.id; memberId = f.room.managerMemberId
        const impact = await f.service.impact('test', roomId, 1)
        expect(impact.targets).toHaveLength(1)
        const job = await f.service.start('test', roomId, 1, { commandId: uuid(), confirmation: f.room.name,
            stopConfirmation: 'STOP ROOM AGENTS', expectedRosterVersion: impact.rosterVersion,
            expectedDecisionGeneration: impact.decisionGeneration, targetDigest: impact.targetDigest })
        await waitFor(() => f.store.getTerminationJob('test', roomId, 1)?.state === 'complete')
        expect(job.targets).toHaveLength(1)
        expect(stopCalls).toBe(1)
        expect(stateAtStop).toBe('deleting')
        expect(f.store.getSnapshot('test', roomId).members.find(member => member.id === f.external.id)?.state).toBe('ready')
        expect(f.store.getSnapshot('test', roomId).room.lifecycleState).toBe('closed')
        expect(f.notices).toHaveLength(4) // request, stopping, stopped, completed
        f.db.close()
    })

    it('fails before CAS if WT lacks exact capability or preflight ownership drifts', async () => {
        const old = fixture((async () => Response.json({ owned_room_terminate_v1: false })) as unknown as typeof fetch)
        await expect(old.service.impact('test', old.room.id, 1)).rejects.toThrow()
        expect(old.store.getSnapshot('test', old.room.id).room.lifecycleState).toBe('active')
        old.db.close()
        let roomId = '', memberId = ''
        const drift = fixture(wtFetcher(() => roomId, () => memberId))
        roomId = drift.room.id; memberId = uuid()
        await expect(drift.service.impact('test', roomId, 1)).rejects.toThrow('identity is uncertain')
        expect(drift.store.getSnapshot('test', roomId).room.lifecycleState).toBe('active')
        drift.db.close()
    })

    it('refuses CAS while a Manager launch or owned provisioning is unresolved', async () => {
        let roomId = '', memberId = ''
        const f = fixture(wtFetcher(() => roomId, () => memberId))
        roomId = f.room.id; memberId = roomId === '' ? '' : f.room.managerMemberId
        const impact = await f.service.impact('test', roomId, 1)
        const input = { commandId: uuid(), confirmation: f.room.name, stopConfirmation: 'STOP ROOM AGENTS' as const,
            expectedRosterVersion: impact.rosterVersion, expectedDecisionGeneration: impact.decisionGeneration,
            targetDigest: impact.targetDigest }
        f.db.prepare("UPDATE room_owned_tabs SET cleanup_state='provisioning' WHERE room_id=?").run(roomId)
        await expect(f.service.start('test', roomId, 1, input)).rejects.toThrow('unresolved')
        expect(f.store.getSnapshot('test', roomId).room.lifecycleState).toBe('active')
        f.db.prepare("UPDATE room_owned_tabs SET cleanup_state='active' WHERE room_id=?").run(roomId)
        f.store.reserveManagerLaunch('test', roomId, 1, uuid(), 'start')
        await expect(f.service.start('test', roomId, 1, input)).rejects.toThrow('unresolved')
        expect(f.store.getSnapshot('test', roomId).room.lifecycleState).toBe('active')
        f.db.close()
    })

    it('does not reserve deletion if exact WT preflight is unavailable', async () => {
        const f = fixture((async () => { throw new Error('socket unavailable') }) as unknown as typeof fetch)
        await expect(f.service.impact('test', f.room.id, 1)).rejects.toMatchObject({
            status: 503, code: 'terminal-unavailable'
        })
        expect(f.store.getSnapshot('test', f.room.id).room.lifecycleState).toBe('active')
        f.db.close()
    })

    it('fails closed against an old WT without the termination capability', async () => {
        const f = fixture((async () => new Response('{}', { status: 404 })) as unknown as typeof fetch)
        await expect(f.service.impact('test', f.room.id, 1)).rejects.toMatchObject({ status: 404 })
        expect(f.store.getTerminationJob('test', f.room.id, 1)).toBeNull()
        expect(f.store.getSnapshot('test', f.room.id).room.lifecycleState).toBe('active')
        f.db.close()
    })

    it('does not call WT when quiesce fails; keeps an auditable blocked target', async () => {
        let roomId = '', memberId = '', stops = 0
        const f = fixture(wtFetcher(() => roomId, () => memberId, () => { stops++; return Response.json({ state: 'stopped' }) }),
            async () => { throw new Error('unsettled send') })
        roomId = f.room.id; memberId = f.room.managerMemberId
        const impact = await f.service.impact('test', roomId, 1)
        await f.service.start('test', roomId, 1, { commandId: uuid(), confirmation: f.room.name,
            stopConfirmation: 'STOP ROOM AGENTS', expectedRosterVersion: impact.rosterVersion,
            expectedDecisionGeneration: impact.decisionGeneration, targetDigest: impact.targetDigest })
        await waitFor(() => f.store.getTerminationJob('test', roomId, 1)?.targets[0]?.state === 'blocked')
        expect(stops).toBe(0)
        expect(f.store.getTerminationJob('test', roomId, 1)?.targets[0]?.errorCode).toBe('in-flight-not-settled')
        f.db.close()
    })

    it('retries an unknown WT response using the same command and immutable target', async () => {
        let roomId = '', memberId = '', calls = 0
        const targets: string[] = []
        const fetcher = (async (url: string, init?: RequestInit) => {
            if (url.endsWith('/capabilities')) return Response.json({ owned_room_terminate_v1: true })
            if (url.includes('/room-inventory/')) return Response.json({ room_id: roomId, instance_id: 'test-instance', tabs: [] })
            if (url.endsWith('/termination-preflight')) return Response.json({
                kind: 'manager', room_id: roomId, member_id: memberId,
                integration_key: `agent-room-manager:${roomId}`, generation: 1,
                instance_id: 'test-instance', state: 'never-created', tab_id: null, observer_present: false
            })
            if (url.endsWith('/terminate')) {
                calls++
                targets.push(String(init?.body))
                if (calls === 1) throw new Error('response lost after WT committed')
                return Response.json({ state: 'stopped' })
            }
            return new Response('{}', { status: 404 })
        }) as unknown as typeof fetch
        const f = fixture(fetcher)
        roomId = f.room.id; memberId = f.room.managerMemberId
        const impact = await f.service.impact('test', roomId, 1)
        const commandId = uuid()
        await f.service.start('test', roomId, 1, { commandId, confirmation: f.room.name,
            stopConfirmation: 'STOP ROOM AGENTS', expectedRosterVersion: impact.rosterVersion,
            expectedDecisionGeneration: impact.decisionGeneration, targetDigest: impact.targetDigest })
        await waitFor(() => f.store.getTerminationJob('test', roomId, 1)?.targets[0]?.state === 'blocked')
        expect(f.store.getSnapshot('test', roomId).room.lifecycleState).toBe('deleting')
        f.service.retry('test', roomId, 1)
        await waitFor(() => f.store.getTerminationJob('test', roomId, 1)?.state === 'complete')
        expect(calls).toBe(2)
        expect(targets[0]).toBe(targets[1])
        expect(JSON.parse(targets[0]!).command_id).toBe(commandId)
        f.db.close()
    })
})
