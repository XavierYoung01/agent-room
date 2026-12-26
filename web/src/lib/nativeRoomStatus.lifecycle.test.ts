import { describe, expect, it } from 'vitest'
import { isSetupDraft, lastResumeNote, sessionLost } from './nativeRoomStatus'
import type { NativeRoomMember } from '@/routes/NativeRoomAgents'

// T-208 / D-084: a resume of an existing Agent is not a setup draft; its outcome belongs to that Agent's card.
const attempt = (state: string, extra: Record<string, unknown> = {}) =>
    ({ state, memberId: 'm1', nativeSessionKey: null, hapiSessionId: null, ...extra })
const resume = { nativeSessionId: 'n', providerStoreFingerprint: 'f' }
const member = (extra: Record<string, unknown> = {}) =>
    ({ id: 'm1', state: 'offline', profile: { lifecycle: 'permanent', archivedAt: null }, ...extra }) as unknown as NativeRoomMember

describe('setup drafts', () => {
    it('lists only starts that never bound a session', () => {
        expect(isSetupDraft(attempt('unknown_attempt'))).toBe(true)
        expect(isSetupDraft(attempt('failed'))).toBe(true)
        expect(isSetupDraft(attempt('blocked'))).toBe(true)
        expect(isSetupDraft(attempt('failed', { nativeSessionKey: 'n' }))).toBe(false)
        expect(isSetupDraft(attempt('active'))).toBe(false)
    })
    it('never lists a resume, whether unknown or failed: the removed Manager card of 2026-12-24', () => {
        expect(isSetupDraft(attempt('unknown_attempt', { resume }))).toBe(false)
        expect(isSetupDraft(attempt('failed', { resume }))).toBe(false)
        expect(isSetupDraft(attempt('blocked', { resume }))).toBe(true)
    })
})

describe('the note on a stopped Agent', () => {
    it('reports the newest resume of that Agent', () => {
        expect(lastResumeNote(member(), attempt('unknown_attempt', { resume }))?.join(' ')).toContain('unconfirmed')
        expect(lastResumeNote(member(), attempt('failed', { resume }))?.join(' ')).toContain('did not start')
    })
    it('says nothing once the Agent runs, is archived, or the attempt is not its resume', () => {
        expect(lastResumeNote(member({ state: 'ready' }), attempt('failed', { resume }))).toBeNull()
        expect(lastResumeNote(member({ profile: { lifecycle: 'task', archivedAt: 5 } }), attempt('failed', { resume }))).toBeNull()
        expect(lastResumeNote(member(), attempt('failed'))).toBeNull()
        expect(lastResumeNote(member(), attempt('failed', { resume, memberId: 'other' }))).toBeNull()
        expect(lastResumeNote(member(), attempt('active', { resume }))).toBeNull()
        expect(lastResumeNote(member(), undefined)).toBeNull()
    })
})

describe('the Runner\'s explanation and a lost session (phase B)', () => {
    it('adds the reason the Runner recorded, and ignores a code this version does not know', () => {
        expect(lastResumeNote(member(), attempt('failed', { resume, failure: { code: 'session_in_use' } })))
            .toEqual(['Last resume did not start.', 'The saved session is still held by another process.'])
        expect(lastResumeNote(member(), attempt('failed', { resume, failure: { code: 'from_a_newer_runner' } })))
            .toEqual(['Last resume did not start. The Runner confirmed nothing is running.'])
        expect(lastResumeNote(member(), attempt('failed', { resume, failure: { code: 'unknown' } })))
            .toEqual(['Last resume did not start. The Runner confirmed nothing is running.'])
    })
    it('says a lost session cannot be resumed even when no resume was tried, and only while the Agent is stopped', () => {
        const lost = member({ identityHealth: 'lost' })
        expect(sessionLost(lost)).toBe(true)
        expect(lastResumeNote(lost, undefined)).toEqual(['The saved session no longer exists on this computer, so this Agent cannot be resumed.'])
        expect(sessionLost(member({ identityHealth: 'unknown' }))).toBe(false)
        expect(sessionLost(member({ identityHealth: 'lost', state: 'ready' }))).toBe(false)
        expect(lastResumeNote(member({ identityHealth: 'lost', profile: { lifecycle: 'task', archivedAt: 5 } }), undefined)).toBeNull()
    })
})
