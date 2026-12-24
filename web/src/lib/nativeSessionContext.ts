import type { Session } from '@/types/api'

/** Same native evidence in Room settings and HAPI conversation, never model-name estimates. */
export function nativeSessionContext(session: Session | null | undefined) {
    const value = session?.metadata?.nativeRoomContext
    const nativeId = value?.source === 'claude-sdk' ? session?.metadata?.claudeSessionId
        : value?.source === 'pi-rpc' ? session?.metadata?.piSessionId
        : value?.source === 'codex-app-server' ? session?.metadata?.codexSessionId : undefined
    if (!value || !nativeId || value.nativeSessionId !== nativeId || !value.measurementId ||
        !Number.isFinite(value.usedTokens) || value.usedTokens < 0 ||
        !Number.isFinite(value.windowTokens) || value.windowTokens <= 0 ||
        !Number.isFinite(value.observedAt)) return null
    return value
}
