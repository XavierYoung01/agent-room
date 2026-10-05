import { afterEach, describe, expect, it } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RoomStore } from './store'
import { WebTerminalOwnedWorkers } from './ownedWorkers'
import { terminationTargetDigest, type RoomTerminationTarget } from './store'

const temporary: string[] = []
afterEach(() => { for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true }) })

function fixture(fetcher: typeof fetch) {
    const root = mkdtempSync(join(tmpdir(), 'room-owned-test-'))
    temporary.push(root)
    const tokenFile = join(root, 'integration-token')
    const projectRoot = join(root, 'Projects')
    mkdirSync(projectRoot)
    writeFileSync(tokenFile, 'secret\n', { mode: 0o600 })
    const store = new RoomStore(new Database(':memory:'))
    const room = store.createRoom('account:test', 1, {
        commandId: crypto.randomUUID(), name: 'Owned test', directory: '', arrangement: ''
    }).snapshot.room
    const events: string[] = []
    const provisioner = new WebTerminalOwnedWorkers(store, {
        internalUrl: 'http://terminal.test', integrationTokenFile: tokenFile,
        roomWorkspaceRoot: join(root, 'room-workspaces'), projectRoots: [projectRoot], fetcher,
        onEvent: (_namespace, _roomId, eventId) => events.push(eventId)
    })
    return { store, room, provisioner, events, root, projectRoot }
}

const input = () => ({ commandId: crypto.randomUUID(), displayName: 'Claude Worker', role: 'Review',
    provider: 'claude' as const, permissionMode: 'default' as const, trustWorkspace: true as const })

describe('Room-owned worker provisioning', () => {
    it('keeps a durable provisioning fence until both late WT responses are bound', async () => {
        let enterPrepare!: () => void, releasePrepare!: () => void
        let enterLaunch!: () => void, releaseLaunch!: () => void
        const preparing = new Promise<void>(resolve => { enterPrepare = resolve })
        const prepared = new Promise<void>(resolve => { releasePrepare = resolve })
        const launching = new Promise<void>(resolve => { enterLaunch = resolve })
        const launched = new Promise<void>(resolve => { releaseLaunch = resolve })
        const fetcher = (async (url: string, init?: RequestInit) => {
            if (url.endsWith('/capabilities')) return Response.json({ protocol: 1, owned_workers: true, worker_delete: true })
            const body = JSON.parse(String(init?.body)) as { prepare_only?: boolean }
            if (body.prepare_only) { enterPrepare(); await prepared }
            else { enterLaunch(); await launched }
            return Response.json({ tab: { id: 'tab-llllllllllll' }, launched: !body.prepare_only }, { status: 201 })
        }) as typeof fetch
        const { store, room, provisioner } = fixture(fetcher)
        const pending = provisioner.create('account:test', room.id, 1, input())
        await preparing
        const worker = store.listProvisioningOwnedWorkers()[0]!
        const assertDeletionHeld = () => {
            const targets = store.terminationCandidates('account:test', room.id, 1).map(row => ({
                kind: row.kind, room_id: room.id, member_id: row.memberId,
                integration_key: row.integrationKey, generation: row.generation,
                control_epoch: row.controlEpoch, instance_id: 'fixture', state: 'never-created' as const,
                tab_id: row.tabId, observer_present: false
            } satisfies RoomTerminationTarget))
            const current = store.getSnapshot('account:test', room.id).room
            expect(() => store.reserveRoomTermination('account:test', room.id, 1, {
                commandId: crypto.randomUUID(), confirmation: room.name, stopConfirmation: 'STOP ROOM AGENTS',
                expectedRosterVersion: current.rosterVersion, expectedDecisionGeneration: current.decisionGeneration,
                targetDigest: terminationTargetDigest(targets)
            }, targets)).toThrow('unresolved')
            expect(store.getSnapshot('account:test', room.id).room.lifecycleState).toBe('active')
        }
        assertDeletionHeld() // prepare-only response may arrive after this check
        releasePrepare()
        await launching
        expect(store.getOwnedWorker('account:test', room.id, worker.member.id)?.tabId).toBe('tab-llllllllllll')
        assertDeletionHeld() // the paid launch response may arrive after this check
        releaseLaunch()
        expect((await pending).worker.cleanupState).toBe('active')
    })

    it('uses an owner-selected project but rejects path escape', async () => {
        const cwd: string[] = []
        const fetcher = (async (url: string, init?: RequestInit) => {
            if (url.endsWith('/capabilities')) return Response.json({ protocol: 1, owned_workers: true, worker_delete: true })
            const body = JSON.parse(String(init?.body)) as { cwd: string; prepare_only?: boolean }
            cwd.push(body.cwd)
            return Response.json({ tab: { id: 'tab-dddddddddddd' }, launched: !body.prepare_only })
        }) as typeof fetch
        const { store, room, provisioner, root, projectRoot } = fixture(fetcher)
        const project = join(projectRoot, 'real-app')
        const outside = join(root, 'outside')
        mkdirSync(project); mkdirSync(outside)
        symlinkSync(outside, join(projectRoot, 'escape'))
        await expect(provisioner.create('account:test', room.id, 1, { ...input(), directory: outside }))
            .rejects.toThrow('outside AGENT_ROOM_WORKER_ROOTS')
        await expect(provisioner.create('account:test', room.id, 1, { ...input(), directory: join(projectRoot, 'escape') }))
            .rejects.toThrow('outside AGENT_ROOM_WORKER_ROOTS')
        expect(store.getSnapshot('account:test', room.id).members).toHaveLength(1)
        const result = await provisioner.create('account:test', room.id, 1, { ...input(), directory: project })
        expect(result.directory).toBe(realpathSync(project))
        expect(cwd).toEqual([realpathSync(project), realpathSync(project)])
        expect(store.getSnapshot('account:test', room.id).room.directory).toBe('')
        expect(provisioner.plannedDirectory('account:test', room.id, 1)).toContain(`/room-workspaces/${room.id}`)
        await expect(provisioner.create('account:test', room.id, 1, { ...input(), directory: outside }))
            .rejects.toThrow('outside AGENT_ROOM_WORKER_ROOTS')
    })

    it('treats the Room project as a default that each new worker may override', async () => {
        const seen: string[] = []
        const fetcher = (async (url: string, init?: RequestInit) => {
            if (url.endsWith('/capabilities')) return Response.json({ protocol: 1, owned_workers: true, worker_delete: true })
            const body = JSON.parse(String(init?.body)) as { cwd: string; prepare_only?: boolean }
            seen.push(body.cwd)
            return Response.json({ tab: { id: 'tab-eeeeeeeeeeee' }, launched: !body.prepare_only })
        }) as typeof fetch
        const { store, room, provisioner, projectRoot } = fixture(fetcher)
        const initial = join(projectRoot, 'default')
        const chosen = join(projectRoot, 'chosen')
        mkdirSync(initial); mkdirSync(chosen)
        store.setRoomDirectoryIfEmpty('account:test', room.id, 1, realpathSync(initial))
        const worker = await provisioner.create('account:test', room.id, 1, { ...input(), directory: chosen })
        expect(worker.directory).toBe(realpathSync(chosen))
        expect(worker.worker.cwd).toBe(realpathSync(chosen))
        expect(store.getSnapshot('account:test', room.id).room.directory).toBe(realpathSync(initial))
        expect(seen).toEqual([realpathSync(chosen), realpathSync(chosen)])
    })
    it('fails closed against an old Web Terminal before reserving a paid session', async () => {
        const fetcher = (async () => new Response('{}', { status: 404 })) as unknown as typeof fetch
        const { store, room, provisioner } = fixture(fetcher)
        await expect(provisioner.create('account:test', room.id, 2, input())).rejects.toThrow('Only the room owner')
        await expect(provisioner.create('account:test', room.id, 1, input())).rejects.toThrow('Web Terminal worker request failed (404)')
        expect(store.getSnapshot('account:test', room.id).members).toHaveLength(1)
        expect(store.listProvisioningOwnedWorkers()).toHaveLength(0)
    })

    it('binds the exact tab before TUI launch and creates one visible onboarding', async () => {
        let store: RoomStore
        let roomId = ''
        let starts = 0
        let prepares = 0
        let deletes = 0
        let restarts = 0
        const fetcher = (async (url: string, init?: RequestInit) => {
            expect(new Headers(init?.headers).get('x-agent-room-token')).toBe('secret')
            if (url.endsWith('/capabilities')) return Response.json({ protocol: 1, owned_workers: true, worker_delete: true })
            if (init?.method === 'DELETE') { deletes++; return Response.json({ ok: true, removed: true }) }
            if (url.endsWith('/restart')) {
                restarts++
                expect(JSON.parse(String(init?.body))).toMatchObject({ generation: 2, trust_workspace: true })
                return Response.json({ ok: true, generation: 2 })
            }
            const body = JSON.parse(String(init?.body)) as { room_id: string; member_id: string; prepare_only?: boolean; room_worker_token: string; generation: number }
            expect(body.room_id).toBe(roomId)
            expect(body.room_worker_token).toMatch(/^room_/)
            if (body.prepare_only) {
                prepares++
                expect(store.getSnapshot('account:test', roomId).members.find(member => member.id === body.member_id)?.machineId).toBeNull()
            } else {
                starts++
                expect(store.getSnapshot('account:test', roomId).members.find(member => member.id === body.member_id))
                    .toMatchObject({ machineId: 'web-terminal:tab-aaaaaaaaaaaa', state: 'invited' })
            }
            return Response.json({ tab: { id: 'tab-aaaaaaaaaaaa' }, launched: !body.prepare_only }, { status: 201 })
        }) as typeof fetch
        const fixtureData = fixture(fetcher)
        store = fixtureData.store
        roomId = fixtureData.room.id
        const request = input()
        const first = await fixtureData.provisioner.create('account:test', roomId, 1, request)
        expect(first.directory).toContain(`/room-workspaces/${roomId}`)
        const retry = await fixtureData.provisioner.create('account:test', roomId, 1, request)
        expect(first.worker).toMatchObject({ cleanupState: 'active', tabId: 'tab-aaaaaaaaaaaa' })
        expect(first.provisionError).toBeNull()
        expect(retry.inserted).toBe(false)
        expect(prepares).toBe(1)
        expect(starts).toBe(1)
        expect(store.getSnapshot('account:test', roomId).members.filter(member => member.kind === 'worker')).toHaveLength(1)
        const onboarding = store.listEvents('account:test', roomId, 0, 100).events.filter(event => event.commandId?.startsWith('owned-onboarding:'))
        expect(onboarding).toHaveLength(1)
        expect(onboarding[0]?.recipientIds).toEqual([first.worker.member.id])
        const restartInput = { commandId: crypto.randomUUID(), expectedControlEpoch: first.worker.member.controlEpoch, trustWorkspace: true as const }
        const restarted = await fixtureData.provisioner.restart('account:test', roomId, first.worker.member.id, 1, restartInput)
        const restartRetry = await fixtureData.provisioner.restart('account:test', roomId, first.worker.member.id, 1, restartInput)
        expect(restarted.worker).toMatchObject({ generation: 2, cleanupState: 'active' })
        expect(restartRetry.inserted).toBe(false)
        expect(restarts).toBe(1)
        expect(starts).toBe(2)
        expect(prepares).toBe(2)
        store.removeMember('account:test', roomId, first.worker.member.id, 1, { commandId: crypto.randomUUID() })
        expect(() => store.removeMember('account:test', roomId, first.worker.member.id, 1, { commandId: crypto.randomUUID() }))
            .toThrow('Room coworker not found')
        expect(store.getOwnedWorker('account:test', roomId, first.worker.member.id)?.cleanupState).toBe('deleting')
        await fixtureData.provisioner.deleteRemoved(store.getOwnedWorker('account:test', roomId, first.worker.member.id)!)
        expect(deletes).toBe(1)
        expect(store.getOwnedWorker('account:test', roomId, first.worker.member.id)?.cleanupState).toBe('deleted')
    })

    it('reconciles an interrupted launch with the same tab and no duplicate member', async () => {
        let failStart = true
        let starts = 0
        const fetcher = (async (url: string, init?: RequestInit) => {
            if (url.endsWith('/capabilities')) return Response.json({ protocol: 1, owned_workers: true, worker_delete: true })
            const body = JSON.parse(String(init?.body)) as { prepare_only?: boolean }
            if (!body.prepare_only) {
                starts++
                if (failStart) { failStart = false; throw new Error('response lost after launch') }
            }
            return Response.json({ tab: { id: 'tab-bbbbbbbbbbbb' }, launched: !body.prepare_only }, { status: 201 })
        }) as typeof fetch
        const { store, room, provisioner } = fixture(fetcher)
        const first = await provisioner.create('account:test', room.id, 1, input())
        expect(first.provisionError).toContain('response lost')
        expect(store.listProvisioningOwnedWorkers()).toHaveLength(1)
        expect(() => store.deleteRoom('account:test', room.id, 1,
            { commandId: crypto.randomUUID(), confirmation: room.name })).toThrow('unfinished')
        expect(first.worker.tabId).toBeNull() // The response object reflects the initial reservation.
        expect(store.getOwnedWorker('account:test', room.id, first.worker.member.id)?.tabId).toBe('tab-bbbbbbbbbbbb')
        await provisioner.reconcile()
        expect(store.getOwnedWorker('account:test', room.id, first.worker.member.id)?.cleanupState).toBe('active')
        expect(starts).toBe(2)
        expect(store.getSnapshot('account:test', room.id).members.filter(member => member.kind === 'worker')).toHaveLength(1)
    })

    it('requires an explicit owner restart after a launch with an uncertain outcome', async () => {
        let startAttempts = 0
        let restartAttempts = 0
        const fetcher = (async (url: string, init?: RequestInit) => {
            if (url.endsWith('/capabilities')) return Response.json({ protocol: 1, owned_workers: true, worker_delete: true })
            if (url.endsWith('/restart')) { restartAttempts++; return Response.json({ ok: true, generation: 2 }) }
            const body = JSON.parse(String(init?.body)) as { prepare_only?: boolean; generation: number }
            if (!body.prepare_only) {
                startAttempts++
                if (body.generation === 1) return Response.json({ error: 'launch may already have run' }, { status: 409 })
            }
            return Response.json({ tab: { id: 'tab-cccccccccccc' }, launched: !body.prepare_only }, { status: 201 })
        }) as typeof fetch
        const { store, room, provisioner } = fixture(fetcher)
        const first = await provisioner.create('account:test', room.id, 1, input())
        expect(first.provisionError).toContain('409')
        expect(store.getOwnedWorker('account:test', room.id, first.worker.member.id)?.cleanupState).toBe('provisioning')
        const restartInput = { commandId: crypto.randomUUID(), expectedControlEpoch: first.worker.member.controlEpoch,
            trustWorkspace: true as const }
        const restarted = await provisioner.restart('account:test', room.id, first.worker.member.id, 1, restartInput)
        expect(restarted.worker).toMatchObject({ generation: 2, cleanupState: 'active' })
        expect(restartAttempts).toBe(1)
        expect(startAttempts).toBe(2)
        const retry = await provisioner.restart('account:test', room.id, first.worker.member.id, 1, restartInput)
        expect(retry.inserted).toBe(false)
        expect(startAttempts).toBe(2)
    })

    it('holds a durable restart intent across an archive race until Web Terminal responds', async () => {
        let finishRestart!: (response: Response) => void
        let restartEntered!: () => void
        const entered = new Promise<void>(resolve => { restartEntered = resolve })
        const fetcher = (async (url: string, init?: RequestInit) => {
            if (url.endsWith('/capabilities')) return Response.json({ protocol: 1, owned_workers: true, worker_delete: true })
            if (url.endsWith('/restart')) {
                restartEntered()
                return new Promise<Response>(resolve => { finishRestart = resolve })
            }
            const body = JSON.parse(String(init?.body)) as { prepare_only?: boolean }
            return Response.json({ tab: { id: 'tab-rrrrrrrrrrrr' }, launched: !body.prepare_only }, { status: 201 })
        }) as typeof fetch
        const { store, room, provisioner } = fixture(fetcher)
        const created = await provisioner.create('account:test', room.id, 1, input())
        const restart = provisioner.restart('account:test', room.id, created.worker.member.id, 1, {
            commandId: crypto.randomUUID(), expectedControlEpoch: created.worker.member.controlEpoch, trustWorkspace: true
        })
        await entered
        expect(store.getOwnedWorker('account:test', room.id, created.worker.member.id)?.cleanupState).toBe('restarting')
        expect(() => store.deleteRoom('account:test', room.id, 1, { commandId: crypto.randomUUID(), confirmation: room.name }))
            .toThrow('operation is unfinished')
        finishRestart(Response.json({ ok: true, generation: 2 }))
        expect((await restart).worker).toMatchObject({ generation: 2, cleanupState: 'active' })
        expect(store.deleteRoom('account:test', room.id, 1, { commandId: crypto.randomUUID(), confirmation: room.name }).snapshot.room.lifecycleState)
            .toBe('deleted')
    })

    it('clears a rejected restart intent but retains an uncertain one for manual inspection', async () => {
        let result: 'rejected' | 'uncertain' = 'rejected'
        const fetcher = (async (url: string, init?: RequestInit) => {
            if (url.endsWith('/capabilities')) return Response.json({ protocol: 1, owned_workers: true, worker_delete: true })
            if (url.endsWith('/restart')) {
                if (result === 'rejected') return Response.json({ error: 'not started' }, { status: 409 })
                throw new Error('response lost')
            }
            const body = JSON.parse(String(init?.body)) as { prepare_only?: boolean }
            return Response.json({ tab: { id: 'tab-ssssssssssss' }, launched: !body.prepare_only }, { status: 201 })
        }) as typeof fetch
        const { store, room, provisioner } = fixture(fetcher)
        const created = await provisioner.create('account:test', room.id, 1, input())
        const base = { expectedControlEpoch: created.worker.member.controlEpoch, trustWorkspace: true as const }
        await expect(provisioner.restart('account:test', room.id, created.worker.member.id, 1, { ...base, commandId: crypto.randomUUID() }))
            .rejects.toThrow('Web Terminal worker request failed (409)')
        expect(store.getOwnedWorker('account:test', room.id, created.worker.member.id)?.cleanupState).toBe('active')
        result = 'uncertain'
        const commandId = crypto.randomUUID()
        await expect(provisioner.restart('account:test', room.id, created.worker.member.id, 1, { ...base, commandId }))
            .rejects.toThrow('response lost')
        expect(store.getOwnedWorker('account:test', room.id, created.worker.member.id)?.cleanupState).toBe('restarting')
        await expect(provisioner.restart('account:test', room.id, created.worker.member.id, 1, { ...base, commandId }))
            .rejects.toThrow('Only a Room-owned worker can be restarted')
        expect(() => store.deleteRoom('account:test', room.id, 1, { commandId: crypto.randomUUID(), confirmation: room.name }))
            .toThrow('operation is unfinished')
    })

    it('clears a fenced restart once with owner confirmation and no control lease', async () => {
        let clears = 0
        const fetcher = (async (url: string, init?: RequestInit) => {
            if (url.endsWith('/capabilities')) return Response.json({ protocol: 1, owned_workers: true, worker_delete: true })
            if (url.endsWith('/clear-restart')) {
                clears++
                const body = JSON.parse(String(init?.body)) as { expected_generation: number; confirmation: string }
                expect(body).toMatchObject({ expected_generation: 1, confirmation: 'NO AGENT RUNNING' })
                return Response.json({ ok: true, generation: 1, tab_id: 'tab-tttttttttttt' })
            }
            const body = JSON.parse(String(init?.body)) as { prepare_only?: boolean }
            return Response.json({ tab: { id: 'tab-tttttttttttt' }, launched: !body.prepare_only }, { status: 201 })
        }) as typeof fetch
        const { store, room, provisioner } = fixture(fetcher)
        const created = await provisioner.create('account:test', room.id, 1, input())
        const memberId = created.worker.member.id
        const restartCommandId = crypto.randomUUID()
        store.reserveOwnedWorkerRestart('account:test', room.id, memberId, 1, {
            commandId: restartCommandId, expectedControlEpoch: created.worker.member.controlEpoch
        })
        const request = { commandId: crypto.randomUUID(), expectedRestartCommandId: restartCommandId,
            expectedGeneration: 1, confirmation: 'NO AGENT RUNNING' as const }
        await expect(provisioner.clearRestartIntent('account:test', room.id, memberId, 2, request)).rejects.toThrow('Only the room owner')
        await expect(provisioner.clearRestartIntent('account:test', room.id, memberId, 1,
            { ...request, expectedRestartCommandId: crypto.randomUUID() })).rejects.toThrow('intent changed')
        const leaseId = crypto.randomUUID()
        expect(store.reserveTerminalControl({ tabId: 'tab-tttttttttttt', roomId: room.id, memberId,
            epoch: created.worker.member.controlEpoch, leaseId, holder: 'Owner', expiresAt: Date.now() + 60_000 })).toBe(true)
        await expect(provisioner.clearRestartIntent('account:test', room.id, memberId, 1, request)).rejects.toThrow('control is active')
        expect(clears).toBe(0)
        store.clearTerminalControl('tab-tttttttttttt', leaseId)
        const [first, duplicate] = await Promise.all([
            provisioner.clearRestartIntent('account:test', room.id, memberId, 1, request),
            provisioner.clearRestartIntent('account:test', room.id, memberId, 1, request)
        ])
        expect([first.inserted, duplicate.inserted].sort()).toEqual([false, true])
        expect(store.getOwnedWorker('account:test', room.id, memberId)).toMatchObject({ cleanupState: 'active', generation: 2 })
        expect(store.listEvents('account:test', room.id, 0, 100).events.filter(event => event.payload.action === 'clear-restart-intent')).toHaveLength(1)
        expect(clears).toBe(2) // Two in-flight requests can both confirm; the Hub CAS writes once.
        const retry = await provisioner.clearRestartIntent('account:test', room.id, memberId, 1, request)
        expect(retry.inserted).toBe(false)
        expect(clears).toBe(2)
        expect(store.deleteRoom('account:test', room.id, 1, { commandId: crypto.randomUUID(), confirmation: room.name }).snapshot.room.lifecycleState)
            .toBe('deleted')
    })

    it('rejects a control lease acquired during the external inventory check without clearing intent', async () => {
        let store: RoomStore
        let roomId = ''
        let memberId = ''
        const leaseId = crypto.randomUUID()
        const fetcher = (async (url: string, init?: RequestInit) => {
            if (url.endsWith('/capabilities')) return Response.json({ protocol: 1, owned_workers: true, worker_delete: true })
            if (url.endsWith('/clear-restart')) {
                expect(store.reserveTerminalControl({ tabId: 'tab-uuuuuuuuuuuu', roomId, memberId, epoch: 0,
                    leaseId, holder: 'Owner', expiresAt: Date.now() + 60_000 })).toBe(true)
                return Response.json({ ok: true, generation: 1, tab_id: 'tab-uuuuuuuuuuuu' })
            }
            const body = JSON.parse(String(init?.body)) as { prepare_only?: boolean }
            return Response.json({ tab: { id: 'tab-uuuuuuuuuuuu' }, launched: !body.prepare_only }, { status: 201 })
        }) as typeof fetch
        const fixtureData = fixture(fetcher)
        store = fixtureData.store; roomId = fixtureData.room.id
        const created = await fixtureData.provisioner.create('account:test', roomId, 1, input())
        memberId = created.worker.member.id
        const restartCommandId = crypto.randomUUID()
        store.reserveOwnedWorkerRestart('account:test', roomId, memberId, 1, {
            commandId: restartCommandId, expectedControlEpoch: created.worker.member.controlEpoch
        })
        await expect(fixtureData.provisioner.clearRestartIntent('account:test', roomId, memberId, 1, {
            commandId: crypto.randomUUID(), expectedRestartCommandId: restartCommandId,
            expectedGeneration: 1, confirmation: 'NO AGENT RUNNING'
        })).rejects.toThrow('control is active')
        expect(store.getOwnedWorker('account:test', roomId, memberId)?.cleanupState).toBe('restarting')
        store.clearTerminalControl('tab-uuuuuuuuuuuu', leaseId)
    })
})
