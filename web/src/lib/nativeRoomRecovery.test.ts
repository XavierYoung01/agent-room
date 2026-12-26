import { describe, expect, it, vi } from 'vitest'
import { canBulkResumeRoomMember, canResumeRoomMember, restartRoomMember, resumeRoomMember, resumeRoomMembers } from './nativeRoomRecovery'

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

    it('automatically checks the original dispatched Stop until its exact exit is verified', async () => {
        vi.useFakeTimers()
        try {
            const request = vi.fn(async (_path: string, _body: Record<string, unknown>) => ({}))
                .mockResolvedValueOnce({ state: 'unknown', operationId: 'original-stop', action: 'stop' })
                .mockResolvedValueOnce({ state: 'unknown', operationId: 'original-stop' })
                .mockResolvedValueOnce({ state: 'stopped', operationId: 'original-stop' })
            const readState = vi.fn(async () => ({ members: [{ ...member, state: 'offline', controlEpoch: 5 }] }))
            const run = resumeRoomMember(member, request, readState, () => 'new-command')
            await vi.advanceTimersByTimeAsync(1_000)
            expect(request.mock.calls).toEqual([
                ['agents/alex/stop', { commandId: 'new-command', expectedControlEpoch: 4, action: 'stop' }],
                ['agents/alex/stop/inspect', { commandId: 'original-stop', expectedControlEpoch: 4 }],
            ])
            expect(readState).not.toHaveBeenCalled()
            await vi.runAllTimersAsync()
            await expect(run).resolves.toEqual({ state: 'resumed' })
            expect(request.mock.calls.slice(2)).toEqual([
                ['agents/alex/stop/inspect', { commandId: 'original-stop', expectedControlEpoch: 4 }],
                ['agents/alex/resume', { commandId: 'new-command', expectedControlEpoch: 5 }],
            ])
        } finally { vi.useRealTimers() }
    })

    it('reopens recovery on a held member and stops checking without proof', async () => {
        vi.useFakeTimers()
        try {
            const held = { ...member, state: 'held' }
            const operation = { commandId: 'stop', controlEpoch: 4, action: 'stop' as const, state: 'unknown' }
            expect(canResumeRoomMember(held, operation)).toBe(true)
            expect(canResumeRoomMember(held, { ...operation, action: 'archive' })).toBe(false)
            expect(canResumeRoomMember(held, { ...operation, controlEpoch: 3 })).toBe(false)
            const request = vi.fn(async (_path: string, _body: Record<string, unknown>) => ({ state: 'unknown' }))
            const readState = vi.fn(async () => ({ members: [] }))
            const run = resumeRoomMember(held, request, readState, () => 'resume', operation)
            await vi.runAllTimersAsync()
            await expect(run).resolves.toMatchObject({ state: 'pending' })
            expect(request.mock.calls.length).toBeGreaterThan(1)
            expect(request.mock.calls.every(([path, body]) => path === 'agents/alex/stop/inspect' && body.commandId === 'stop')).toBe(true)
            expect(readState).not.toHaveBeenCalled()
        } finally { vi.useRealTimers() }
    })

    it('continues a waiting command by ID and inspects it once dispatch is uncertain', async () => {
        vi.useFakeTimers()
        try {
            const request = vi.fn(async (_path: string, _body: Record<string, unknown>) => ({}))
                .mockResolvedValueOnce({ state: 'unknown', operationId: 'waiting-stop', action: 'stop' })
                .mockResolvedValueOnce({ state: 'stopped', operationId: 'waiting-stop' })
            const readState = async () => ({ members: [{ ...member, state: 'offline', controlEpoch: 5 }] })
            const run = resumeRoomMember({ ...member, state: 'held' }, request, readState, () => 'resume',
                { action: 'stop', commandId: 'waiting-stop', controlEpoch: 4, state: 'waiting' })
            await vi.runAllTimersAsync()
            await expect(run).resolves.toEqual({ state: 'resumed' })
            expect(request.mock.calls).toEqual([
                ['agents/alex/stop', { action: 'stop', commandId: 'waiting-stop', expectedControlEpoch: 4 }],
                ['agents/alex/stop/inspect', { commandId: 'waiting-stop', expectedControlEpoch: 4 }],
                ['agents/alex/resume', { commandId: 'resume', expectedControlEpoch: 5 }],
            ])
        } finally { vi.useRealTimers() }
    })

    it('restores an archived stopped member before resuming', async () => {
        const request = vi.fn(async (_path: string, _body: Record<string, unknown>) => ({}))
        await resumeRoomMember({ ...member, state: 'offline', profile: { archivedAt: 12 } }, request,
            async () => { throw new Error('No state read needed') }, () => 'command')
        expect(request.mock.calls.map(call => call[0])).toEqual(['agents/alex/restore', 'agents/alex/resume'])
    })
})

const bound = {...member, executionBackend:'native-hapi', sessionId:'same-session'}

it('restarts the same identity only after confirming the old process stopped', async () => {
    const online = {...bound, session:{active:true}}
    const stopped = {...bound, state:'offline', controlEpoch:5}
    const read = vi.fn().mockResolvedValueOnce({members:[online]}).mockResolvedValueOnce({members:[stopped]})
    const request=vi.fn().mockResolvedValueOnce({state:'stopped', action:'stop'}).mockResolvedValueOnce({})
    await expect(restartRoomMember(online,request,read,()=> 'command')).resolves.toEqual({state:'resumed'})
    expect(request.mock.calls).toEqual([
        ['agents/alex/stop',{commandId:'command',expectedControlEpoch:4,action:'stop'}],
        ['agents/alex/resume',{commandId:'command',expectedControlEpoch:5}]
    ])
    request.mockClear()
    await expect(restartRoomMember(online,request,async()=>({members:[{...online,sessionId:'different'}]}),()=> 'command'))
        .rejects.toThrow('changed before restart')
    expect(request).not.toHaveBeenCalled()
})

it('continues batch recovery after one failure and skips agents that reconnect or are archived', async () => {
    const first={...bound,id:'first',state:'offline'}
    const reconnected={...bound,id:'reconnected'}
    const archived={...bound,id:'archived'}
    const remaining={...bound,id:'remaining',state:'held'}
    const state={members:[first,{...reconnected,session:{active:true}},{...archived,profile:{archivedAt:10}},remaining]}
    const read=vi.fn(async()=>state)
    const request=vi.fn(async (path:string)=>{
        if(path==='agents/first/resume')throw new Error('Runner proof unavailable')
        if(path==='agents/remaining/stop'){
            state.members[3]={...remaining,state:'offline',controlEpoch:5}
            return {state:'stopped'}
        }
        return {}
    })
    const progress=vi.fn()
    expect(canBulkResumeRoomMember(state.members[1]!)).toBe(false)
    expect(canBulkResumeRoomMember(state.members[2]!)).toBe(false)
    const result=await resumeRoomMembers([first,reconnected,archived,remaining],request,read,()=> 'command',progress)
    expect(result).toEqual({resumed:1,skipped:2,issues:[{member:first,reason:'Runner proof unavailable'}]})
    expect(request.mock.calls.map(call=>call[0])).toEqual(['agents/first/resume','agents/remaining/stop','agents/remaining/resume'])
    expect(request).toHaveBeenCalledWith('agents/remaining/stop',expect.objectContaining({requireDisconnected:true}))
    expect(progress.mock.calls.flat()).toEqual([1,2,3,4])
})
