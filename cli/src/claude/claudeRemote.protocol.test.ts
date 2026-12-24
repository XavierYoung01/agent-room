import {it,expect,vi} from 'vitest'
import {randomUUID} from 'node:crypto'
import {PushableAsyncIterable} from '@/utils/PushableAsyncIterable'
import {NATIVE_ROOM_PROTOCOL_VERSION} from '@/rooms/nativeInstructions'
import type {SDKMessage} from './sdk/types'
const sdk=vi.hoisted(()=>({query:vi.fn()}))
vi.mock('@anthropic-ai/claude-agent-sdk',()=>sdk)
vi.mock('./utils/claudeCheckSession',()=>({claudeCheckSession:()=>true}))
vi.mock('./sdk/utils',()=>({getDefaultClaudeCodePath:()=>'/private/claude'}))
import {claudeRemote} from './claudeRemote'

it.each([false,true])('waits for acknowledged protocol before requesting first input; rejects different native identity (%s)',async wrongIdentity=>{
    const id=randomUUID(),incoming=new PushableAsyncIterable<SDKMessage>(),order:string[]=[]
    sdk.query.mockReturnValue(Object.assign(incoming,{getContextUsage:vi.fn().mockRejectedValue(Error('unsupported')),close:()=>incoming.end()}))
    process.env.HAPI_NATIVE_ROOM_BINDING=JSON.stringify({namespace:'test',roomId:randomUUID(),commandId:randomUUID(),memberId:randomUUID(),launchNonce:id,provider:'claude',workspace:'/tmp',machineId:'private',runnerGeneration:'test'})
    let release!:()=>void
    const ack=new Promise<void>(resolve=>{release=resolve})
    const run=claudeRemote({sessionId:null,nativeIdentity:Promise.resolve(wrongIdentity?randomUUID():id),path:'/tmp',mcpServers:{},allowedTools:[],hookSettingsPath:'/private/hooks',canCallTool:async()=>({behavior:'allow',updatedInput:{}}),nextMessage:async()=>{order.push('input');return null},onReady:()=>{},isAborted:()=>false,onSessionFound:async()=>{order.push('identity');order.push('protocol');await ack;order.push('ack')},onMessage:()=>{}})
    try {
        if(wrongIdentity){await expect(run).rejects.toThrow('different native session');expect(order).toEqual([])}
        else {
            await vi.waitFor(()=>expect(order).toEqual(['identity','protocol']))
            expect(sdk.query.mock.calls.at(-1)![0].options.systemPrompt.append).toContain(`<agent_room_protocol version="${NATIVE_ROOM_PROTOCOL_VERSION}">`)
            release();await run;expect(order).toEqual(['identity','protocol','ack','input'])
        }
    } finally {release();incoming.end();delete process.env.HAPI_NATIVE_ROOM_BINDING}
})
it('streams follow-up input through the official native adapter before result, after identity/protocol acknowledgement',async()=>{
 const id=randomUUID(),incoming=new PushableAsyncIterable<SDKMessage>(),input=new PushableAsyncIterable<{message:string;mode:{permissionMode:'bypassPermissions'};uuid:string}>(),seen:string[]=[]
 sdk.query.mockReturnValue(Object.assign(incoming,{getContextUsage:vi.fn().mockRejectedValue(Error('unsupported')),close:()=>incoming.end()}))
 process.env.HAPI_NATIVE_ROOM_BINDING=JSON.stringify({namespace:'test',roomId:randomUUID(),commandId:randomUUID(),memberId:randomUUID(),launchNonce:id,provider:'claude',workspace:'/tmp',machineId:'private',runnerGeneration:'test'})
 let ack!:()=>void;const ready=new Promise<void>(resolve=>{ack=resolve})
 const inputReader=input[Symbol.asyncIterator](),beforeCalls=sdk.query.mock.calls.length
 const run=claudeRemote({sessionId:null,nativeIdentity:Promise.resolve(id),continuousInput:true,path:'/tmp',mcpServers:{},allowedTools:[],hookSettingsPath:'/private/hooks',canCallTool:async()=>({behavior:'allow',updatedInput:{}}),nextMessage:async request=>{
  const stop=()=>input.end();request?.signal.addEventListener('abort',stop,{once:true})
  try {const next=await inputReader.next();return next.done?null:next.value}finally{request?.signal.removeEventListener('abort',stop)}
 },onReady:()=>{},isAborted:()=>false,onSessionFound:()=>ready,onMessage:()=>{}})
 try {
  await vi.waitFor(()=>expect(sdk.query.mock.calls.length).toBeGreaterThan(beforeCalls))
  const prompt=sdk.query.mock.calls.at(-1)![0].prompt as AsyncIterable<{uuid?:string}>
  const reader=prompt[Symbol.asyncIterator]();const first=reader.next().then(next=>{seen.push(next.value.uuid!);return next})
  input.push({message:'first',mode:{permissionMode:'bypassPermissions'},uuid:'first'})
  await new Promise(resolve=>setTimeout(resolve,10));expect(seen).toEqual([])
  ack();await first
  incoming.push({type:'assistant',message:{role:'assistant',content:[{type:'text',text:'working'}]}} as SDKMessage)
  input.push({message:'follow-up',mode:{permissionMode:'bypassPermissions'},uuid:'follow-up'})
  const next=await reader.next();expect(next.value.uuid).toBe('follow-up')
  expect(seen).toEqual(['first']) // No result event was needed to admit follow-up.
  incoming.end();await run
 }finally{ack();input.end();incoming.end();delete process.env.HAPI_NATIVE_ROOM_BINDING}
})
