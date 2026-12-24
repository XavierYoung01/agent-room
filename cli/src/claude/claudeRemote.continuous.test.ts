import {afterEach,expect,it,vi} from 'vitest'
import {PushableAsyncIterable} from '@/utils/PushableAsyncIterable'
import type {SDKMessage,SDKUserMessage} from './sdk/types'
const query=vi.hoisted(()=>vi.fn())
vi.mock('./sdk',async original=>({...await original<typeof import('./sdk')>(),query}))
vi.mock('./utils/claudeCheckSession',()=>({claudeCheckSession:()=>true}))
vi.mock('@/modules/watcher/awaitFileExist',()=>({awaitFileExist:async()=>{}}))
vi.mock('./sdk/utils',async original=>({...await original<typeof import('./sdk/utils')>(),getDefaultClaudeCodePath:()=>'/private/claude'}))
import {claudeRemote} from './claudeRemote'
afterEach(()=>query.mockReset())
const mode={permissionMode:'bypassPermissions' as const}
const base={sessionId:'same',path:'/tmp',mcpServers:{},allowedTools:[],hookSettingsPath:'/private/hooks',canCallTool:async()=>({behavior:'allow' as const,updatedInput:{}}),onReady:()=>{},isAborted:()=>false,onSessionFound:()=>{},continuousInput:true}
function pending<T>(){let resolve!:(x:T)=>void;const promise=new Promise<T>(r=>resolve=r);return {promise,resolve}}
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
