import { describe, expect, it } from 'vitest'
import type { RoomCodexContextSetup } from '@hapi/protocol/roomAgentPolicy'
import { roomNativeCompactLimit } from './contextSetup'

const setup: RoomCodexContextSetup = { nativeSessionId: 'one', revision: 3,
    policy: { mode: 'automatic', triggerPercent: 80, reserveTokens: 8000 }, model: 'mock', windowTokens: 258400 }

describe('native Room compact setup', () => {
    it('converts independently per bound thread without changing another snapshot', () => {
        const other = { ...setup, nativeSessionId: 'two', policy: { ...setup.policy, mode: 'automatic' as const, triggerPercent: 60, reserveTokens: 8000 } }
        expect(roomNativeCompactLimit(setup, 'one', 'mock')).toBe(206720)
        expect(roomNativeCompactLimit(other, 'two', 'mock')).toBe(155040)
        expect(roomNativeCompactLimit(setup, 'one', 'mock')).toBe(206720)
        expect(roomNativeCompactLimit(setup, 'two', 'mock')).toBeUndefined()
    })

    it('keeps native defaults for missing windows, model changes, disabled and notify policies', () => {
        for (const snapshot of [null, { ...setup, windowTokens: null }, { ...setup, model: null },
            { ...setup, policy: { mode: 'off' as const } }, { ...setup, policy: { mode: 'notify-only' as const, triggerPercent: 80 } }]) {
            expect(roomNativeCompactLimit(snapshot, 'one', 'mock')).toBeUndefined()
        }
        expect(roomNativeCompactLimit(setup, 'one', 'changed-model')).toBeUndefined()
    })
})
