import { z } from 'zod'

/** Why a start or resume of a Room Agent did not bind (D-084, T-208). The table is closed:
 *  anything the Runner cannot recognise is `unknown`, never a guess. */
export const ROOM_LAUNCH_REASONS = {
    session_lost: { kind: 'permanent', text: 'The saved session no longer exists on this computer, so this Agent cannot be resumed.' },
    session_in_use: { kind: 'transient', text: 'The saved session is still held by another process.' },
    usage_unverified: { kind: 'transient', text: 'The Runner could not check whether the saved session is in use.' },
    store_changed: { kind: 'owner', text: 'The provider account or data folder is not the one this Agent was created with.' },
    workspace_unavailable: { kind: 'owner', text: 'The Agent folder is missing or no longer allowed for the Runner.' },
    provider_message_too_large: { kind: 'permanent', text: 'The provider sent more history than this Runner version can load.' },
    provider_connection_closed: { kind: 'transient', text: 'The connection to the provider closed while the Agent was starting.' },
    start_timeout: { kind: 'transient', text: 'The Agent process did not report in before the time limit.' },
    provider_exited: { kind: 'unknown', text: 'The Agent process exited while starting.' },
    unknown: { kind: 'unknown', text: 'The start failed for a reason the Runner did not recognise.' },
} as const satisfies Record<string, { kind: 'transient' | 'permanent' | 'owner' | 'unknown'; text: string }>

export type RoomLaunchReasonCode = keyof typeof ROOM_LAUNCH_REASONS
const codes = Object.keys(ROOM_LAUNCH_REASONS) as [RoomLaunchReasonCode, ...RoomLaunchReasonCode[]]

export const RoomLaunchReasonSchema = z.object({
    code: z.enum(codes),
    phase: z.enum(['preflight', 'spawn']),
    /** The Runner's own words, for the owner. Bounded; never parsed. */
    message: z.string().max(1200),
    at: z.number().int().nonnegative(),
}).strict()
export type RoomLaunchReason = z.infer<typeof RoomLaunchReasonSchema>

/** First match wins; the order puts the specific cause before the symptom it produces. */
const patterns: Array<[RegExp, RoomLaunchReasonCode]> = [
    [/Exact saved \w+ session is unavailable|Pi session .*not found/i, 'session_lost'],
    [/conversation is still in use/i, 'session_in_use'],
    [/Could not verify whether this conversation is in use/i, 'usage_unverified'],
    [/store identity changed|Agent store changed/i, 'store_changed'],
    [/no longer within Runner roots|outside canonical Runner roots|ENOENT.*realpath|outside_workspace_roots/i, 'workspace_unavailable'],
    [/message too large|code 1009|Max payload size exceeded/i, 'provider_message_too_large'],
    [/Shared Codex connection closed|Codex unavailable|ECONNRESET|socket hang up/i, 'provider_connection_closed'],
    [/webhook timeout/i, 'start_timeout'],
    [/exited before webhook|process error before webhook/i, 'provider_exited'],
]

export function classifyLaunchFailure(message: string, phase: 'preflight' | 'spawn', at: number): RoomLaunchReason {
    const text = message.replace(/\s+/g, ' ').trim()
    const code = patterns.find(([pattern]) => pattern.test(text))?.[1] ?? 'unknown'
    return { code, phase, message: text.length > 1200 ? text.slice(0, 1199) + '…' : text, at }
}

export function describeLaunchReason(reason: Pick<RoomLaunchReason, 'code'>): { kind: 'transient' | 'permanent' | 'owner' | 'unknown'; text: string } {
    return ROOM_LAUNCH_REASONS[reason.code]
}

const id = z.string().min(1).max(512)
/** One read-only question to the Runner: why did these starts fail, and can these saved sessions still be resumed. */
export const RoomNativeDiagnosticsRequestSchema = z.object({
    namespace: id, machineId: id,
    launches: z.array(z.object({ roomId: id, commandId: id }).strict()).max(50).default([]),
    identities: z.array(z.object({
        provider: z.enum(['codex', 'claude', 'pi', 'agy']), workspace: z.string().min(1).max(4096),
        nativeSessionId: id, providerStoreFingerprint: z.string().regex(/^[0-9a-f]{64}$/),
    }).strict()).max(100).default([]),
}).strict()
export type RoomNativeDiagnosticsRequest = z.input<typeof RoomNativeDiagnosticsRequestSchema>

export const RoomIdentityHealthSchema = z.enum(['resumable', 'lost', 'unknown'])
export type RoomIdentityHealth = z.infer<typeof RoomIdentityHealthSchema>
/** Not strict: a newer Runner may say more than this Hub reads. */
export const RoomNativeDiagnosticsResultSchema = z.object({
    launches: z.array(z.object({ roomId: id, commandId: id, reason: RoomLaunchReasonSchema.nullable() })),
    identities: z.array(z.object({ nativeSessionId: id, health: RoomIdentityHealthSchema })),
})
export type RoomNativeDiagnosticsResult = z.infer<typeof RoomNativeDiagnosticsResultSchema>
