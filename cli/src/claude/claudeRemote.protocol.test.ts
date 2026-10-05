import {it,expect,vi} from 'vitest'
import {randomUUID} from 'node:crypto'
import {PushableAsyncIterable} from '@/utils/PushableAsyncIterable'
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
            expect(sdk.query.mock.calls.at(-1)![0].options.systemPrompt.append).toContain('<agent_room_protocol version="2">')
            release();await run;expect(order).toEqual(['identity','protocol','ack','input'])
        }
    } finally {release();incoming.end();delete process.env.HAPI_NATIVE_ROOM_BINDING}
})
