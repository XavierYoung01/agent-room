import { afterEach, describe, expect, it, vi } from 'vitest'
import { stopNativeTurn } from './nativeTurnStop'

afterEach(() => vi.useRealTimers())
describe('native turn stop confirmation', () => {
    const current = { id: 'bound', active: true, thinking: true, thinkingAt: 7, activeTurnStartedAt: 5 }
    it('waits past request acceptance for the native turn to finish', async () => {
        const request = vi.fn(async () => ({ state: 'requested' }))
        const inspect = vi.fn().mockResolvedValueOnce(current).mockResolvedValue({ ...current, thinking: false })
        await stopNativeTurn({ request, inspect, sessionId: 'bound', thinkingAt: 7, pollMs: 1 })
        expect(request).toHaveBeenCalledTimes(1)
        expect(inspect).toHaveBeenCalledTimes(2)
    })
    it.each([{ ...current, id: 'different' }, { ...current, active: false }, { ...current, thinkingAt: 9, activeTurnStartedAt: 8 }, { ...current, activeTurnStartedAt: null }])('rejects changed identity/turn or an offline session', async session => {
        await expect(stopNativeTurn({ request: async () => {}, inspect: async () => session, sessionId: 'bound', thinkingAt: 7 })).rejects.toThrow()
    })
    it('does not confuse heartbeat updates with a new turn while confirming stop', async () => {
        const request = vi.fn(async () => ({ state: 'requested' }))
        const inspect = vi.fn().mockResolvedValueOnce({ ...current, thinkingAt: 8 })
            .mockResolvedValueOnce({ ...current, thinkingAt: 9 })
            .mockResolvedValue({ ...current, thinking: false, thinkingAt: 10, activeTurnStartedAt: null })
        await stopNativeTurn({ request, inspect, sessionId: 'bound', thinkingAt: 7, pollMs: 1 })
        expect(request).toHaveBeenCalledTimes(1)
        expect(inspect).toHaveBeenCalledTimes(3)
    })
    it('reports a rejected interrupt rather than keeping the request pending', async () => {
        const inspect = vi.fn()
        await expect(stopNativeTurn({ request: async () => { throw Error('Take control') }, inspect, sessionId: 'bound', thinkingAt: 7 })).rejects.toThrow('Take control')
        expect(inspect).not.toHaveBeenCalled()
    })
    it('bounds a lost response, never retries and stops inspecting after timeout', async () => {
        vi.useFakeTimers()
        const request = vi.fn(() => new Promise(resolve => setTimeout(resolve, 200)))
        const inspect = vi.fn(async () => current)
        const result = stopNativeTurn({ request, inspect, sessionId: 'bound', thinkingAt: 7, timeoutMs: 100 })
        const rejection = expect(result).rejects.toThrow('not confirmed')
        await vi.advanceTimersByTimeAsync(100)
        await rejection
        await vi.advanceTimersByTimeAsync(300)
        expect(request).toHaveBeenCalledTimes(1)
        expect(inspect).not.toHaveBeenCalled()
    })
})
