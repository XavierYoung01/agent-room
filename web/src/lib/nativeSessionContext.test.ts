import { describe, expect, it } from 'vitest'
import type { Session } from '@/types/api'
import { nativeSessionContext } from './nativeSessionContext'

describe('shared native context display', () => {
    const evidence = { nativeSessionId: 'native', usedTokens: 12345, windowTokens: 200000,
        observedAt: 100, source: 'claude-sdk', measurementId: 'turn' }
    const session = (context: unknown = evidence, claudeSessionId = 'native') =>
        ({ metadata: { claudeSessionId, nativeRoomContext: context } }) as Session
    it('shows the same explicit usage even when the conversation has no usage messages', () => {
        expect(nativeSessionContext(session())).toEqual(evidence)
    })
    it('does not reuse another session or invalid measurements', () => {
        expect(nativeSessionContext(session(evidence, 'other'))).toBeNull()
        expect(nativeSessionContext(session({ ...evidence, windowTokens: 0 }))).toBeNull()
        expect(nativeSessionContext(session({ ...evidence, usedTokens: NaN }))).toBeNull()
        expect(nativeSessionContext(session(null))).toBeNull()
    })
})
