import {afterEach,expect,it,vi} from 'vitest'
import {randomUUID} from 'node:crypto'
import {PushableAsyncIterable} from '@/utils/PushableAsyncIterable'
import type {SDKMessage,SDKUserMessage} from './sdk/types'
const query=vi.hoisted(()=>vi.fn())
const nativeQuery=vi.hoisted(()=>vi.fn())
vi.mock('./sdk',async original=>({...await original<typeof import('./sdk')>(),query}))
vi.mock('@anthropic-ai/claude-agent-sdk',async original=>({...await original<typeof import('@anthropic-ai/claude-agent-sdk')>(),query:nativeQuery}))
vi.mock('./utils/claudeCheckSession',()=>({claudeCheckSession:()=>true}))
vi.mock('@/modules/watcher/awaitFileExist',()=>({awaitFileExist:async()=>{}}))
vi.mock('./sdk/utils',async original=>({...await original<typeof import('./sdk/utils')>(),getDefaultClaudeCodePath:()=>'/private/claude'}))
import {claudeRemote} from './claudeRemote'
afterEach(()=>{
    query.mockReset()
    nativeQuery.mockReset()
    vi.unstubAllEnvs()
})
const mode={permissionMode:'bypassPermissions' as const}
const base={sessionId:'same',path:'/tmp',mcpServers:{},allowedTools:[],hookSettingsPath:'/private/hooks',canCallTool:async()=>({behavior:'allow' as const,updatedInput:{}}),onReady:()=>{},isAborted:()=>false,onSessionFound:()=>{},continuousInput:true}
function pending<T>(){let resolve!:(x:T)=>void;const promise=new Promise<T>(r=>resolve=r);return {promise,resolve}}

it('waits for Claude to apply explicit model settings before streaming the next Room input', async () => {
    const sessionId = randomUUID()
    vi.stubEnv('HAPI_NATIVE_ROOM_BINDING', JSON.stringify({
        namespace: 'test', roomId: randomUUID(), commandId: randomUUID(), memberId: randomUUID(),
        launchNonce: sessionId, provider: 'claude', workspace: '/tmp', machineId: 'test', runnerGeneration: 'test',
    }))
    const output = new PushableAsyncIterable<SDKMessage>()
    const acknowledgement = pending<void>()
    const applyFlagSettings = vi.fn(() => acknowledgement.promise)
    let reader!: AsyncIterator<SDKUserMessage>
    nativeQuery.mockImplementation(({ prompt }: { prompt: AsyncIterable<SDKUserMessage> }) => {
        reader = prompt[Symbol.asyncIterator]()
        return Object.assign(output, { applyFlagSettings, getContextUsage: vi.fn().mockRejectedValue(Error('unsupported')) })
    })
    const selected = { ...mode, model: 'opus', effort: 'high' }
    let calls = 0
    const run = claudeRemote({
        ...base, sessionId, nativeIdentity: Promise.resolve(sessionId), onMessage: () => {},
        nextMessage: async request => {
            if (++calls === 1) return { message: 'first', mode, uuid: 'first' }
            if (calls === 2) {
                expect(await request!.applyModelSettings!(selected)).toBe(true)
                return { message: 'pending', mode: selected, uuid: 'pending' }
            }
            return new Promise<null>(resolve => request!.signal.addEventListener('abort', () => resolve(null), { once: true }))
        },
    })
    try {
        await vi.waitFor(() => expect(calls).toBe(2))
        expect((await reader.next()).value?.uuid).toBe('first')
        expect(applyFlagSettings).not.toHaveBeenCalled()
        const next = vi.fn()
        const received = reader.next().then(next)
        output.push({ type: 'result', subtype: 'success', session_id: sessionId, user_message_uuid: 'first' })
        await vi.waitFor(() => expect(applyFlagSettings).toHaveBeenCalledExactlyOnceWith({ model: 'opus', effortLevel: 'high' }))
        expect(next).not.toHaveBeenCalled()
        acknowledgement.resolve()
        await received
        expect(next).toHaveBeenCalledWith(expect.objectContaining({ value: expect.objectContaining({ uuid: 'pending' }) }))
        expect(nativeQuery).toHaveBeenCalledOnce()
    } finally {
        acknowledgement.resolve()
        output.end()
        await run
    }
})

it.each(['ack', 'reject'] as const)('handles a live Room model switch after all older prompts start (%s)', async outcome => {
    const sessionId = randomUUID()
    vi.stubEnv('HAPI_NATIVE_ROOM_BINDING', JSON.stringify({
        namespace: 'test', roomId: randomUUID(), commandId: randomUUID(), memberId: randomUUID(),
        launchNonce: sessionId, provider: 'claude', workspace: '/tmp', machineId: 'test', runnerGeneration: 'test',
    }))
    const output = new PushableAsyncIterable<SDKMessage>()
    const ack = pending<void>()
    const applyFlagSettings = vi.fn(async () => {
        await ack.promise
        if (outcome === 'reject') throw new Error('unsupported')
    })
    const close = vi.fn(() => output.end())
    let reader!: AsyncIterator<SDKUserMessage>
    nativeQuery.mockImplementation(({ prompt }: { prompt: AsyncIterable<SDKUserMessage> }) => {
        reader = prompt[Symbol.asyncIterator]()
        return Object.assign(output, { close, applyFlagSettings, getContextUsage: vi.fn().mockRejectedValue(Error('unsupported')) })
    })
    const initial = { ...mode, model: 'opus', effort: 'max' }
    const selected = { ...initial, model: 'fable' }
    const ready = vi.fn()
    let calls = 0
    const run = claudeRemote({
        ...base, sessionId, bootstrapMode: initial, nativeIdentity: Promise.resolve(sessionId), onMessage: () => {}, onReady: ready,
        nextMessage: async request => {
            if (++calls <= 2) return { message: 'earlier', mode: initial, uuid: 'old-' + calls }
            if (calls === 3) {
                if (!await request!.applyModelSettings!(selected)) {
                    await request!.waitForIdle!()
                    return null
                }
                return { message: 'new guidance', mode: selected, uuid: 'switched' }
            }
            if (calls === 4) return { message: 'follows', mode: selected, uuid: 'later' }
            return new Promise<null>(resolve => request!.signal.addEventListener('abort', () => resolve(null), { once: true }))
        },
    })
    const lifecycle = (command_uuid: string, state: string, session_id = sessionId) =>
        output.push({ type: 'command_lifecycle', command_uuid, state, session_id })
    try {
        await vi.waitFor(() => expect(calls).toBe(3))
        expect((await reader.next()).value?.uuid).toBe('old-1')
        expect((await reader.next()).value?.uuid).toBe('old-2')
        lifecycle('old-1', 'started')
        lifecycle('old-2', 'queued')
        lifecycle('old-2', 'started', randomUUID())
        output.push({ type: 'system', subtype: 'compact_boundary', session_id: sessionId })
        await new Promise(resolve => setImmediate(resolve))
        expect(applyFlagSettings).not.toHaveBeenCalled()
        lifecycle('old-2', 'started')
        await vi.waitFor(() => expect(applyFlagSettings).toHaveBeenCalledExactlyOnceWith({ model: 'fable' }))
        expect(calls).toBe(3)
        expect(ready).not.toHaveBeenCalled()
        if (outcome === 'ack') {
            ack.resolve()
            await vi.waitFor(() => expect(calls).toBe(5))
            expect((await reader.next()).value?.uuid).toBe('switched')
            expect((await reader.next()).value?.uuid).toBe('later')
            expect(ready).not.toHaveBeenCalled()
        } else {
            ack.resolve()
            output.push({ type: 'result', session_id: sessionId, user_message_uuid: 'old-1' })
            await vi.waitFor(() => expect(ready).toHaveBeenCalledOnce())
            expect(close).not.toHaveBeenCalled()
            lifecycle('old-2', 'completed')
            await vi.waitFor(() => expect(close).toHaveBeenCalledOnce())
            expect(calls).toBe(3)
        }
        expect(nativeQuery).toHaveBeenCalledOnce()
    } finally {
        ack.resolve()
        output.end()
        await run
    }
})

it.each(['rejected', 'timeout', 'default'] as const)('closes an idle native query for a settings change that %s', async outcome => {
    vi.useFakeTimers()
    const sessionId = randomUUID()
    vi.stubEnv('HAPI_NATIVE_ROOM_BINDING', JSON.stringify({
        namespace: 'test', roomId: randomUUID(), commandId: randomUUID(), memberId: randomUUID(),
        launchNonce: sessionId, provider: 'claude', workspace: '/tmp', machineId: 'test', runnerGeneration: 'test',
    }))
    const output = new PushableAsyncIterable<SDKMessage>()
    const close = vi.fn(() => output.end())
    const applyFlagSettings = outcome === 'timeout'
        ? vi.fn(() => new Promise<void>(() => {}))
        : vi.fn().mockRejectedValue(new Error('settings unsupported'))
    nativeQuery.mockReturnValue(Object.assign(output, {
        close, applyFlagSettings, getContextUsage: vi.fn().mockRejectedValue(new Error('unsupported')),
    }))
    let calls = 0
    const initial = { ...mode, model: 'opus', effort: 'high' }
    const selected = outcome === 'default' ? mode : { ...initial, effort: 'medium' }
    const run = claudeRemote({
        ...base, sessionId, nativeIdentity: Promise.resolve(sessionId), onMessage: () => {},
        nextMessage: async request => {
            if (++calls === 1) return { message: 'first', mode: initial, uuid: 'first' }
            if (calls === 2) return { message: 'also queued in Claude', mode: initial, uuid: 'second' }
            expect(await request!.applyModelSettings!(selected)).toBe(false)
            await request!.waitForIdle!()
            return null
        },
    })
    try {
        await vi.waitFor(() => expect(calls).toBe(3))
        const tasks = (ids: string[]): SDKMessage => ({
            type: 'system', subtype: 'background_tasks_changed', session_id: sessionId,
            tasks: ids.map(task_id => ({ task_id })),
        })
        output.push(tasks(['build']))
        await vi.advanceTimersByTimeAsync(10)
        expect(close).not.toHaveBeenCalled()
        expect(applyFlagSettings).not.toHaveBeenCalled()
        output.push({ type: 'result', subtype: 'success', session_id: sessionId, user_message_uuid: 'first' })
        await vi.advanceTimersByTimeAsync(10)
        expect(close).not.toHaveBeenCalled()
        expect(applyFlagSettings).not.toHaveBeenCalled()
        output.push({ type: 'result', subtype: 'success', session_id: sessionId, user_message_uuids: ['second'] })
        await vi.advanceTimersByTimeAsync(10_001)
        expect(close).not.toHaveBeenCalled()
        expect(applyFlagSettings).toHaveBeenCalledTimes(outcome === 'default' ? 0 : 1)
        output.push(tasks([]))
        await vi.waitFor(() => expect(close).toHaveBeenCalledOnce())
        await expect(run).resolves.toBeUndefined()
    } finally {
        output.end()
        await run
        vi.useRealTimers()
    }
})

it('streams a second input before any result without stopping provider output, then aborts the pending read',async()=>{
 const follow=pending<{message:string;mode:typeof mode;uuid:string}>(),finish=pending<void>(),seen:SDKUserMessage[]=[],events:SDKMessage[]=[]
 query.mockImplementation(({prompt}:{prompt:AsyncIterable<SDKUserMessage>})=>({async *[Symbol.asyncIterator](){
  const input=prompt[Symbol.asyncIterator]();seen.push((await input.next()).value)
  yield {type:'assistant',message:{role:'assistant',content:[{type:'text',text:'working'}]}}
  seen.push((await input.next()).value)
  yield {type:'user',uuid:seen[1].uuid,message:{role:'user',content:'new guidance'}}
  await finish.promise;yield {type:'result',subtype:'success'}
 }}))
 let calls=0,readAborted=false
 const run=claudeRemote({...base,nextMessage:async request=>{
  calls++;if(calls===1)return {message:'initial',mode,uuid:'a'}
  if(calls===2)return follow.promise
  return new Promise<null>(resolve=>{request!.signal.addEventListener('abort',()=>{readAborted=true;resolve(null)},{once:true})})
 },onMessage:message=>events.push(message)})
 await vi.waitFor(()=>expect(events).toHaveLength(1));follow.resolve({message:'new guidance',mode,uuid:'b'})
 await vi.waitFor(()=>expect(seen.map(x=>x.uuid)).toEqual(['a','b']));expect(events.some(x=>x.type==='result')).toBe(false)
 finish.resolve();await run;expect(readAborted).toBe(true);expect(events.map(x=>x.type)).toEqual(['assistant','user','result'])
})
it('lets mode changes wait for a result boundary while the response stream keeps running',async()=>{
 const output=new PushableAsyncIterable<SDKMessage>();query.mockReturnValue(output)
 let calls=0,waiting=false,allowed=false
 const run=claudeRemote({...base,nextMessage:async request=>{
  if(++calls===1)return {message:'initial',mode}
  waiting=true;await request!.waitForIdle!();allowed=true;return null
 },onMessage:()=>{}})
 await vi.waitFor(()=>expect(waiting).toBe(true));expect(allowed).toBe(false)
 output.push({type:'assistant',message:{role:'assistant',content:[{type:'text',text:'still working'}]}} as SDKMessage);expect(allowed).toBe(false)
 output.push({type:'result',subtype:'success'} as SDKMessage)
 await vi.waitFor(()=>expect(allowed).toBe(true));output.end();await run
})

it.each(['/compact','isolated operation'])('keeps initial isolated input alone until its result: %s',async message=>{
 const output=new PushableAsyncIterable<SDKMessage>();query.mockReturnValue(output)
 let calls=0
 const run=claudeRemote({...base,nextMessage:async()=>++calls===1?{message,mode,isolate:true}:null,onMessage:()=>{}})
 await vi.waitFor(()=>expect(query).toHaveBeenCalled());await new Promise(resolve=>setTimeout(resolve,10))
 expect(calls).toBe(1)
 output.push({type:'result',subtype:'success'} as SDKMessage)
 await vi.waitFor(()=>expect(calls).toBe(2));output.end();await run
})
it('ends a failed follow-up input stream gracefully while existing provider output continues',async()=>{
 query.mockImplementation(({prompt}:{prompt:AsyncIterable<SDKUserMessage>})=>({async *[Symbol.asyncIterator](){
  const reader=prompt[Symbol.asyncIterator]();await reader.next()
  yield {type:'assistant',message:{role:'assistant',content:[{type:'text',text:'before'}]}}
  expect((await reader.next()).done).toBe(true)
  yield {type:'assistant',message:{role:'assistant',content:[{type:'text',text:'after input failure'}]}}
  yield {type:'result',subtype:'success'}
 }}))
 let calls=0;const events:SDKMessage[]=[],warning=vi.fn()
 const run=claudeRemote({...base,nextMessage:async()=>{if(++calls===1)return {message:'initial',mode};throw Error('input receipt unavailable')},onMessage:m=>events.push(m),onCompletionEvent:warning})
 await expect(run).resolves.toBeUndefined()
 expect(events.map(m=>m.type)).toEqual(['assistant','assistant','result'])
 expect(warning).toHaveBeenCalledOnce()
})

it('compacts a follow-up on the open stream and holds the next input until the compact result', async () => {
    const output = new PushableAsyncIterable<SDKMessage>()
    let reader!: AsyncIterator<SDKUserMessage>
    query.mockImplementation(({ prompt }: { prompt: AsyncIterable<SDKUserMessage> }) => {
        reader = prompt[Symbol.asyncIterator]()
        return output
    })
    const complete = vi.fn(), ready = vi.fn(), session = 'same'
    let calls = 0
    const run = claudeRemote({ ...base, onReady: ready, onCompletionEvent: complete, onMessage: () => {},
        nextMessage: async request => {
            switch (++calls) {
                case 1: return { message: 'initial', mode, uuid: 'first' }
                case 2:
                    await request!.waitForIdle!()
                    return { message: '/compact keep decisions', mode, uuid: 'compact', isolate: true }
                case 3: return { message: 'next', mode, uuid: 'next' }
                default: return null
            }
        } })
    await vi.waitFor(() => expect(calls).toBe(2))
    expect((await reader.next()).value?.uuid).toBe('first')
    output.push({ type: 'result', subtype: 'success', session_id: session } as SDKMessage)
    expect((await reader.next()).value?.uuid).toBe('compact')
    await Promise.resolve()
    expect(calls).toBe(2)
    expect(complete).toHaveBeenCalledExactlyOnceWith('Compaction started')
    output.push({ type: 'system', subtype: 'compact_boundary', session_id: session, uuid: 'boundary' } as SDKMessage)
    output.push({ type: 'result', subtype: 'success', session_id: session } as SDKMessage)
    expect((await reader.next()).value?.uuid).toBe('next')
    output.end()
    await run
    expect(query).toHaveBeenCalledOnce()
    expect(ready).toHaveBeenLastCalledWith('Compaction completed')
})
