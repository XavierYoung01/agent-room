/** thinkingAt is a heartbeat watermark, not a turn ID. Fence a user's
 * observation within the current continuous working interval instead. */
export function isObservedNativeTurnCurrent(session: {
    active: boolean
    thinking: boolean
    thinkingAt: number
    activeTurnStartedAt?: number | null
}, observedAt: number): boolean {
    return session.active && session.thinking
        && typeof session.activeTurnStartedAt === 'number'
        && session.activeTurnStartedAt <= observedAt
        && observedAt <= session.thinkingAt
}
