import type { Session } from '@/types/api'
import type { NormalizedMessage } from '@/chat/types'
import type { LatestUsage } from '@/chat/reducer'
import { nativeSessionContext } from './nativeSessionContext'

export type RoomContextDisplay = {
    contextSize?: number
    contextWindow: number | null
    contextCacheRead?: number
    contextModel?: string | null
    contextStatus?: 'after-compaction' | 'pending'
}

export function latestRoomCompactBoundary(session: Session, messages: readonly NormalizedMessage[], previous: NormalizedMessage | null = null): NormalizedMessage | null {
    const nativeId = session.metadata?.claudeSessionId ?? session.metadata?.codexSessionId ?? session.metadata?.piSessionId
    let latest: NormalizedMessage | null = null
    for (const message of [...(previous ? [previous] : []), ...messages]) {
        if (message.role !== 'event' || message.content.type !== 'compact' || message.isSidechain
            || (message.content.nativeSessionId && message.content.nativeSessionId !== nativeId)) continue
        if (!latest || message.createdAt >= latest.createdAt) latest = message
    }
    return latest
}

/** A compact snapshot is a historical measurement, never a live zero or a
 * model-name estimate. Only a later parent-context measurement supersedes it. */
export function roomContextDisplay(session: Session, messages: readonly NormalizedMessage[], latestUsage: LatestUsage | null,
    rememberedBoundary: NormalizedMessage | null = null): RoomContextDisplay {
    const nativeId = session.metadata?.claudeSessionId ?? session.metadata?.codexSessionId ?? session.metadata?.piSessionId
    const boundary = latestRoomCompactBoundary(session,messages,rememberedBoundary)
    const event = boundary?.role === 'event' && boundary.content.type === 'compact' ? boundary.content : null
    const native = nativeSessionContext(session)
    const boundaryTime = boundary?.agentTimestamp ?? boundary?.createdAt ?? -Infinity
    if (native && (!boundary || native.observedAt >= boundaryTime || native.measurementId === event?.nativeUuid)
        && (!boundary || native.usedTokens > 0)) {
        return { contextSize: native.usedTokens, contextWindow: native.windowTokens,
            ...(native.measurementId === event?.nativeUuid ? { contextStatus: 'after-compaction' as const } : {}) }
    }
    if (latestUsage && (!boundary || latestUsage.timestamp > boundary.createdAt)
        && (!latestUsage.nativeSessionId || latestUsage.nativeSessionId === nativeId)
        && Number.isFinite(latestUsage.contextSize) && latestUsage.contextSize > 0) {
        return { contextSize: latestUsage.contextSize, contextWindow: latestUsage.contextWindow,
            contextCacheRead: latestUsage.cacheRead, contextModel: latestUsage.model }
    }
    if (event && event.nativeSessionId === nativeId && typeof event.postTokens === 'number'
        && Number.isSafeInteger(event.postTokens) && event.postTokens > 0) {
        return { contextSize: event.postTokens, contextWindow: null, contextStatus: 'after-compaction' }
    }
    return { contextWindow: null, contextStatus: 'pending' }
}

/** Current maintenance status comes from the request and the exact native receipt. */
export function roomCompactionStatus(session: Session,
    policy: import('@hapi/protocol/roomAgentPolicy').RoomContextPolicy | undefined,
    messages: readonly import('@/types/api').DecryptedMessage[], now = Date.now()): {label: string; hideBoundarySince?: number} | null {
    const latest = [...messages].reverse().find(row => {
        const content = row.content as {role?: string; meta?: {nativeRoomMaintenance?: string}} | null
        return content?.role === 'user' && content.meta?.nativeRoomMaintenance !== 'continue'
    })
    const input = latest?.content as { content?: {text?: string}; meta?: {nativeRoomMaintenance?: string} } | undefined
    const automatic = input?.meta?.nativeRoomMaintenance === 'auto-compact'
    if (latest?.localId && (automatic || input?.content?.text?.trim() === '/compact')) {
        const receipt = session.metadata?.nativeRoomCompaction
        const nativeId = session.metadata?.claudeSessionId ?? session.metadata?.codexSessionId ?? session.metadata?.piSessionId
        const matching = receipt?.localId === latest.localId && receipt.nativeSessionId === nativeId ? receipt : null
        if (matching || automatic || input?.meta?.nativeRoomMaintenance === 'manual-compact') {
            const state = matching?.state ?? 'running'
            const label = state === 'completed' ? 'Compacted' : state === 'failed' ? 'Compaction failed'
                : state === 'unconfirmed' || !session.active || (!matching && now - latest.createdAt > 120_000)
                    ? 'Compaction unconfirmed' : automatic ? 'Auto-compacting…' : 'Compacting…'
            return {label, hideBoundarySince: latest.createdAt}
        }
    }

    const usage = nativeSessionContext(session)
    if (policy?.mode !== 'automatic' || !usage || !session.active || now - usage.observedAt > 120_000) return null
    const reached = usage.usedTokens * 100 >= policy.triggerPercent * usage.windowTokens ||
        usage.windowTokens - usage.usedTokens <= policy.reserveTokens
    if (!reached) return null
    if (session.thinking) return { label: 'Waiting for current turn to finish' }
    if (Object.keys(session.agentState?.requests ?? {}).length) return { label: 'Waiting for pending Agent requests' }
    return { label: 'Waiting for a safe point to compact' }
}
