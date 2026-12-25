import { describe, expect, it, vi } from 'vitest'
import { PushableAsyncIterable } from '@/utils/PushableAsyncIterable'
import { AbortError, type SDKMessage } from './types'

const control = vi.hoisted(() => ({ query: vi.fn() }))
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query: control.query }))
import { NATIVE_ROOM_PROTOCOL_VERSION } from '@/rooms/nativeInstructions'
import { nativeRoomQuery } from './nativeRoomQuery'

describe('native Claude context control', () => {
    it.each([true, false])('maps official SDK cancellation only when the owner signal was aborted (%s)', async ownerAborted => {
        const incoming = new PushableAsyncIterable<SDKMessage>()
        control.query.mockReturnValue(Object.assign(incoming, { getContextUsage: vi.fn().mockRejectedValue(Error('unsupported')), close: () => incoming.end() }))
        const controller = new AbortController()
        const stream = nativeRoomQuery({ prompt: new PushableAsyncIterable<SDKMessage>(), options: { cwd: '/tmp', abort: controller.signal } }, 'native', Promise.resolve('native'))
        expect((await stream.next()).value).toMatchObject({ subtype: 'room_session_ready' })
        if (ownerAborted) controller.abort()
        const sdkError = Object.assign(new Error('official SDK interrupted'), { name: 'AbortError' })
        incoming.setError(sdkError)
        if (ownerAborted) await expect(stream.next()).rejects.toBeInstanceOf(AbortError)
        else await expect(stream.next()).rejects.toBe(sdkError)
    })
    it('publishes metadata while the consumer is still waiting for its first prompt', async () => {
        const incoming = new PushableAsyncIterable<SDKMessage>()
        const getContextUsage = vi.fn().mockResolvedValue({totalTokens:1200,rawMaxTokens:200000})
        control.query.mockReturnValue(Object.assign(incoming, {getContextUsage,close:()=>incoming.end()}))
        const input = new PushableAsyncIterable<SDKMessage>(), onContext = vi.fn()
        const stream = nativeRoomQuery({prompt:input,options:{cwd:'/tmp'}},'native',Promise.resolve('native'),onContext)
        try {
            // Deliberately do not consume output/room_session_ready or push a prompt.
            await vi.waitFor(()=>expect(onContext).toHaveBeenCalledOnce())
            expect(getContextUsage).toHaveBeenCalledWith({detail:'summary'})
            expect(onContext.mock.calls[0][0]).toMatchObject({type:'system',subtype:'room_context_usage',session_id:'native',context_usage:{totalTokens:1200,rawMaxTokens:200000}})
        } finally { input.end(); await stream.return?.() }
    })
    it('leaves context unknown when the provider rejects summary, without blocking identity', async () => {
        const incoming = new PushableAsyncIterable<SDKMessage>()
        const getContextUsage = vi.fn().mockRejectedValue(new Error('unsupported control'))
        control.query.mockReturnValue(Object.assign(incoming, {getContextUsage,close:()=>incoming.end()}))
        const input = new PushableAsyncIterable<SDKMessage>(), onContext = vi.fn()
        const stream = nativeRoomQuery({prompt:input,options:{cwd:'/tmp'}},'native',Promise.resolve('native'),onContext)
        try {
            expect((await stream.next()).value).toMatchObject({subtype:'room_session_ready',session_id:'native'})
            await vi.waitFor(()=>expect(getContextUsage).toHaveBeenCalledOnce())
            await Promise.resolve()
            expect(onContext).not.toHaveBeenCalled()
        } finally { input.end(); await stream.return?.() }
    })
})

it.each([undefined,'same-native-session'])('injects Room rules in the system instruction slot on create/resume (%s)',async resume=>{
    const incoming=new PushableAsyncIterable<SDKMessage>()
    control.query.mockReturnValue(Object.assign(incoming,{getContextUsage:vi.fn().mockRejectedValue(Error('unsupported')),close:()=>incoming.end()}))
    const stream=nativeRoomQuery({prompt:new PushableAsyncIterable<SDKMessage>(),options:{cwd:'/tmp',resume,appendSystemPrompt:'User instruction'}},'same-native-session',Promise.resolve('same-native-session'))
    try{await stream.next();const options=control.query.mock.calls.at(-1)![0].options;expect(options.systemPrompt.append).toContain('User instruction');expect(options.systemPrompt.append).toContain(`<agent_room_protocol version="${NATIVE_ROOM_PROTOCOL_VERSION}">`);expect(options.systemPrompt.snapshot).toBe(false);expect(options.resume).toBe(resume)}finally{await stream.return?.()}
})

it.each(['default','auto','bypassPermissions'] as const)('enables SDK Bypass capability without replacing selected mode (%s)',async permissionMode=>{
    const incoming=new PushableAsyncIterable<SDKMessage>()
    control.query.mockReturnValue(Object.assign(incoming,{getContextUsage:vi.fn().mockRejectedValue(Error('unsupported')),close:()=>incoming.end()}))
    const canCallTool=vi.fn()
    const stream=nativeRoomQuery({prompt:new PushableAsyncIterable<SDKMessage>(),options:{cwd:'/tmp',permissionMode,canCallTool}},'native',Promise.resolve('native'))
    try {
        await stream.next()
        expect(control.query.mock.calls.at(-1)![0].options).toMatchObject({permissionMode,allowDangerouslySkipPermissions:true,canUseTool:canCallTool})
    } finally {await stream.return?.()}
})

it('uses a bound synchronous PostToolUse context hook, rejecting foreign session and cancellation',async()=>{
    const incoming=new PushableAsyncIterable<SDKMessage>();
    control.query.mockReturnValue(Object.assign(incoming,{getContextUsage:vi.fn().mockRejectedValue(Error('unsupported')),close:()=>incoming.end()}));
    const context=vi.fn(async()=> 'Room notice');
    const stream=nativeRoomQuery({prompt:new PushableAsyncIterable<SDKMessage>(),options:{cwd:'/tmp',roomNoticeContext:context}},'native',Promise.resolve('native'));
    try {
        await stream.next();const hook=control.query.mock.calls.at(-1)![0].options.hooks.PostToolUse[0].hooks[0];
        const controller=new AbortController();
        expect(await hook({hook_event_name:'PostToolUse',session_id:'foreign'},undefined,{signal:controller.signal})).toEqual({});
        expect(await hook({hook_event_name:'PostToolUse',session_id:'native',agent_id:'child'},undefined,{signal:controller.signal})).toEqual({});
        expect(context).not.toHaveBeenCalled();
        expect(await hook({hook_event_name:'PostToolUse',session_id:'native'},undefined,{signal:controller.signal})).toEqual({hookSpecificOutput:{hookEventName:'PostToolUse',additionalContext:'Room notice'}});
        controller.abort();expect(await hook({hook_event_name:'PostToolUse',session_id:'native'},undefined,{signal:controller.signal})).toEqual({});
        expect(context).toHaveBeenCalledOnce();
    }finally{await stream.return?.()}
});

it('expires a hung context request and prevents its late completion from clearing a newer request',async()=>{
    vi.useFakeTimers()
    const incoming=new PushableAsyncIterable<SDKMessage>()
    let finishOld!:(value:unknown)=>void,finishNew!:(value:unknown)=>void
    const old=new Promise(resolve=>{finishOld=resolve}),fresh=new Promise(resolve=>{finishNew=resolve})
    const getContextUsage=vi.fn().mockReturnValueOnce(old).mockReturnValueOnce(fresh).mockResolvedValue({totalTokens:30000,rawMaxTokens:1000000})
    control.query.mockReturnValue(Object.assign(incoming,{getContextUsage,close:()=>incoming.end()}))
    const onContext=vi.fn(),stream=nativeRoomQuery({prompt:new PushableAsyncIterable<SDKMessage>(),options:{cwd:'/tmp'}},'native',Promise.resolve('native'),onContext)
    try {
        await stream.next()
        await vi.waitFor(()=>expect(getContextUsage).toHaveBeenCalledTimes(1))
        await vi.advanceTimersByTimeAsync(4001)
        incoming.push({type:'result',subtype:'success',session_id:'native'} as SDKMessage)
        await vi.waitFor(()=>expect(getContextUsage).toHaveBeenCalledTimes(2))
        finishOld({totalTokens:0,rawMaxTokens:1000000})
        for(let i=0;i<8;i++)await Promise.resolve()
        expect(onContext).not.toHaveBeenCalled()
        incoming.push({type:'result',subtype:'success',session_id:'native'} as SDKMessage)
        for(let i=0;i<8;i++)await Promise.resolve()
        expect(getContextUsage).toHaveBeenCalledTimes(2)
        finishNew({totalTokens:21307,rawMaxTokens:1000000})
        await vi.waitFor(()=>expect(onContext).toHaveBeenCalledTimes(1))
        expect(onContext.mock.calls[0][0].context_usage.totalTokens).toBe(21307)
        incoming.push({type:'result',subtype:'success',session_id:'native'} as SDKMessage)
        await vi.waitFor(()=>expect(getContextUsage).toHaveBeenCalledTimes(3))
    } finally {await stream.return?.();vi.useRealTimers()}
})

it('rejects pre-compact context responses after the native boundary advances',async()=>{
    const incoming=new PushableAsyncIterable<SDKMessage>()
    let resolveSummary!:(value:unknown)=>void
    const getContextUsage=vi.fn(()=>new Promise(resolve=>{resolveSummary=resolve}))
    control.query.mockReturnValue(Object.assign(incoming,{getContextUsage,close:()=>incoming.end()}))
    const onContext=vi.fn(),stream=nativeRoomQuery({prompt:new PushableAsyncIterable<SDKMessage>(),options:{cwd:'/tmp'}},'native',Promise.resolve('native'),onContext)
    try {
        await stream.next();await vi.waitFor(()=>expect(getContextUsage).toHaveBeenCalled())
        incoming.push({type:'system',subtype:'compact_boundary',session_id:'native',uuid:'boundary'} as SDKMessage)
        await stream.next()
        resolveSummary({totalTokens:850231,rawMaxTokens:1000000})
        for(let i=0;i<8;i++)await Promise.resolve()
        expect(onContext).not.toHaveBeenCalled()
    } finally {await stream.return?.()}
})
