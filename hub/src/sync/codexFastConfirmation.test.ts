import { describe, expect, it } from 'bun:test'
import { Store } from '../store'
import { RpcRegistry } from '../socket/rpcRegistry'
import { SyncEngine } from './syncEngine'

const unconfirmed = 'Native settings update is not confirmed; reconnect before retrying'
function fixture() {
    const store = new Store(':memory:')
    const engine = new SyncEngine(store, { of: () => ({ to: () => ({ emit() {} }) }) } as never,
        new RpcRegistry(), { broadcast() {} } as never)
    const session = engine.getOrCreateSession('codex-fast', {
        path: '/tmp', host: 'local', flavor: 'codex', codexSessionId: 'native-thread',
        nativeBootId: 'boot', hostPid: 123, capabilities: { concurrentClients: true }
    }, null, 'default')
    engine.handleSessionAlive({ sid: session.id, time: Date.now(), serviceTier: 'fast' })
    const report = (serviceTier: string | null = 'standard', time = Date.now()) =>
        engine.handleSessionAlive({ sid: session.id, time, serviceTier })
    const rpc = engine as unknown as { rpcGateway: { requestSessionConfig: (id: string, config: unknown) => Promise<unknown> } }
    let calls = 0
    const reply = (act: () => void, result: unknown = { error: unconfirmed }) => {
        rpc.rpcGateway.requestSessionConfig = async () => { calls++; act(); return result }
    }
    return { store, engine, session, report, reply, calls: () => calls,
        close: () => { engine.stop(); store.close() } }
}

describe('native Codex Fast confirmation', () => {
    it('accepts a fresh Standard report from an older worker without retrying or restarting it', async () => {
        const f = fixture()
        try {
            f.reply(() => f.report())
            await f.engine.applySessionConfig(f.session.id, { serviceTier: 'standard' })
            expect(f.engine.getSession(f.session.id)?.serviceTier).toBe('standard')
            expect(f.store.sessions.getSession(f.session.id)?.serviceTier).toBe('standard')
            expect(f.calls()).toBe(1)
        } finally { f.close() }
    })
    for (const scenario of ['cached', 'missing-tier', 'old-report', 'priority', 'new-runtime', 'inactive', 'other-error', 'other-fields'] as const) {
        it(`does not turn ${scenario} into a success`, async () => {
            const f = fixture()
            try {
                if (scenario === 'cached' || scenario === 'missing-tier') f.report()
                f.reply(() => {
                    if (scenario === 'cached') return
                    if (scenario === 'missing-tier') { f.engine.handleSessionAlive({ sid: f.session.id, time: Date.now() }); return }
                    f.report(scenario === 'priority' ? 'fast' : 'standard', scenario === 'old-report' ? Date.now() - 60_000 : Date.now())
                    if (scenario === 'new-runtime') f.session.metadata!.nativeBootId = 'other-boot'
                    if (scenario === 'inactive') f.session.active = false
                }, { error: scenario === 'other-error' ? 'Disconnected' : unconfirmed })
                await expect(f.engine.applySessionConfig(f.session.id, { serviceTier: 'standard',
                    ...(scenario === 'other-fields' ? { model: 'other-model' } : {}) })).rejects.toThrow()
                expect(f.calls()).toBe(1)
            } finally { f.close() }
        })
    }
    it('rejects a successful RPC with the wrong applied tier', async () => {
        const f = fixture()
        try {
            f.reply(() => {}, { applied: { serviceTier: 'fast' } })
            await expect(f.engine.applySessionConfig(f.session.id, { serviceTier: 'standard' })).rejects.toThrow('service tier')
            expect(f.engine.getSession(f.session.id)?.serviceTier).toBe('fast')
        } finally { f.close() }
    })
})
