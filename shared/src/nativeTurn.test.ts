import { describe, expect, it } from 'bun:test'
import { isObservedNativeTurnCurrent } from './nativeTurn'

describe('native turn observation fence', () => {
    const session={active:true,thinking:true,thinkingAt:20,activeTurnStartedAt:10}
    it('accepts a previously observed heartbeat in the same interval', () => {
        expect(isObservedNativeTurnCurrent(session,10)).toBe(true)
        expect(isObservedNativeTurnCurrent(session,15)).toBe(true)
        expect(isObservedNativeTurnCurrent(session,20)).toBe(true)
    })
    it('rejects a prior turn, future observation, absent boundary and finished/disconnected state', () => {
        expect(isObservedNativeTurnCurrent(session,9)).toBe(false)
        expect(isObservedNativeTurnCurrent(session,21)).toBe(false)
        expect(isObservedNativeTurnCurrent({...session,activeTurnStartedAt:null},15)).toBe(false)
        expect(isObservedNativeTurnCurrent({...session,thinking:false},15)).toBe(false)
        expect(isObservedNativeTurnCurrent({...session,active:false},15)).toBe(false)
    })
})
