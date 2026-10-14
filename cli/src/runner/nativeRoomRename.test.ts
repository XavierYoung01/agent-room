import { afterEach, expect, it, vi } from 'vitest'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { RoomNativeSessionRenameRequest } from '@hapi/protocol/roomAgentPolicy'
import type { RoomLaunchLedger } from './roomLaunchLedger'

const mocked=vi.hoisted(()=>({name:'Before',calls:[] as string[],runtime:null as unknown,error:false}))
vi.mock('./nativeSavedSessions',()=>({nativeStoreFingerprint:async()=> 'a'.repeat(64)}))
vi.mock('@/codex/shared/registry',()=>({findRuntime:async()=>mocked.runtime}))
vi.mock('@/codex/shared/launch',()=>({initializeSharedClient:async()=>{},resolveSharedCodex:()=>'/private/codex'}))
vi.mock('@/codex/codexAppServerClient',()=>({CodexAppServerClient:class {
    setServerRequestHandler(){}
    async request(method:string,params:{threadId:string;name?:string}) {
        mocked.calls.push(method)
        if (mocked.error) throw Error('provider refused')
        if(method==='thread/name/set'){mocked.name=params.name!;return {}}
        return {thread:{id:params.threadId,cwd:workspace,name:mocked.name}}
    }
    async disconnect(){mocked.calls.push('disconnect')}
}}))
import { renameNativeRoomSession, renameProviderSession } from './nativeRoomRename'
let workspace=''
afterEach(async()=>{if(workspace)await rm(workspace,{recursive:true,force:true});workspace='';mocked.name='Before';mocked.calls=[];mocked.runtime=null;mocked.error=false})
async function fixture() {
    workspace=await realpath(await mkdtemp(join(tmpdir(),'room-native-rename-')))
    const request:RoomNativeSessionRenameRequest={launch:{namespace:'private',roomId:crypto.randomUUID(),
        memberId:crypto.randomUUID(),commandId:crypto.randomUUID(),launchNonce:crypto.randomUUID(),provider:'codex',workspace,machineId:'machine'},
        hapiSessionId:'hapi',nativeSessionKey:'thread',providerStoreFingerprint:'a'.repeat(64),title:'Room - Alex'}
    const ledger={inspect:()=>({state:'bound',provider:'codex',workspace,receipt:{hapiSessionId:'hapi',nativeSessionId:'thread',providerStoreFingerprint:'a'.repeat(64)}})} as unknown as RoomLaunchLedger
    return {request,ledger}
}
it('renames and reads back an old online Codex root without starting a turn or resuming',async()=>{
    const f=await fixture()
    mocked.runtime={endpoint:'private',sessions:{hapi:{threadId:'thread',namespace:'private'}}}
    expect(await renameNativeRoomSession(f.ledger,f.request)).toEqual({success:true,title:'Room - Alex'})
    expect(mocked.calls).toEqual(['thread/read','thread/name/set','thread/read','disconnect'])
})
it('rejects wrong attested ID/store before any provider write',async()=>{
    const f=await fixture()
    for(const change of [{hapiSessionId:'neighbor'},{nativeSessionKey:'other'},{providerStoreFingerprint:'b'.repeat(64)},{title:'bad\ntext'}])
        await expect(renameNativeRoomSession(f.ledger,{...f.request,...change})).rejects.toThrow()
    expect(mocked.calls).toEqual([])
})
it('rejects a changed live runtime namespace and surfaces provider failure without success',async()=>{
    const f=await fixture()
    mocked.runtime={sessions:{hapi:{threadId:'thread',namespace:'neighbor'}}}
    await expect(renameProviderSession(f.request)).rejects.toThrow('binding changed')
    expect(mocked.calls).toEqual([])
    mocked.runtime={endpoint:'private',sessions:{hapi:{threadId:'thread',namespace:'private'}}};mocked.error=true
    await expect(renameNativeRoomSession(f.ledger,f.request)).rejects.toThrow('provider refused')
    expect(mocked.name).toBe('Before')
    expect(mocked.calls).toEqual(['thread/read','disconnect'])
})
