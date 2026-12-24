import { CodexAppServerClient } from '@/codex/codexAppServerClient'
import { resolveSharedCodex, initializeSharedClient } from '@/codex/shared/launch'
import { constants } from 'node:fs'
import { createHash } from 'node:crypto'
import { open, readdir, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { getSessionInfo, listSessions } from '@anthropic-ai/claude-agent-sdk'
import { codexHome, runtimeAuthHash } from '@/codex/shared/registry'
import { configuration } from '@/configuration'
import { inspectNativeSessionUsage, type NativeSessionUsage } from './nativeSessionUsage'

export type NativeSavedSession = { nativeSessionId: string; providerStoreFingerprint: string;
    provider: 'claude' | 'codex'; workspace: string; title: string; modifiedAt: number; usage?:NativeSessionUsage }
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
export async function nativeStoreFingerprint(provider: 'claude' | 'codex'): Promise<string> {
    const home = await realpath(provider === 'claude' ? process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude') : codexHome())
    const hash = createHash('sha256').update(home)
    if (provider === 'codex') hash.update('\0').update(configuration.apiUrl).update('\0').update(runtimeAuthHash())
    return hash.digest('hex')
}

/** Use the native metadata API: newer Codex stores history in SQLite, not rollout files. */
async function codexSaved(workspace:string,exactId?:string,limit=51):Promise<NativeSavedSession[]> {
    const client=new CodexAppServerClient({cwd:workspace,command:resolveSharedCodex()})
    const fingerprint=await nativeStoreFingerprint('codex'),found:NativeSavedSession[]=[]
    const add=async(value:unknown)=> {
        const t=value as {id?:string;cwd?:string;name?:string;preview?:string;updatedAt?:number;parentThreadId?:string}
        if(!t.id||!uuid.test(t.id)||!t.cwd||t.parentThreadId||await realpath(t.cwd).catch(()=>null)!==workspace)return
        if(found.some(s=>s.nativeSessionId===t.id))return
        found.push({provider:'codex',nativeSessionId:t.id,providerStoreFingerprint:fingerprint,workspace,title:t.name?.trim()||t.preview?.slice(0,200)||t.id,modifiedAt:(t.updatedAt??0)*1000})
    }
    try {
        await initializeSharedClient(client)
        if(exactId) {
            const response=await client.request<{thread:unknown}>('thread/read',{threadId:exactId,includeTurns:false})
            await add(response.thread)
        } else for(const archived of [false,true]) {
            let cursor:string|undefined
            for(let page=0;page<102&&found.length<limit;page++) {
                const response=await client.request<{data:unknown[];nextCursor?:string}>('thread/list',{limit:Math.min(100,limit-found.length),cwd:workspace,archived,sortKey:'updated_at',sortDirection:'desc',...(cursor?{cursor}:{})})
                for(const thread of response.data??[])await add(thread)
                if(!response.nextCursor)break
                cursor=response.nextCursor
            }
        }
        return found
    } finally {await client.disconnect()}
}

export async function listNativeSavedSessions(provider: 'claude' | 'codex', directory: string,
    offset = 0, nativeSessionId?:string): Promise<{ sessions: NativeSavedSession[]; nextOffset: number | null }> {
    const workspace = await realpath(directory)
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > 10_000) throw new Error('Invalid session page')
    const fingerprint = await nativeStoreFingerprint(provider)
    const results: NativeSavedSession[] = nativeSessionId ? provider==='codex' ? await codexSaved(workspace,nativeSessionId)
        : await getSessionInfo(nativeSessionId,{dir:workspace}).then(s=>s&&s.cwd===workspace?[{nativeSessionId:s.sessionId,providerStoreFingerprint:fingerprint,provider,workspace,title:s.customTitle||s.summary||s.sessionId,modifiedAt:s.lastModified}]:[])
        : provider === 'codex' ? (await codexSaved(workspace,undefined,offset+51)).slice(offset,offset+51)
        : (await listSessions({ dir: workspace, limit: 51, offset })).filter(s => uuid.test(s.sessionId) && s.cwd === workspace)
            .map(s => ({ nativeSessionId: s.sessionId, providerStoreFingerprint: fingerprint, provider,
                workspace, title: s.customTitle || s.summary || s.sessionId, modifiedAt: s.lastModified }))
    const sessions=results.slice(0,50),usage=await inspectNativeSessionUsage(provider,sessions.map(s=>s.nativeSessionId))
    return { sessions: sessions.map(session=>({...session,usage:usage.get(session.nativeSessionId)??'unknown'})), nextOffset: !nativeSessionId&&results.length > 50 ? offset+50 : null }
}

export async function verifyNativeResume(provider: 'claude' | 'codex', directory: string,
    selected: { nativeSessionId: string; providerStoreFingerprint: string }): Promise<void> {
    if (!uuid.test(selected.nativeSessionId) || await nativeStoreFingerprint(provider) !== selected.providerStoreFingerprint)
        throw new Error('Selected native session store identity changed')
    const workspace = await realpath(directory)
    const usage=(await inspectNativeSessionUsage(provider,[selected.nativeSessionId])).get(selected.nativeSessionId)
    if(usage!=='not_detected')throw new Error(usage==='in_use'?'This conversation is still in use; close its original client first':'Could not verify whether this conversation is in use; retry the process check')
    if (provider === 'codex') {
        if (!(await codexSaved(workspace, selected.nativeSessionId)).some(s => s.nativeSessionId === selected.nativeSessionId))
            throw new Error('Exact saved Codex session is unavailable in this workspace')
    } else {
        const info = await getSessionInfo(selected.nativeSessionId, { dir: workspace })
        if (!info || info.sessionId !== selected.nativeSessionId || !info.cwd || await realpath(info.cwd) !== workspace)
            throw new Error('Exact saved Claude session is unavailable in this workspace')
    }
}
