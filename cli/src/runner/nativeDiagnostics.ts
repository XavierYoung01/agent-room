import { realpath } from 'node:fs/promises'
import { getSessionInfo } from '@anthropic-ai/claude-agent-sdk'
import { RoomNativeDiagnosticsRequestSchema, type RoomIdentityHealth, type RoomNativeDiagnosticsResult } from '@hapi/protocol/roomLaunchReason'
import { hasPreservedClaudeSession } from './claudeSessionVault'
import { nativeStoreFingerprint } from './nativeSavedSessions'
import type { RoomLaunchLedger } from './roomLaunchLedger'

type Identity = { provider: 'codex' | 'claude' | 'pi' | 'agy'; workspace: string; nativeSessionId: string; providerStoreFingerprint: string }

/**
 * Can this saved session still be resumed? Read-only and cheap. `lost` is only said when the provider's own
 * lookup answers "no such session" for the same store and folder, and no preserved link exists; every doubt is `unknown`.
 * Only Claude is answered today: its transcripts are the ones removed by a retention timer.
 */
export async function nativeIdentityHealth(identity: Identity, deps = {
    fingerprint: nativeStoreFingerprint, realpath: (path: string) => realpath(path),
    claudeInfo: (id: string, dir: string) => getSessionInfo(id, { dir }), preserved: (id: string) => hasPreservedClaudeSession(id),
}): Promise<RoomIdentityHealth> {
    try {
        if (identity.provider !== 'claude') return 'unknown'
        if (await deps.fingerprint('claude') !== identity.providerStoreFingerprint) return 'unknown'
        const workspace = await deps.realpath(identity.workspace)
        const info = await deps.claudeInfo(identity.nativeSessionId, workspace)
        if (info && info.sessionId === identity.nativeSessionId) return 'resumable'
        return await deps.preserved(identity.nativeSessionId) ? 'resumable' : 'lost'
    } catch { return 'unknown' }
}

export async function nativeRoomDiagnostics(ledger: RoomLaunchLedger, raw: unknown,
    health: (identity: Identity) => Promise<RoomIdentityHealth> = nativeIdentityHealth): Promise<RoomNativeDiagnosticsResult> {
    const request = RoomNativeDiagnosticsRequestSchema.parse(raw)
    const launches = request.launches.map(launch => {
        const record = ledger.get(launch.roomId, launch.commandId)
        // Only launches of the asking namespace are explained.
        return { ...launch, reason: record && record.namespace === request.namespace ? ledger.reason(launch.roomId, launch.commandId) : null }
    })
    const identities: RoomNativeDiagnosticsResult['identities'] = []
    for (const identity of request.identities) identities.push({ nativeSessionId: identity.nativeSessionId, health: await health(identity) })
    return { launches, identities }
}
