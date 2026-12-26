import type { Metadata } from '@/api/types'

/**
 * A generic HAPI session ID is not a provider conversation ID. Only the
 * shared Codex runtime currently reports an exact native ID before Runner
 * acknowledges creation. Claude's first native ID remains unqualified here.
 */
export function nativeCodexBindingFromRunnerWebhook(agent: string, metadata: Metadata | undefined,
    childPid: number): { nativeSessionId: string; providerStoreFingerprint: string } | undefined {
    if (agent === 'pi') {
        if (metadata?.startedBy !== 'runner' || metadata.hostPid !== childPid || metadata.piNativeIdentitySource !== 'rpc-get-state') return undefined
        const id = metadata.piSessionId, fingerprint = metadata.piStoreFingerprint
        return id && /^[0-9a-f-]{36}$/i.test(id) && fingerprint && /^[0-9a-f]{64}$/.test(fingerprint)
            ? {nativeSessionId:id,providerStoreFingerprint:fingerprint} : undefined
    }
    if (agent === 'agy') {
        if (metadata?.startedBy !== 'runner' || metadata.hostPid !== childPid ||
            metadata.agyNativeIdentitySource !== 'acp-session') return undefined
        const id = metadata.agySessionId, fingerprint = metadata.agyStoreFingerprint
        return id && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id) &&
            fingerprint && /^[0-9a-f]{64}$/.test(fingerprint)
            ? { nativeSessionId: id, providerStoreFingerprint: fingerprint } : undefined
    }
    if (agent === 'claude') {
        if (metadata?.startedBy !== 'runner' || metadata.hostPid !== childPid ||
            metadata.claudeNativeIdentitySource !== 'sdk-session-start') return undefined
        const id = metadata.claudeSessionId, fingerprint = metadata.claudeStoreFingerprint
        return id && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id) &&
            fingerprint && /^[0-9a-f]{64}$/.test(fingerprint)
            ? { nativeSessionId: id, providerStoreFingerprint: fingerprint } : undefined
    }
    if (agent !== 'codex' || metadata?.startedBy !== 'runner' ||
        metadata.hostPid !== childPid || metadata.capabilities?.concurrentClients !== true) return undefined
    const id = metadata.codexSessionId
    const fingerprint = metadata.codexStoreFingerprint
    return id && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id) &&
        fingerprint && /^[0-9a-f]{64}$/.test(fingerprint)
        ? { nativeSessionId: id, providerStoreFingerprint: fingerprint } : undefined
}
