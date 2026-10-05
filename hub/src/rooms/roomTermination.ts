import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { RoomTerminateRequest } from '@hapi/protocol/rooms'
import { RoomConflictError, RoomValidationError } from './errors'
import { terminationTargetDigest, type RoomStore, type RoomTerminationJob, type RoomTerminationTarget } from './store'

type TerminationOptions = {
    internalUrl: string
    tokenFile: string
    fetcher?: typeof fetch
    quiesce?: (roomId: string) => Promise<void>
    onEvent?: (namespace: string, event: { roomId: string; id: string; seq: number }) => void
}

export class TerminalRejection extends Error {
    constructor(readonly status: number, readonly code: string,
        readonly safeDetails: Record<string, unknown> | null = null) { super(code) }
}

/** A durable Hub job drives an exact Web Terminal stop intent. It never takes a path or PID from a browser. */
export class RoomTermination {
    private readonly running = new Map<string, Promise<void>>()
    private readonly rerun = new Set<string>()

    constructor(private readonly store: RoomStore, private readonly options: TerminationOptions) {}

    async impact(namespace: string, roomId: string, userId: number): Promise<{
        targets: RoomTerminationTarget[]; targetDigest: string; rosterVersion: number; decisionGeneration: number;
        anomalies: ReturnType<RoomStore['listTerminationAnomalies']>
    }> {
        const snapshot = this.store.getSnapshot(namespace, roomId)
        const candidates = this.store.terminationCandidates(namespace, roomId, userId)
        const capabilities = await this.request('/api/internal/agent-room/capabilities', { method: 'GET' }) as Record<string, unknown>
        if (capabilities.owned_room_terminate_v1 !== true) {
            throw new RoomValidationError('Web Terminal does not support exact Room-owned termination')
        }
        const targets: RoomTerminationTarget[] = []
        for (const candidate of candidates) {
            const raw = await this.request('/api/internal/agent-room/owned/termination-preflight', {
                method: 'POST', body: JSON.stringify({ kind: candidate.kind, room_id: roomId, member_id: candidate.memberId })
            }) as RoomTerminationTarget
            if (raw.kind !== candidate.kind || raw.room_id !== roomId || raw.member_id !== candidate.memberId ||
                raw.integration_key !== candidate.integrationKey || raw.tab_id !== candidate.tabId ||
                raw.generation !== candidate.generation || !raw.instance_id ||
                !['never-created', 'no-session', 'running'].includes(raw.state)) {
                throw new RoomConflictError('Room-owned identity is uncertain; no termination was reserved')
            }
            targets.push({ ...raw, control_epoch: candidate.controlEpoch })
        }
        await this.checkInventory(namespace, roomId, targets)
        // Preflight is deliberately not a reservation. The transaction compares
        // membership, epochs and the supplied digest again before changing Room state.
        return { targets, targetDigest: terminationTargetDigest(targets),
            rosterVersion: snapshot.room.rosterVersion, decisionGeneration: snapshot.room.decisionGeneration,
            anomalies: this.store.listTerminationAnomalies(namespace, roomId, userId) }
    }

    async start(namespace: string, roomId: string, userId: number, input: RoomTerminateRequest): Promise<RoomTerminationJob> {
        const prior = this.store.getTerminationJob(namespace, roomId, userId)
        if (prior) {
            if (prior.commandId !== input.commandId) throw new RoomConflictError('Room termination is already reserved')
            this.store.reserveRoomTermination(namespace, roomId, userId, input, prior.targets.map(item => item.target))
            this.schedule(namespace, roomId, userId)
            return prior
        }
        const fresh = await this.impact(namespace, roomId, userId)
        if (fresh.targetDigest !== input.targetDigest || fresh.rosterVersion !== input.expectedRosterVersion ||
            fresh.decisionGeneration !== input.expectedDecisionGeneration) {
            throw new RoomConflictError('Room-owned targets changed; inspect the current impact and confirm again')
        }
        const reserved = this.store.reserveRoomTermination(namespace, roomId, userId, input, fresh.targets)
        this.emit(namespace, reserved.event)
        this.schedule(namespace, roomId, userId)
        return reserved.job
    }

    retry(namespace: string, roomId: string, userId: number): RoomTerminationJob {
        const job = this.store.getTerminationJob(namespace, roomId, userId)
        if (!job) throw new RoomConflictError('No Room termination is pending')
        for (const target of job.targets) {
            if (target.state === 'blocked' && ['terminal-unavailable', 'orphan-processes', 'in-flight-not-settled'].includes(target.errorCode ?? '')) {
                this.emit(namespace, this.store.setTerminationTargetState(namespace, roomId, target.memberId, 'pending'))
            }
        }
        this.schedule(namespace, roomId, userId)
        return this.store.getTerminationJob(namespace, roomId, userId)!
    }

    async acceptAnomaly(namespace: string, roomId: string, userId: number, integrationKey: string,
        commandId: string, confirmation: string): Promise<RoomTerminationJob> {
        this.emit(namespace, this.store.acceptUnconfirmedAnomaly(namespace, roomId, integrationKey,
            userId, commandId, confirmation))
        this.schedule(namespace, roomId, userId)
        return this.store.getTerminationJob(namespace, roomId, userId)!
    }

    resumeAfterOwnerReview(namespace: string, roomId: string, userId: number): void {
        this.schedule(namespace, roomId, userId)
    }

    async resolveUnknownManager(namespace: string, roomId: string, userId: number,
        commandId: string, confirmation: string): Promise<{ state: 'launched' | 'failed'; tabId: string | null }> {
        if (confirmation !== 'RESOLVE MANAGER LAUNCH') throw new RoomValidationError('Explicit Manager launch inspection is required')
        const replayed = this.store.replayedUnknownManagerResolution(namespace, roomId, userId, commandId)
        if (replayed) return replayed
        const launch = this.store.unknownManagerLaunch(namespace, roomId, userId)
        if (!launch) throw new RoomConflictError('No unknown Manager launch remains')
        const raw = await this.request('/api/internal/agent-room/managers/resolve-unknown', {
            method: 'POST', body: JSON.stringify({ room_id: roomId, command_id: launch.commandId,
                generation: launch.generation, action: launch.action, expected_tab_id: launch.expectedTabId })
        }) as Record<string, unknown>
        if (raw.state !== 'launched' && raw.state !== 'failed')
            throw new RoomConflictError('Web Terminal cannot prove whether this Manager launch ran; cleanup remains blocked')
        if (raw.state === 'launched' && (typeof raw.tab_id !== 'string' ||
            typeof raw.instance_id !== 'string' || typeof raw.tmux_session !== 'string' ||
            typeof raw.pane_pid !== 'number' || typeof raw.foreground_pid !== 'number' ||
            typeof raw.foreground_start !== 'string'))
            throw new RoomConflictError('Web Terminal did not prove the running Manager identity')
        const tabId = raw.state === 'launched' ? raw.tab_id as string : null
        this.emit(namespace, this.store.resolveUnknownManagerLaunch(namespace, roomId, userId,
            launch.commandId, commandId, raw.state, tabId))
        return { state: raw.state, tabId }
    }

    private async checkInventory(namespace: string, roomId: string,
        targets: RoomTerminationTarget[]): Promise<void> {
        const raw = await this.request(`/api/internal/agent-room/owned/room-inventory/${encodeURIComponent(roomId)}`,
            { method: 'GET' }) as { room_id?: unknown; instance_id?: unknown; tabs?: unknown }
        if (raw.room_id !== roomId || typeof raw.instance_id !== 'string' || !Array.isArray(raw.tabs))
            throw new RoomConflictError('Web Terminal Room inventory is not proven')
        const known = new Set(targets.map(target => target.integration_key))
        for (const item of raw.tabs) {
            if (!item || typeof item !== 'object') throw new RoomConflictError('Web Terminal Room inventory is malformed')
            const tab = item as Record<string, unknown>
            if (typeof tab.integration_key !== 'string' || typeof tab.tab_id !== 'string' ||
                typeof tab.tmux_session !== 'string') throw new RoomConflictError('Web Terminal Room inventory is malformed')
            if (!known.has(tab.integration_key)) {
                const event = this.store.recordTerminationAnomaly(namespace, roomId, {
                    integrationKey: tab.integration_key, tabId: tab.tab_id, tmuxSession: tab.tmux_session,
                    instanceId: raw.instance_id, source: 'wt-inventory', state: 'blocked'
                })
                if (event) this.emit(namespace, event)
            }
        }
    }

    async reconfirmImpact(namespace: string, roomId: string, memberId: string, userId: number): Promise<{
        previous: RoomTerminationTarget; fresh: RoomTerminationTarget; freshDigest: string
    }> {
        const job = this.store.getTerminationJob(namespace, roomId, userId)
        const item = job?.targets.find(target => target.memberId === memberId)
        if (!item || item.state !== 'reconfirmation-required') throw new RoomConflictError('Target is not awaiting reconfirmation')
        const previous = item.target
        const raw = await this.request('/api/internal/agent-room/owned/termination-preflight', {
            method: 'POST', body: JSON.stringify({ kind: previous.kind, room_id: roomId, member_id: memberId })
        }) as RoomTerminationTarget
        const fresh = { ...raw, control_epoch: previous.control_epoch }
        for (const field of ['kind', 'room_id', 'member_id', 'integration_key', 'generation', 'instance_id',
            'state', 'tab_id', 'tmux_session', 'session_id', 'session_created', 'pane_id', 'pane_pid'] as const) {
            if (previous[field] !== fresh[field]) throw new RoomConflictError('tmux ownership identity changed; cleanup remains blocked')
        }
        return { previous, fresh, freshDigest: terminationTargetDigest([fresh]) }
    }

    async reconfirm(namespace: string, roomId: string, memberId: string, userId: number,
        commandId: string, confirmation: string, expectedDigest: string): Promise<RoomTerminationJob> {
        if (this.store.replayedTerminationReconfirmation(namespace, roomId, memberId,
            userId, commandId, expectedDigest)) {
            this.schedule(namespace, roomId, userId)
            return this.store.getTerminationJob(namespace, roomId, userId)!
        }
        const impact = await this.reconfirmImpact(namespace, roomId, memberId, userId)
        if (impact.freshDigest !== expectedDigest) throw new RoomConflictError('Agent identity changed again; inspect and reconfirm')
        this.emit(namespace, this.store.reconfirmTerminationTarget(namespace, roomId, memberId, userId,
            commandId, confirmation, impact.fresh))
        this.schedule(namespace, roomId, userId)
        return this.store.getTerminationJob(namespace, roomId, userId)!
    }

    reconcile(): void {
        for (const room of this.store.listTerminatingRooms()) this.schedule(room.namespace, room.roomId, room.ownerUserId)
    }

    private schedule(namespace: string, roomId: string, userId: number): void {
        if (this.running.has(roomId)) { this.rerun.add(roomId); return }
        const task = this.process(namespace, roomId, userId).catch(error => {
            console.error(JSON.stringify({ component: 'room-termination', roomId, result: 'needs-owner-review',
                error: error instanceof Error ? error.message : 'unknown' }))
        }).finally(() => {
            this.running.delete(roomId)
            if (this.rerun.delete(roomId)) this.schedule(namespace, roomId, userId)
        })
        this.running.set(roomId, task)
    }

    private async process(namespace: string, roomId: string, userId: number): Promise<void> {
        const job = this.store.getTerminationJob(namespace, roomId, userId)
        if (!job || job.state === 'complete') return
        try {
            await this.checkInventory(namespace, roomId, job.targets.map(item => item.target))
            this.store.clearTerminationInventoryError(namespace, roomId)
        } catch {
            this.emit(namespace, this.store.markTerminationInventoryUnavailable(namespace, roomId))
            return
        }
        // Archive was committed before this point. Its claims cancel new sends;
        // wait for any sender which passed the active check before stopping a tab.
        try {
            let timer: ReturnType<typeof setTimeout> | undefined
            try {
                await Promise.race([
                    this.options.quiesce?.(roomId) ?? Promise.resolve(),
                    new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('In-flight Room work did not settle')), 10_000) })
                ])
            } finally { if (timer) clearTimeout(timer) }
        } catch {
            for (const target of job.targets.filter(item => item.state === 'pending' || item.state === 'stopping')) {
                this.emit(namespace, this.store.setTerminationTargetState(namespace, roomId, target.memberId,
                    'blocked', 'in-flight-not-settled'))
            }
            return
        }
        for (const item of job.targets) {
            if (item.state !== 'pending' && item.state !== 'stopping' && item.state !== 'blocked') continue
            // A 409 foreground change needs a new owner-confirmed preflight. A
            // missing tmux identity must never be silently accepted on retry.
            if (item.state === 'blocked') continue
            try {
                this.emit(namespace, this.store.setTerminationTargetState(namespace, roomId, item.memberId, 'stopping'))
                const result = await this.request('/api/internal/agent-room/owned/terminate', {
                    method: 'POST', body: JSON.stringify({ command_id: job.commandId, target: item.target })
                }) as { state?: string }
                if (result.state !== 'stopped') throw new TerminalRejection(503, 'terminal-unconfirmed')
                this.emit(namespace, this.store.setTerminationTargetState(namespace, roomId, item.memberId, 'stopped'))
            } catch (error) {
                const code = error instanceof TerminalRejection ? error.code : 'terminal-unavailable'
                const state = code === 'agent-identity-changed' ? 'reconfirmation-required' : 'blocked'
                this.emit(namespace, this.store.setTerminationTargetState(namespace, roomId, item.memberId,
                    state, code, error instanceof TerminalRejection ? error.safeDetails : null))
            }
        }
        // The final inventory is a separate read after all known targets have
        // settled. Closing is never a side effect of a target-state update.
        try {
            await this.checkInventory(namespace, roomId, job.targets.map(item => item.target))
            this.store.clearTerminationInventoryError(namespace, roomId)
        } catch {
            this.emit(namespace, this.store.markTerminationInventoryUnavailable(namespace, roomId))
            return
        }
        const complete = this.store.finalizeTerminationAfterInventory(namespace, roomId, userId)
        if (complete) this.emit(namespace, complete)
    }

    private emit(namespace: string, event: { roomId: string; id: string; seq: number }): void {
        this.options.onEvent?.(namespace, event)
        const latest = this.store.latestEventEnvelope(event.roomId)?.event
        if (latest && latest.seq > event.seq && latest.kind === 'room_termination_completed') {
            this.options.onEvent?.(namespace, latest)
        }
    }

    private async request(path: string, init: RequestInit): Promise<unknown> {
        let response: Response
        try {
            response = await (this.options.fetcher ?? fetch)(`${this.options.internalUrl.replace(/\/$/, '')}${path}`, {
                ...init, signal: AbortSignal.timeout(15_000),
                headers: { 'content-type': 'application/json',
                    'x-agent-room-token': readFileSync(this.options.tokenFile, 'utf8').trim() }
            })
        } catch {
            throw new TerminalRejection(503, 'terminal-unavailable')
        }
        if (!response.ok) {
            // Never include response bodies or arbitrary provider text in Room events.
            // WT uses 409 for changed identity and 503 for unknown stop outcome.
            const detail = await response.json().catch(() => null) as { detail?: unknown } | null
            const message = typeof detail?.detail === 'string' ? detail.detail : ''
            const orphan = detail?.detail && typeof detail.detail === 'object' &&
                (detail.detail as Record<string, unknown>).error === 'Room-owned session ended with surviving child processes'
            const survivors = orphan && Array.isArray((detail!.detail as Record<string, unknown>).orphans)
                ? ((detail!.detail as Record<string, unknown>).orphans as unknown[]).slice(0, 20).map(value => {
                    const item = value && typeof value === 'object' ? value as Record<string, unknown> : {}
                    return { pid: typeof item.pid === 'number' ? item.pid : null,
                        name: typeof item.name === 'string' ? item.name.slice(0, 80) : 'unknown' }
                }) : []
            const code = response.status === 409 && message.includes('owner reconfirmation')
                ? 'agent-identity-changed' : orphan ? 'orphan-processes' : response.status === 409 ? 'tmux-identity-changed' : 'terminal-unavailable'
            throw new TerminalRejection(response.status, code, orphan ? { orphans: survivors } : null)
        }
        return response.json()
    }
}

export function createConfiguredRoomTermination(store: RoomStore,
    options: Pick<TerminationOptions, 'quiesce' | 'onEvent'>): RoomTermination {
    return new RoomTermination(store, {
        internalUrl: process.env.WEB_TERMINAL_INTERNAL_URL ?? 'http://127.0.0.1:8110',
        tokenFile: process.env.WEB_TERMINAL_INTEGRATION_TOKEN_FILE
            ?? join(homedir(), 'Library/Application Support/AgentRoom/state/credentials/web-terminal-integration-token'),
        ...options
    })
}
