import { describe, expect, it } from 'vitest'
import {
    adoptVerifiedChild, classifyRecoveredProcessGeneration, createSpawnDeduplicator, hasLiveRegisteredChild,
    releaseExitedChildDedupe, releaseRecoveredSpawnDedupe,
    type ChildRegistration, type PersistedChild, type ProcessProbe, type SpawnDeduplicator
} from './run'
import { confirmedProcessRecord } from './confirmedProcess'
import type { SpawnSessionOptions, SpawnSessionResult } from '@/modules/common/rpcTypes'
import { play, randomSteps, shrink, type Step } from '@/test/runnerLifecycleModel'

// T-190 / D-080: "is this HAPI session still running" is derived from the OS, never remembered.
// The model (src/test/runnerLifecycleModel.ts) drives the REAL deduplicator and helpers through random fault
// sequences; its pre-D-080 mode reproduces B-037/B-059 (the Morgan incident) so the checker has teeth.

const ok = (id: string): SpawnSessionResult => ({ type: 'success', sessionId: id })
const options = (existingSessionId?: string) => ({ directory: '/w', existingSessionId }) as SpawnSessionOptions

describe('spawn dedupe is a hint validated against live children', () => {
    it('without a liveness probe a settled entry answers until it is released (previous behaviour unchanged)', async () => {
        let spawns = 0
        const dedupe = createSpawnDeduplicator(async () => { spawns++; return ok('K') })
        await dedupe(options('K')); await dedupe(options('K'))
        expect(spawns).toBe(1)
        dedupe.onChildExited('K')
        await dedupe(options('K'))
        expect(spawns).toBe(2)
    })

    it('with a probe, a stale success is dropped and a new child is started', async () => {
        let live = true, spawns = 0
        const dedupe = createSpawnDeduplicator(async () => { spawns++; return ok('K') }, () => live)
        await dedupe(options('K'))
        expect(await dedupe(options('K'))).toEqual(ok('K'))
        expect(spawns).toBe(1)
        live = false
        await dedupe(options('K'))
        expect(spawns).toBe(2)
    })

    it('an in-flight spawn is coalesced even though no child is visible yet', async () => {
        let release!: () => void, spawns = 0
        const gate = new Promise<void>(resolve => { release = resolve })
        const dedupe = createSpawnDeduplicator(async () => { spawns++; await gate; return ok('K') }, () => false)
        const first = dedupe(options('K')), second = dedupe(options('K'))
        release()
        await Promise.all([first, second])
        expect(spawns).toBe(1)
    })

    it('two callers that both find a stale entry start exactly one replacement', async () => {
        let live = true, spawns = 0
        const dedupe = createSpawnDeduplicator(async () => { spawns++; await Promise.resolve(); return ok('K') }, async () => live)
        await dedupe(options('K'))
        live = false
        await Promise.all([dedupe(options('K')), dedupe(options('K')), dedupe(options('K'))])
        expect(spawns).toBe(2)
    })

    it('a probe that throws is not evidence of exit: the entry is kept', async () => {
        let spawns = 0
        const dedupe = createSpawnDeduplicator(async () => { spawns++; return ok('K') }, () => { throw new Error('registry unreadable') })
        await dedupe(options('K')); await dedupe(options('K'))
        expect(spawns).toBe(1)
    })

    it('a failed spawn before any child exists can retry at once; a failure with a registered child waits for its exit', async () => {
        let spawns = 0, childRegistered = false
        const dedupe: SpawnDeduplicator = createSpawnDeduplicator(async () => {
            spawns++
            if (childRegistered) dedupe.markChildAlive('K')
            return { type: 'error', errorMessage: 'webhook timeout' } as SpawnSessionResult
        }, () => childRegistered)
        await dedupe(options('K')); await dedupe(options('K'))
        expect(spawns).toBe(2)
        childRegistered = true
        await dedupe(options('K'))
        expect(spawns).toBe(3)
        await dedupe(options('K'))
        expect(spawns).toBe(3)
        childRegistered = false
        await dedupe(options('K'))
        expect(spawns).toBe(4)
    })
})

describe('derived liveness helpers', () => {
    const probe = (alive: Record<number, string | null>): ProcessProbe => ({
        isAlive: pid => pid in alive,
        startMarker: pid => alive[pid] ?? null
    })
    const registration = (over: Partial<ChildRegistration> = {}): ChildRegistration =>
        ({ pid: 10, sessionIds: ['K'], processStartMarker: 'm1', ...over })

    it('a live process with the persisted start marker is the child', () => {
        expect(hasLiveRegisteredChild('K', [registration()], probe({ 10: 'm1' }))).toBe(true)
    })
    it('an exited process is not', () => {
        expect(hasLiveRegisteredChild('K', [registration()], probe({}))).toBe(false)
    })
    it('a reused PID (different start marker) is not our child', () => {
        expect(hasLiveRegisteredChild('K', [registration()], probe({ 10: 'other' }))).toBe(false)
    })
    it('a live process whose marker cannot be read counts as alive (unknown is not exit evidence)', () => {
        expect(hasLiveRegisteredChild('K', [registration()], probe({ 10: null }))).toBe(true)
    })
    it('a child this Runner holds a handle to needs no marker', () => {
        expect(hasLiveRegisteredChild('K', [registration({ processStartMarker: undefined })], probe({ 10: 'x' }))).toBe(true)
    })
    it('registrations for other sessions and undefined ids never match', () => {
        expect(hasLiveRegisteredChild('K', [registration({ sessionIds: ['other', undefined] })], probe({ 10: 'm1' }))).toBe(false)
    })
    it('any one of several registrations being live is enough', () => {
        const registrations = [registration({ pid: 10 }), registration({ pid: 11, processStartMarker: 'm2' })]
        expect(hasLiveRegisteredChild('K', registrations, probe({ 11: 'm2' }))).toBe(true)
    })

    it('heartbeat adoption records the reverse mapping so exit releases the key (B-037, B-059)', async () => {
        let spawns = 0
        const dedupe = createSpawnDeduplicator(async () => { spawns++; return ok('K') })
        const maps = { pidToRequestedSessionId: new Map<number, string>(), pidToConfirmedSessionId: new Map<number, string>(), existingSessionIdByChildPid: new Map<number, string>() }
        const persisted: PersistedChild = { requestedSessionId: 'K', confirmedSessionId: 'K', pid: 10, processStartMarker: 'm1' }
        adoptVerifiedChild(10, persisted, maps, dedupe)
        expect(maps.existingSessionIdByChildPid.get(10)).toBe('K')
        expect(await dedupe(options('K'))).toEqual(ok('K'))
        expect(spawns).toBe(0)
        releaseRecoveredSpawnDedupe(10, maps.existingSessionIdByChildPid, dedupe)
        await dedupe(options('K'))
        expect(spawns).toBe(1)
    })

    it('releasing an exited child keeps a key that another live child still holds', async () => {
        let spawns = 0
        const dedupe = createSpawnDeduplicator(async () => { spawns++; return ok('K') })
        dedupe.recoverChild('K', ok('K'))
        releaseExitedChildDedupe(['K', undefined], dedupe, id => id === 'K')
        await dedupe(options('K'))
        expect(spawns).toBe(0)
        releaseExitedChildDedupe(['K'], dedupe, () => false)
        await dedupe(options('K'))
        expect(spawns).toBe(1)
    })
})

const SEEDS = 3000

describe('executable lifecycle model of the Runner (D-080)', () => {
    it('the Morgan incident: fresh launch, heartbeat adoption, stop, resume', async () => {
        const incident: Step[] = [{ op: 'spawnFresh' }, { op: 'heartbeat' }, { op: 'stop', pick: 0 }, { op: 'resume', pick: 0 }]
        const before = await play('legacy', incident)
        expect(before.violation).toContain('stale cached success')
        expect((await play('derived', incident)).violation).toBeNull()
    })

    it('a child that exits without the Runner noticing is still replaced by a resume', async () => {
        const unnoticed: Step[] = [{ op: 'spawnFresh' }, { op: 'heartbeat' }, { op: 'exitLater', pick: 0 }, { op: 'resume', pick: 0 }]
        expect((await play('derived', unnoticed)).violation).toBeNull()
    })

    it(`derived liveness holds on ${SEEDS} random fault sequences (spawn, heartbeat, exit, stop, resume, restart)`, async () => {
        for (let seed = 1; seed <= SEEDS; seed++) {
            const steps = randomSteps(seed)
            const outcome = await play('derived', steps)
            if (outcome.violation) {
                const minimal = await shrink('derived', steps)
                throw new Error(`seed ${seed}: ${outcome.violation}\nminimal trace: ${JSON.stringify(minimal)}`)
            }
        }
    })

    it('the model has teeth: the pre-D-080 wiring violates it, with a short counterexample', async () => {
        let found: { seed: number; minimal: Step[]; violation: string } | null = null
        let violations = 0
        for (let seed = 1; seed <= SEEDS; seed++) {
            const steps = randomSteps(seed)
            const outcome = await play('legacy', steps)
            if (!outcome.violation) continue
            violations++
            if (!found || steps.length < found.minimal.length) found = { seed, minimal: await shrink('legacy', steps), violation: outcome.violation }
        }
        expect(violations).toBeGreaterThan(SEEDS / 10)
        expect(found).not.toBeNull()
        expect(found!.minimal.length).toBeLessThanOrEqual(5)
        expect(found!.violation).toContain('stale cached success')
    })
})
