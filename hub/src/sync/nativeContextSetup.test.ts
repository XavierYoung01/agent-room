import { describe, expect, it } from 'bun:test'
import { SyncEngine } from './syncEngine'

describe('native context setup telemetry', () => {
    it('never derives a native limit from stale, foreign, or model-less usage', () => {
        const policy = { nativeSessionId: 'native', revision: 3, policy: { mode: 'automatic', triggerPercent: 80, reserveTokens: 8000 } }
        const usage = { nativeSessionId: 'native', model: 'mock', usedTokens: 100, windowTokens: 258400, observedAt: Date.now(), source: 'codex-app-server' }
        for (const [patch, expected] of [[{}, 258400], [{observedAt:Date.now()-121000}, null],
            [{nativeSessionId:'foreign'}, null], [{model:undefined}, null], [{model:'other'}, null]] as const) {
            const host = { getSessionByNamespace: () => ({model:'mock', metadata:{codexSessionId:'native',nativeRoomContext:{...usage,...patch}}}),
                store:{rooms:{native:{getSessionContextPolicy:()=>policy}}} }
            expect(SyncEngine.prototype.nativeRoomContextSetup.call(host as unknown as SyncEngine,'private','test')?.windowTokens).toBe(expected)
        }
    })
})
