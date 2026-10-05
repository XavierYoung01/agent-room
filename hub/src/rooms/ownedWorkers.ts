import { existsSync, mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, delimiter, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import type { RoomOwnedWorkerCreate } from '@hapi/protocol/rooms'
import type { RoomClearRestartRequest } from '@hapi/protocol/rooms'
import type { RoomStore, RoomOwnedWorker } from './store'
import { RoomAuthorizationError, RoomConflictError, RoomValidationError } from './errors'
import { buildRoomOnboardingMessage } from './onboarding'

type WorkerResponse = { tab: { id: string }; launched: boolean }
type Capabilities = { protocol: number; owned_workers: boolean; worker_delete: boolean }

class WebTerminalRejectedError extends Error {}

export type OwnedWorkerOptions = {
    internalUrl: string
    integrationTokenFile: string
    roomWorkspaceRoot: string
    projectRoots?: string[]
    fetcher?: typeof fetch
    onEvent?: (namespace: string, roomId: string, eventId: string, seq: number) => void
    onDelivery?: () => void
    wakeManager?: (namespace: string, roomId: string) => void
}

/** Room owns the durable reservation; Web Terminal owns only the exact tmux tab. */
export class WebTerminalOwnedWorkers {
    private readonly inFlight = new Map<string, Promise<RoomOwnedWorker>>()

    constructor(private readonly store: RoomStore, private readonly options: OwnedWorkerOptions) {}

    plannedDirectory(namespace: string, roomId: string, userId: number): string {
        const room = this.store.getSnapshot(namespace, roomId).room
        if (room.ownerUserId !== userId) throw new RoomAuthorizationError('Only the room owner can inspect worker settings')
        return room.directory || this.expectedDirectory(roomId)
    }

    canonicalProjectDirectory(value: string): string { return this.checkedProjectDirectory(value) }

    async create(namespace: string, roomId: string, userId: number, input: RoomOwnedWorkerCreate) {
        if (this.store.getSnapshot(namespace, roomId).room.ownerUserId !== userId) {
            throw new RoomAuthorizationError('Only the room owner can start a worker')
        }
        // Old Web Terminal versions must fail before Room records a paid worker.
        await this.requireCapability()
        const directory = this.chooseDirectory(namespace, roomId, userId, input.directory)
        const reservation = this.store.reserveOwnedWorker(namespace, roomId, userId, input, directory)
        if (reservation.inserted) this.emit(namespace, roomId, reservation.event)
        if (reservation.worker.cleanupState !== 'provisioning') {
            this.ensureOnboarding(reservation.worker)
            return { worker: reservation.worker, event: reservation.event, inserted: reservation.inserted, directory: reservation.worker.cwd, provisionError: null }
        }
        try {
            const worker = await this.ensure(reservation.worker)
            return { worker, event: reservation.event, inserted: reservation.inserted, directory: worker.cwd, provisionError: null }
        } catch (error) {
            // The reservation is durable. A later reconciliation resumes the exact key.
            return { worker: reservation.worker, event: reservation.event, inserted: reservation.inserted,
                directory: reservation.worker.cwd, provisionError: error instanceof Error ? error.message : String(error) }
        }
    }

    async restart(namespace: string, roomId: string, memberId: string, userId: number,
        input: { commandId: string; expectedControlEpoch: number; trustWorkspace: true }) {
        if (this.store.getSnapshot(namespace, roomId).room.ownerUserId !== userId) {
            throw new RoomAuthorizationError('Only the room owner can restart a worker')
        }
        const prior = this.store.findOwnedWorkerRestart(namespace, roomId, memberId, input.commandId)
        if (prior) {
            if (prior.worker.cleanupState !== 'provisioning') {
                return { worker: prior.worker, event: prior.event, inserted: false, provisionError: null }
            }
            try {
                return { worker: await this.ensure(prior.worker), event: prior.event, inserted: false, provisionError: null }
            } catch (error) {
                return { worker: prior.worker, event: prior.event, inserted: false,
                    provisionError: error instanceof Error ? error.message : String(error) }
            }
        }
        const worker = this.store.getOwnedWorker(namespace, roomId, memberId)
        if (!worker || worker.member.kind !== 'worker' || !['active', 'provisioning'].includes(worker.cleanupState)) {
            throw new RoomConflictError('Only a Room-owned worker can be restarted')
        }
        if (worker.member.controlEpoch !== input.expectedControlEpoch) throw new RoomConflictError('Worker control changed; refresh before restarting')
        await this.requireCapability()
        this.store.reserveOwnedWorkerRestart(namespace, roomId, memberId, userId, input)
        try {
            await this.request(`/api/internal/agent-room/workers/${roomId}/${memberId}/restart`, {
                method: 'POST', body: JSON.stringify({ integration_key: worker.integrationKey,
                    generation: worker.generation + 1, trust_workspace: true })
            })
        } catch (error) {
            // A server rejection proves no restart occurred. A lost response cannot prove that;
            // retain the durable intent and require human inspection instead of retrying.
            if (error instanceof WebTerminalRejectedError) {
                this.store.releaseRejectedOwnedWorkerRestart(namespace, roomId, memberId, input.commandId)
            }
            throw error
        }
        const reservation = this.store.beginOwnedWorkerRestart(namespace, roomId, memberId, userId, input)
        if (reservation.inserted) this.emit(namespace, roomId, reservation.event)
        try {
            return { worker: await this.ensure(reservation.worker), event: reservation.event,
                inserted: reservation.inserted, provisionError: null }
        } catch (error) {
            return { worker: reservation.worker, event: reservation.event, inserted: reservation.inserted,
                provisionError: error instanceof Error ? error.message : String(error) }
        }
    }

    async clearRestartIntent(namespace: string, roomId: string, memberId: string, userId: number,
        input: RoomClearRestartRequest) {
        const check = this.store.preflightOwnedWorkerRestartClear(namespace, roomId, memberId, userId, input)
        if (!check.inserted) return check
        const worker = check.worker
        const response = await this.request(`/api/internal/agent-room/workers/${roomId}/${memberId}/clear-restart`, {
            method: 'POST', body: JSON.stringify({ integration_key: worker.integrationKey,
                expected_generation: input.expectedGeneration, command_id: input.commandId,
                confirmation: input.confirmation })
        }) as { ok?: boolean; generation?: number; tab_id?: string }
        if (response.ok !== true || response.generation !== input.expectedGeneration || response.tab_id !== worker.tabId) {
            throw new RoomConflictError('Web Terminal did not confirm the exact worker tab and generation')
        }
        const result = this.store.clearOwnedWorkerRestartIntent(namespace, roomId, memberId, userId, input)
        if (result.inserted) this.emit(namespace, roomId, result.event)
        return result
    }

    async reconcile(): Promise<void> {
        for (const worker of this.store.listProvisioningOwnedWorkers()) {
            await this.ensure(worker).catch(error => {
                console.error(JSON.stringify({ level: 'error', component: 'room-owned-worker', roomId: worker.room.id,
                    memberId: worker.member.id, result: 'provision-retry-failed', error: error instanceof Error ? error.message : String(error) }))
            })
        }
        for (const worker of this.store.listOwnedWorkersNeedingOnboarding()) {
            try { this.ensureOnboarding(worker) } catch (error) {
                console.error(JSON.stringify({ level: 'error', component: 'room-owned-worker', roomId: worker.room.id,
                    memberId: worker.member.id, result: 'onboarding-retry-failed', error: error instanceof Error ? error.message : String(error) }))
            }
        }
        for (const worker of this.store.listDeletingOwnedWorkers()) {
            await this.deleteRemoved(worker).catch(error => {
                console.error(JSON.stringify({ level: 'error', component: 'room-owned-worker', roomId: worker.room.id,
                    memberId: worker.member.id, result: 'delete-retry-failed', error: error instanceof Error ? error.message : String(error) }))
            })
        }
    }

    async deleteRemoved(worker: RoomOwnedWorker): Promise<void> {
        if (worker.cleanupState === 'deleted') return
        if (!this.store.isActiveRoom(worker.room.namespace, worker.room.id)) {
            throw new RoomConflictError('Room is archived; owned-worker cleanup is paused')
        }
        if (worker.cleanupState !== 'deleting' || worker.member.state !== 'removed') {
            throw new RoomConflictError('Owned worker has not been removed from its Room')
        }
        await this.requireCapability()
        await this.request(`/api/internal/agent-room/workers/${worker.room.id}/${worker.member.id}`, { method: 'DELETE' })
        this.store.finishOwnedWorkerDeletion(worker.room.namespace, worker.room.id, worker.member.id)
        const latest = this.store.latestEventEnvelope(worker.room.id)
        if (latest) this.emit(worker.room.namespace, worker.room.id, latest.event)
    }

    ensure(worker: RoomOwnedWorker): Promise<RoomOwnedWorker> {
        const prior = this.inFlight.get(worker.member.id)
        if (prior) return prior
        const task = this.provision(worker).finally(() => { this.inFlight.delete(worker.member.id) })
        this.inFlight.set(worker.member.id, task)
        return task
    }

    private async provision(worker: RoomOwnedWorker): Promise<RoomOwnedWorker> {
        if (worker.cleanupState !== 'provisioning') return worker
        await this.requireCapability()
        const directory = this.checkedDirectory(worker.cwd, worker.room.id)
        const token = this.store.createOwnedWorkerProvisioningCredential(worker.room.namespace, worker.room.id, worker.member.id)
        const request = {
                room_id: worker.room.id, member_id: worker.member.id, integration_key: worker.integrationKey,
                generation: worker.generation,
                room_name: worker.room.name, display_name: worker.member.displayName,
                provider: worker.provider, permission_mode: worker.permissionMode, cwd: directory,
                trust_workspace: true,
                room_worker_token: token,
                prompt: `You are ${worker.member.displayName} in Agent Room "${worker.room.name}". ` +
                    'Read the visible room handbook delivered to this terminal, read the current room, and post a short greeting publicly. ' +
                    'Keep work updates and results in the room chat.'
        }
        // Bind the exact tab before Claude SessionStart can report its pane/session identity.
        const prepared = await this.request('/api/internal/agent-room/workers', {
            method: 'POST', body: JSON.stringify({ ...request, prepare_only: true })
        }) as WorkerResponse
        if (!prepared?.tab || !/^tab-[a-z0-9]{12}$/.test(prepared.tab.id)) {
            throw new Error('Web Terminal worker response did not contain an exact tab ID')
        }
        try {
            this.store.bindOwnedWorkerProvisioningTab(worker.room.namespace, worker.room.id, worker.member.id, prepared.tab.id)
        } catch (error) {
            this.store.recordTerminationAnomaly(worker.room.namespace, worker.room.id, {
                integrationKey: worker.integrationKey, tabId: prepared.tab.id, tmuxSession: null,
                instanceId: null, source: 'worker-prepare-binding-rejected', state: 'blocked'
            })
            throw error
        }
        const started = await this.request('/api/internal/agent-room/workers', {
            method: 'POST', body: JSON.stringify(request)
        }) as WorkerResponse
        if (started?.tab?.id !== prepared.tab.id) throw new Error('Web Terminal changed the worker tab during launch')
        let ready: RoomOwnedWorker
        try {
            ready = this.store.completeOwnedWorkerProvisioning(worker.room.namespace, worker.room.id, worker.member.id, prepared.tab.id)
        } catch (error) {
            this.store.recordTerminationAnomaly(worker.room.namespace, worker.room.id, {
                integrationKey: worker.integrationKey, tabId: prepared.tab.id, tmuxSession: null,
                instanceId: null, source: 'worker-start-binding-rejected', state: 'blocked'
            })
            throw error
        }
        this.ensureOnboarding(ready)
        return ready
    }

    private ensureOnboarding(worker: RoomOwnedWorker): void {
        const snapshot = this.store.getSnapshot(worker.room.namespace, worker.room.id)
        const onboarding = this.store.postManagerMessage(worker.room.namespace, worker.room.id, {
            commandId: `owned-onboarding:${worker.member.id}`, text: buildRoomOnboardingMessage(snapshot, worker.member),
            recipientIds: [worker.member.id]
        })
        if (onboarding.inserted) {
            this.emit(worker.room.namespace, worker.room.id, onboarding.event)
            if (onboarding.deliveries.length) this.options.onDelivery?.()
            this.options.wakeManager?.(worker.room.namespace, worker.room.id)
        }
    }

    private chooseDirectory(namespace: string, roomId: string, userId: number, requested?: string): string {
        const room = this.store.getSnapshot(namespace, roomId).room
        if (room.ownerUserId !== userId) throw new RoomAuthorizationError('Only the room owner can start a worker')
        if (requested?.trim()) return this.checkedProjectDirectory(requested.trim())
        if (room.directory) return this.checkedDirectory(room.directory, roomId)
        const expected = this.expectedDirectory(roomId)
        mkdirSync(this.options.roomWorkspaceRoot, { recursive: true, mode: 0o700 })
        mkdirSync(expected, { recursive: true, mode: 0o700 })
        if (realpathSync(expected) !== resolve(realpathSync(this.options.roomWorkspaceRoot), roomId)) {
            throw new RoomValidationError('Room workspace must not be a symlink')
        }
        return expected
    }

    private checkedDirectory(value: string, roomId: string): string {
        const privateDirectory = this.expectedDirectory(roomId)
        if (!isAbsolute(value)) throw new RoomValidationError('Worker directory must be an absolute path')
        let canonical: string
        try { canonical = realpathSync(value) }
        catch { throw new RoomValidationError('Worker directory does not exist') }
        if (canonical === privateDirectory && statSync(canonical).isDirectory()) return canonical
        return this.checkedProjectDirectory(value)
    }

    private checkedProjectDirectory(value: string): string {
        if (!isAbsolute(value)) throw new RoomValidationError('Project directory must be an absolute path')
        let canonical: string
        try { canonical = realpathSync(value) }
        catch { throw new RoomValidationError('Project directory does not exist') }
        if (!statSync(canonical).isDirectory()) throw new RoomValidationError('Project directory must be a folder')
        const roots = this.options.projectRoots ?? [join(homedir(), 'Projects')]
        const permitted = roots.some(root => {
            try {
                const base = realpathSync(root)
                return canonical === base || canonical.startsWith(`${base}${sep}`)
            } catch { return false }
        })
        if (!permitted) throw new RoomValidationError('Project directory is outside AGENT_ROOM_WORKER_ROOTS')
        return canonical
    }

    private expectedDirectory(roomId: string): string {
        if (!/^[0-9a-f-]{36}$/i.test(roomId)) throw new RoomValidationError('Invalid Room ID')
        let ancestor = resolve(this.options.roomWorkspaceRoot)
        const missing: string[] = []
        while (!existsSync(ancestor)) { missing.unshift(basename(ancestor)); ancestor = dirname(ancestor) }
        return resolve(realpathSync(ancestor), ...missing, roomId)
    }

    private async requireCapability(): Promise<void> {
        const data = await this.request('/api/internal/agent-room/capabilities', { method: 'GET' }) as Capabilities
        if (data.protocol !== 1 || data.owned_workers !== true || data.worker_delete !== true) {
            throw new RoomValidationError('Web Terminal does not support Room-owned workers; no session was started')
        }
    }

    private async request(path: string, init: RequestInit): Promise<unknown> {
        const fetcher = this.options.fetcher ?? fetch
        const response = await fetcher(`${this.options.internalUrl.replace(/\/$/, '')}${path}`, {
            ...init, signal: AbortSignal.timeout(15_000),
            headers: { 'content-type': 'application/json',
                'x-agent-room-token': readFileSync(this.options.integrationTokenFile, 'utf8').trim() }
        })
        if (!response.ok) throw new WebTerminalRejectedError(`Web Terminal worker request failed (${response.status})`)
        return response.json()
    }

    private emit(namespace: string, roomId: string, event: { id: string; seq: number }): void {
        this.options.onEvent?.(namespace, roomId, event.id, event.seq)
    }
}

export function createConfiguredWebTerminalOwnedWorkers(store: RoomStore, options: Pick<OwnedWorkerOptions, 'onEvent' | 'onDelivery' | 'wakeManager'>): WebTerminalOwnedWorkers {
    return new WebTerminalOwnedWorkers(store, {
        internalUrl: process.env.WEB_TERMINAL_INTERNAL_URL ?? 'http://127.0.0.1:8110',
        integrationTokenFile: process.env.WEB_TERMINAL_INTEGRATION_TOKEN_FILE
            ?? join(homedir(), 'Library/Application Support/AgentRoom/state/credentials/web-terminal-integration-token'),
        roomWorkspaceRoot: process.env.AGENT_ROOM_WORKER_ROOT
            ?? join(process.env.HAPI_HOME ?? join(homedir(), 'Library/Application Support/AgentRoom/state'), 'room-workspaces'),
        projectRoots: (process.env.AGENT_ROOM_WORKER_ROOTS ?? join(homedir(), 'Projects')).split(delimiter).filter(Boolean),
        ...options
    })
}
