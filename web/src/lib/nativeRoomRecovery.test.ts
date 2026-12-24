import { describe, expect, it, vi } from 'vitest'
import { canResumeRoomMember, resumeRoomMember } from './nativeRoomRecovery'

const member = {
    id: 'alex', state: 'ready', controlEpoch: 4, session: { active: false },
    profile: { archivedAt: null },
}

describe('disconnected Room Agent recovery', () => {
    it('offers recovery only for disconnected or precisely stopped members', () => {
        expect(canResumeRoomMember(member)).toBe(true)
        expect(canResumeRoomMember({ ...member, session: { active: true } })).toBe(false)
        expect(canResumeRoomMember({ ...member, state: 'offline' })).toBe(true)
        expect(canResumeRoomMember({ ...member, profile: { archivedAt: 1 } })).toBe(false)
    })

    it('requires the exact stopped receipt and updated epoch before resuming', async () => {
        const request = vi.fn(async (path: string, _body: Record<string, unknown>) => path.endsWith('/stop') ? { state: 'stopped', action: 'stop' } : {})
        const readState = vi.fn(async () => ({ members: [{ ...member, state: 'offline', controlEpoch: 5 }] }))
        await expect(resumeRoomMember(member, request, readState, () => 'command')).resolves.toEqual({ state: 'resumed' })
        expect(request.mock.calls.map(call => call[0])).toEqual(['agents/alex/stop', 'agents/alex/resume'])
        expect(request.mock.calls[1][1]).toMatchObject({ expectedControlEpoch: 5 })
    })

    it('never resumes when stop is uncertain or the member epoch changed', async () => {
        const pending = vi.fn(async () => ({ state: 'unknown', reason: 'Check stop' }))
        const readState = vi.fn(async () => ({ members: [] }))
        await expect(resumeRoomMember(member, pending, readState, () => 'command')).resolves.toEqual({ state: 'pending', reason: 'Check stop' })
        expect(pending).toHaveBeenCalledTimes(1)
        expect(readState).not.toHaveBeenCalled()

        const stopped = vi.fn(async () => ({ state: 'stopped', action: 'stop' }))
        await expect(resumeRoomMember(member, stopped, readState, () => 'command')).rejects.toThrow('changed during recovery')
        expect(stopped).toHaveBeenCalledTimes(1)
    })

    it('restores an archived stopped member before resuming', async () => {
        const request = vi.fn(async (_path: string, _body: Record<string, unknown>) => ({}))
        await resumeRoomMember({ ...member, state: 'offline', profile: { archivedAt: 12 } }, request,
            async () => { throw new Error('No state read needed') }, () => 'command')
        expect(request.mock.calls.map(call => call[0])).toEqual(['agents/alex/restore', 'agents/alex/resume'])
    })
})
