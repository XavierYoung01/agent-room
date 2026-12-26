import {afterEach,expect,it,vi} from 'vitest'
import {mkdir,mkdtemp,rm,writeFile} from 'node:fs/promises'
import {realpathSync} from 'node:fs'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'
import {openAgySqliteDatabase} from '@/agy/roomStartup'
const mocks=vi.hoisted(()=>({request:vi.fn(),list:vi.fn(),info:vi.fn(),usage:vi.fn()}))
vi.mock('@/codex/codexAppServerClient',()=>({CodexAppServerClient:class{request=mocks.request;async disconnect(){}}}))
vi.mock('@/codex/shared/launch',()=>({initializeSharedClient:vi.fn(),resolveSharedCodex:vi.fn()}))
vi.mock('@anthropic-ai/claude-agent-sdk',()=>({listSessions:mocks.list,getSessionInfo:mocks.info}))
vi.mock('./nativeSessionUsage',()=>({inspectNativeSessionUsage:mocks.usage}))
import {listNativeSavedSessions,nativeStoreFingerprint,verifyNativeResume} from './nativeSavedSessions'
const id='00000000-0000-4000-8000-000000000001';let root:string
async function setup(){root=realpathSync(await mkdtemp('/tmp/native-saved-'));vi.stubEnv('CODEX_HOME',root);vi.stubEnv('CLAUDE_CONFIG_DIR',root);vi.stubEnv('HAPI_AGY_STORE_DIR',root);mocks.usage.mockResolvedValue(new Map([[id,'not_detected']]))}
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
it('lists and verifies Antigravity saved sessions for the matching workspace',async()=>{
 await setup()
 await mkdir(join(root,'conversations'),{recursive:true})
 await writeFile(join(root,'conversations',`${id}.db`),'sqlite-data')
 const db=await openAgySqliteDatabase(join(root,'conversation_summaries.db'))
 db.prepare('CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT, last_modified_time TEXT, workspace_uris TEXT, parent_conversation_id TEXT, killed INTEGER DEFAULT 0)').run()
 db.prepare('INSERT INTO conversation_summaries (conversation_id, title, preview, workspace_uris, last_modified_time, parent_conversation_id, killed) VALUES (?, ?, ?, ?, ?, ?, 0)').run(
  id,'Antigravity Room Chat','',JSON.stringify([pathToFileURL(root).href]),'2026-11-11 10:00:00+00:00',''
 )
 db.close()
 const listed=await listNativeSavedSessions('agy',root)
 expect(listed.sessions).toHaveLength(1)
 expect(listed.sessions[0]).toMatchObject({nativeSessionId:id,title:'Antigravity Room Chat',usage:'not_detected'})
 await expect(verifyNativeResume('agy',root,{nativeSessionId:id,providerStoreFingerprint:await nativeStoreFingerprint('agy')})).resolves.toBeUndefined()
})
it.each(['claude','codex','agy'] as const)('rechecks %s occupancy before native launch and refuses busy/unknown without any resume',async provider=>{
 await setup();const selected={nativeSessionId:id,providerStoreFingerprint:await nativeStoreFingerprint(provider)}
 for(const usage of ['in_use','unknown']){mocks.usage.mockResolvedValue(new Map([[id,usage]]));await expect(verifyNativeResume(provider,root,selected)).rejects.toThrow(usage==='in_use'?'still in use':'Could not verify')}
 expect(mocks.request).not.toHaveBeenCalled();expect(mocks.info).not.toHaveBeenCalled()
})
