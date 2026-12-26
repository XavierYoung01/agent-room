// Executable lifecycle model of the Runner's session liveness (T-190, D-080). Test support only: nothing in
// the product imports this file.
//
// The Runner's wiring from run.ts (spawn registration, webhook, heartbeat sweep, exit handler, startup
// recovery) is reproduced over a fake OS. The deduplicator, the liveness helper, the adoption and release
// helpers and the generation classifier are the production functions, so a change to them changes the model.
// Mode 'legacy' wires them the way run.ts did before D-080 and reproduces B-037/B-059 (the Morgan incident).
import {
    adoptVerifiedChild, classifyRecoveredProcessGeneration, createSpawnDeduplicator, hasLiveRegisteredChild,
    releaseExitedChildDedupe,
    type ChildRegistration, type PersistedChild, type ProcessProbe, type SpawnDeduplicator
} from '@/runner/run'
import { confirmedProcessRecord } from '@/runner/confirmedProcess'
import type { SpawnSessionOptions, SpawnSessionResult } from '@/modules/common/rpcTypes'

export type Mode = 'legacy' | 'derived'

const ok = (id: string): SpawnSessionResult => ({ type: 'success', sessionId: id })

export class SimRunner {
    readonly os = new Map<number, { alive: boolean; marker: string; hosts: string }>()
    private nextPid = 100
    spawns = 0
    readonly rows: string[] = []
    entryExpected = new Set<string>()
    existingSessionIdByChildPid = new Map<number, string>()
    pidToRequestedSessionId = new Map<number, string>()
    pidToConfirmedSessionId = new Map<number, string>()
    tracked = new Set<number>()
    persisted = new Map<number, PersistedChild>()
    disk: PersistedChild[] = []
    spawnSession!: SpawnDeduplicator
    readonly probe: ProcessProbe = {
        isAlive: pid => this.os.get(pid)?.alive === true,
        startMarker: pid => { const process = this.os.get(pid); return process?.alive ? process.marker : null }
    }

    constructor(readonly mode: Mode) { this.freshDedupe() }

    registrations(): ChildRegistration[] {
        const pids = new Set<number>([...this.tracked, ...this.existingSessionIdByChildPid.keys(), ...this.pidToRequestedSessionId.keys(),
            ...this.pidToConfirmedSessionId.keys(), ...this.persisted.keys()])
        return [...pids].map(pid => {
            const persisted = this.persisted.get(pid)
            return { pid, processStartMarker: persisted?.processStartMarker, sessionIds: [this.existingSessionIdByChildPid.get(pid),
                this.pidToRequestedSessionId.get(pid), this.pidToConfirmedSessionId.get(pid), persisted?.requestedSessionId, persisted?.confirmedSessionId] }
        })
    }
    readonly stillLive = (sessionId: string) => hasLiveRegisteredChild(sessionId, this.registrations(), this.probe)

    private freshDedupe() {
        this.spawnSession = createSpawnDeduplicator(spawn => this.spawnOnce(spawn), this.mode === 'derived' ? this.stillLive : undefined)
    }
    private persist(pid: number, record: PersistedChild | null) {
        if (record) this.persisted.set(pid, record); else this.persisted.delete(pid)
        this.disk = [...this.persisted.values()].map(entry => ({ ...entry }))
    }

    /** run.ts spawnSessionOnce: the OS process exists, the child registers, its webhook arrives. */
    async spawnOnce(spawn: SpawnSessionOptions): Promise<SpawnSessionResult> {
        const pid = this.nextPid++, marker = `start-${pid}`
        const hosts = spawn.existingSessionId ?? `row-${pid}`
        this.os.set(pid, { alive: true, marker, hosts })
        this.spawns++
        if (!this.rows.includes(hosts)) this.rows.push(hosts)
        this.tracked.add(pid)
        if (spawn.existingSessionId) {
            this.existingSessionIdByChildPid.set(pid, spawn.existingSessionId)
            this.spawnSession.markChildAlive(spawn.existingSessionId)
            this.pidToRequestedSessionId.set(pid, spawn.existingSessionId)
            this.persist(pid, { requestedSessionId: spawn.existingSessionId, pid, processStartMarker: marker })
            this.entryExpected.add(hosts)
        }
        this.pidToConfirmedSessionId.set(pid, hosts)
        const record = confirmedProcessRecord(hosts, pid, marker, this.persisted.get(pid))
        if (record) this.persist(pid, record)
        return ok(hosts)
    }

    /** run.ts heartbeat: prune dead children, adopt verified ones. */
    heartbeat() {
        for (const pid of new Set([...this.tracked, ...this.existingSessionIdByChildPid.keys()])) {
            if (!this.probe.isAlive(pid)) { this.onChildExited(pid); continue }
            const persisted = this.persisted.get(pid)
            if (!persisted) continue
            const generation = classifyRecoveredProcessGeneration(true, this.probe.startMarker(pid), persisted.processStartMarker)
            if (generation === 'exited') { this.onChildExited(pid); continue }
            if (generation !== 'verified' || this.pidToRequestedSessionId.get(pid) === persisted.requestedSessionId) continue
            if (this.mode === 'derived') {
                adoptVerifiedChild(pid, persisted, { pidToRequestedSessionId: this.pidToRequestedSessionId,
                    pidToConfirmedSessionId: this.pidToConfirmedSessionId, existingSessionIdByChildPid: this.existingSessionIdByChildPid }, this.spawnSession)
            } else {
                // The sweep as it was before D-080: adopts the child but records no pid -> HAPI row mapping.
                this.pidToRequestedSessionId.set(pid, persisted.requestedSessionId)
                if (persisted.confirmedSessionId) this.pidToConfirmedSessionId.set(pid, persisted.confirmedSessionId)
                this.spawnSession.recoverChild(persisted.requestedSessionId, persisted.confirmedSessionId
                    ? ok(persisted.confirmedSessionId) : { type: 'error', errorMessage: 'still starting' } as SpawnSessionResult)
            }
            this.entryExpected.add(persisted.requestedSessionId)
        }
    }

    /** run.ts onChildExited. */
    onChildExited(pid: number) {
        const requested = this.pidToRequestedSessionId.get(pid), confirmed = this.pidToConfirmedSessionId.get(pid)
        const existing = this.existingSessionIdByChildPid.get(pid)
        if (this.mode === 'legacy' && existing) this.spawnSession.onChildExited(existing)
        this.existingSessionIdByChildPid.delete(pid); this.tracked.delete(pid)
        this.pidToRequestedSessionId.delete(pid); this.pidToConfirmedSessionId.delete(pid)
        if (this.persisted.has(pid)) this.persist(pid, null)
        if (this.mode === 'derived') releaseExitedChildDedupe([existing, requested, confirmed], this.spawnSession, this.stillLive)
    }

    /** A Runner process restart: memory is lost, the persisted records are reloaded (run.ts startup recovery). */
    restart() {
        this.existingSessionIdByChildPid = new Map(); this.pidToRequestedSessionId = new Map(); this.pidToConfirmedSessionId = new Map()
        this.tracked = new Set(); this.entryExpected = new Set()
        this.persisted = new Map(this.disk.map(record => [record.pid, { ...record }]))
        this.freshDedupe()
        for (const [pid, record] of [...this.persisted]) {
            const alive = this.probe.isAlive(pid)
            const generation = classifyRecoveredProcessGeneration(alive, alive ? this.probe.startMarker(pid) : null, record.processStartMarker)
            if (generation === 'verified') {
                this.pidToRequestedSessionId.set(pid, record.requestedSessionId)
                if (record.confirmedSessionId) this.pidToConfirmedSessionId.set(pid, record.confirmedSessionId)
            } else if (generation === 'exited') this.persisted.delete(pid)
        }
        this.disk = [...this.persisted.values()].map(entry => ({ ...entry }))
        for (const [pid, record] of this.persisted) {
            const verified = this.pidToRequestedSessionId.get(pid) === record.requestedSessionId
            this.existingSessionIdByChildPid.set(pid, record.requestedSessionId)
            this.spawnSession.recoverChild(record.requestedSessionId, verified && record.confirmedSessionId
                ? ok(record.confirmedSessionId) : { type: 'error', errorMessage: 'verification pending' } as SpawnSessionResult)
            this.entryExpected.add(record.requestedSessionId)
        }
    }

    aliveFor(row: string) { return [...this.os.values()].filter(process => process.alive && process.hosts === row).length }
    alivePids() { return [...this.os].filter(([, process]) => process.alive).map(([pid]) => pid).sort((a, b) => a - b) }
    kill(pid: number) { const process = this.os.get(pid); if (process) process.alive = false }

    async request(row: string) {
        const before = this.spawns
        await this.spawnSession({ directory: '/w', existingSessionId: row } as SpawnSessionOptions)
        return this.spawns - before
    }
}

export type Step =
    | { op: 'spawnFresh' } | { op: 'heartbeat' } | { op: 'restart' }
    | { op: 'exitNow' | 'exitLater' | 'stop' | 'resume' | 'resumeAgain'; pick: number }

export type PlayResult = { violation: string | null; at: number; executed: Record<string, number> }

export async function play(mode: Mode, steps: Step[]): Promise<PlayResult> {
    const sim = new SimRunner(mode)
    const executed: Record<string, number> = {}
    const ran = (op: string) => { executed[op] = (executed[op] ?? 0) + 1 }
    for (const [at, step] of steps.entries()) {
        const pick = <T,>(items: T[], index: number) => items.length ? items[index % items.length] : undefined
        if (step.op === 'spawnFresh') { ran(step.op); await sim.spawnSession({ directory: '/w' } as SpawnSessionOptions) }
        else if (step.op === 'heartbeat') { ran(step.op); sim.heartbeat() }
        else if (step.op === 'restart') { ran(step.op); sim.restart() }
        else if (step.op === 'exitNow' || step.op === 'exitLater') {
            const pid = pick(sim.alivePids(), step.pick)
            if (pid !== undefined) { ran(step.op); sim.kill(pid); if (step.op === 'exitNow') sim.onChildExited(pid) }
        } else if (step.op === 'stop') {
            const pid = pick(sim.alivePids(), step.pick)
            if (pid !== undefined) { ran(step.op); sim.kill(pid); sim.onChildExited(pid) }
        } else if (step.op === 'resume') {
            // The Hub only resumes a session whose previous process has exited (its verified-exit gate).
            const row = pick(sim.rows.filter(candidate => sim.aliveFor(candidate) === 0), step.pick)
            if (row !== undefined) {
                ran(step.op)
                const started = await sim.request(row)
                if (started !== 1) return { at, executed, violation: `resume of ${row}: no live child existed, ${started} child(ren) were started (stale cached success)` }
            }
        } else if (step.op === 'resumeAgain') {
            // A repeated request while the child lives and the Runner has registered it must not add a second child.
            const row = pick(sim.rows.filter(candidate => sim.aliveFor(candidate) === 1 && sim.entryExpected.has(candidate)), step.pick)
            if (row !== undefined) {
                ran(step.op)
                const started = await sim.request(row)
                if (started !== 0) return { at, executed, violation: `repeated request for ${row} while its child is alive started ${started} more child(ren)` }
            }
        }
        for (const row of sim.rows) if (sim.aliveFor(row) > 1) return { at, executed, violation: `two live children host ${row}` }
    }
    return { violation: null, at: -1, executed }
}

export function mulberry32(seed: number) {
    let state = seed >>> 0
    return () => {
        state = (state + 0x6D2B79F5) >>> 0
        let t = state
        t = Math.imul(t ^ (t >>> 15), t | 1)
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
}

export function randomSteps(seed: number): Step[] {
    const random = mulberry32(seed)
    const length = 3 + Math.floor(random() * 22)
    const ops: Step['op'][] = ['spawnFresh', 'spawnFresh', 'heartbeat', 'heartbeat', 'exitNow', 'exitLater', 'stop', 'resume', 'resume', 'resumeAgain', 'restart']
    return Array.from({ length }, () => {
        const op = ops[Math.floor(random() * ops.length)]!
        return op === 'spawnFresh' || op === 'heartbeat' || op === 'restart' ? { op } : { op, pick: Math.floor(random() * 4) }
    })
}

/** Delta-debug a failing trace down to a minimal one. */
export async function shrink(mode: Mode, steps: Step[]): Promise<Step[]> {
    let current = steps
    for (let changed = true; changed;) {
        changed = false
        for (let index = 0; index < current.length; index++) {
            const candidate = current.filter((_, position) => position !== index)
            if ((await play(mode, candidate)).violation) { current = candidate; changed = true; break }
        }
    }
    return current
}
