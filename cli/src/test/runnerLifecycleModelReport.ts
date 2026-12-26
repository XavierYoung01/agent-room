// Prints what the lifecycle model actually exercised, for the T-190 evidence record. Run: bun src/test/runnerLifecycleModelReport.ts
import { play, randomSteps, shrink, type Mode, type Step } from './runnerLifecycleModel'

const SEEDS = 3000
for (const mode of ['legacy', 'derived'] as Mode[]) {
    const executed: Record<string, number> = {}
    let violations = 0
    let shortest: { seed: number; minimal: Step[]; violation: string } | null = null
    for (let seed = 1; seed <= SEEDS; seed++) {
        const steps = randomSteps(seed)
        const outcome = await play(mode, steps)
        for (const [op, count] of Object.entries(outcome.executed)) executed[op] = (executed[op] ?? 0) + count
        if (!outcome.violation) continue
        violations++
        if (!shortest || steps.length < shortest.minimal.length) shortest = { seed, minimal: await shrink(mode, steps), violation: outcome.violation }
    }
    console.log(JSON.stringify({ mode, traces: SEEDS, violations, stepsExecuted: executed, shortestCounterexample: shortest }, null, 1))
}
