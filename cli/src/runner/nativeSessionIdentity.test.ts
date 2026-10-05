import { describe, expect, it } from 'vitest'
import type { Metadata } from '@/api/types'
import { nativeCodexBindingFromRunnerWebhook } from './nativeSessionIdentity'

const nativeId = '97cf69bb-bacb-46dd-a7f9-62c23ae74360'
const providerStoreFingerprint = 'a'.repeat(64)
const metadata = { path: '/tmp', host: 'local', startedBy: 'runner', hostPid: 42,
    codexSessionId: nativeId, codexStoreFingerprint: providerStoreFingerprint,
    capabilities: { concurrentClients: true } } as Metadata

describe('Runner native identity acknowledgement', () => {
    it('reports the exact Codex thread only for this child generation', () => {
        expect(nativeCodexBindingFromRunnerWebhook('codex', metadata, 42))
            .toEqual({ nativeSessionId: nativeId, providerStoreFingerprint })
        expect(nativeCodexBindingFromRunnerWebhook('codex', metadata, 43)).toBeUndefined()
        expect(nativeCodexBindingFromRunnerWebhook('codex', { ...metadata, startedBy: 'terminal' }, 42)).toBeUndefined()
        expect(nativeCodexBindingFromRunnerWebhook('codex', { ...metadata, capabilities: undefined }, 42)).toBeUndefined()
        expect(nativeCodexBindingFromRunnerWebhook('codex', { ...metadata, codexSessionId: 'stale-name' }, 42)).toBeUndefined()
        expect(nativeCodexBindingFromRunnerWebhook('codex', { ...metadata, codexStoreFingerprint: undefined }, 42)).toBeUndefined()
    })

    it('does not convert a Claude or generic HAPI webhook into a native receipt', () => {
        expect(nativeCodexBindingFromRunnerWebhook('claude', { ...metadata, claudeSessionId: nativeId }, 42)).toBeUndefined()
        expect(nativeCodexBindingFromRunnerWebhook('codex', { ...metadata, codexSessionId: undefined }, 42)).toBeUndefined()
    })
})

it('requires a real Claude SessionStart, same child PID and store', () => {
    const claude = { ...metadata, claudeSessionId: nativeId,
        claudeStoreFingerprint: providerStoreFingerprint, claudeNativeIdentitySource: 'sdk-session-start' as const }
    expect(nativeCodexBindingFromRunnerWebhook('claude', claude, 42))
        .toEqual({ nativeSessionId: nativeId, providerStoreFingerprint })
    expect(nativeCodexBindingFromRunnerWebhook('claude', claude, 43)).toBeUndefined()
    expect(nativeCodexBindingFromRunnerWebhook('claude', { ...claude, claudeNativeIdentitySource: undefined }, 42)).toBeUndefined()
    expect(nativeCodexBindingFromRunnerWebhook('claude', { ...claude, claudeStoreFingerprint: undefined }, 42)).toBeUndefined()
})
