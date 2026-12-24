import {afterEach,expect,it,vi} from 'vitest'
import {mkdtemp,rm} from 'node:fs/promises'
import {realpathSync} from 'node:fs'
const mocks=vi.hoisted(()=>({request:vi.fn(),list:vi.fn(),info:vi.fn(),usage:vi.fn()}))
vi.mock('@/codex/codexAppServerClient',()=>({CodexAppServerClient:class{request=mocks.request;async disconnect(){}}}))
vi.mock('@/codex/shared/launch',()=>({initializeSharedClient:vi.fn(),resolveSharedCodex:vi.fn()}))
vi.mock('@anthropic-ai/claude-agent-sdk',()=>({listSessions:mocks.list,getSessionInfo:mocks.info}))
vi.mock('./nativeSessionUsage',()=>({inspectNativeSessionUsage:mocks.usage}))
import {listNativeSavedSessions,nativeStoreFingerprint,verifyNativeResume} from './nativeSavedSessions'
const id='00000000-0000-4000-8000-000000000001';let root:string
async function setup(){root=realpathSync(await mkdtemp('/tmp/native-saved-'));vi.stubEnv('CODEX_HOME',root);vi.stubEnv('CLAUDE_CONFIG_DIR',root);mocks.usage.mockResolvedValue(new Map([[id,'not_detected']]))}
afterEach(async()=>{vi.unstubAllEnvs();vi.clearAllMocks();if(root)await rm(root,{recursive:true,force:true})})
it('prefers the real Codex name over the first-message preview on list and exact lookup',async()=>{
 await setup();mocks.request.mockImplementation(async(method:string)=>method==='thread/list'?{data:[{id,cwd:root,name:'My named session',preview:'First user text',updatedAt:1}]}:{thread:{id,cwd:root,name:'My named session',preview:'First user text'}})
 expect((await listNativeSavedSessions('codex',root)).sessions[0]).toMatchObject({title:'My named session',usage:'not_detected'})
 expect((await listNativeSavedSessions('codex',root,0,id)).sessions[0].title).toBe('My named session')
})
it('uses preview only for unnamed Codex sessions and preserves Claude custom titles',async()=>{
 await setup();mocks.request.mockResolvedValue({data:[{id,cwd:root,name:' ',preview:'Unnamed preview'}]});expect((await listNativeSavedSessions('codex',root)).sessions[0].title).toBe('Unnamed preview')
 mocks.list.mockResolvedValue([{sessionId:id,cwd:root,customTitle:'Claude name',summary:'First prompt',lastModified:1}]);expect((await listNativeSavedSessions('claude',root)).sessions[0].title).toBe('Claude name')
})
it.each(['claude','codex'] as const)('rechecks %s occupancy before native launch and refuses busy/unknown without any resume',async provider=>{
 await setup();const selected={nativeSessionId:id,providerStoreFingerprint:await nativeStoreFingerprint(provider)}
 for(const usage of ['in_use','unknown']){mocks.usage.mockResolvedValue(new Map([[id,usage]]));await expect(verifyNativeResume(provider,root,selected)).rejects.toThrow(usage==='in_use'?'still in use':'Could not verify')}
 expect(mocks.request).not.toHaveBeenCalled();expect(mocks.info).not.toHaveBeenCalled()
})
