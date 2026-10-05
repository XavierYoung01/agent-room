import { isObservedNativeTurnCurrent } from '@hapi/protocol/nativeTurn'

/** A request acknowledgement is not a stopped turn. Never resend uncertain interrupts. */
export async function stopNativeTurn(input: {
    request: () => Promise<unknown>
    inspect: () => Promise<{ id: string; active: boolean; thinking: boolean; thinkingAt: number; activeTurnStartedAt?:number|null }>
    sessionId: string
    thinkingAt: number
    timeoutMs?: number
    pollMs?: number
}): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined
    let expired = false
    const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
            expired = true
            reject(new Error('Stop is not confirmed yet. Check the conversation before trying again.'))
        }, input.timeoutMs ?? 15_000)
    })
    try {
        await Promise.race([(async () => {
            await input.request()
            while (!expired) {
                const session = await input.inspect()
                if (expired) return
                if (session.id !== input.sessionId || !session.active)
                    throw new Error('The session is unavailable; stopping this turn is not confirmed.')
                if (!session.thinking) return
                if (!isObservedNativeTurnCurrent(session, input.thinkingAt))
                    throw new Error('A different turn is now running. Check it before stopping again.')
                await new Promise(resolve => setTimeout(resolve, input.pollMs ?? 250))
            }
        })(), timeout])
    } finally {
        expired = true
        clearTimeout(timer)
    }
}
