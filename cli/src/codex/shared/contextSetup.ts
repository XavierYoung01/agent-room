import type { RoomCodexContextSetup } from '@hapi/protocol/roomAgentPolicy'

/** Used only by cold thread/resume, never a server/global config write.
 * Do not infer a window from a model name or reuse it after a model change. */
export function roomNativeCompactLimit(setup: RoomCodexContextSetup | null, threadId: unknown, model: unknown): number | undefined {
    if (!setup || setup.nativeSessionId !== threadId || setup.policy.mode !== 'automatic'
        || !setup.windowTokens || !setup.model || (model != null && model !== setup.model)) return undefined
    return Math.max(1, Math.floor(setup.windowTokens * setup.policy.triggerPercent / 100))
}
