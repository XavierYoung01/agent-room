import { CodexAppServerClient } from '@/codex/codexAppServerClient'
import { resolveSharedCodex, initializeSharedClient } from '@/codex/shared/launch'
import { lstatSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { getSessionInfo, listSessions } from '@anthropic-ai/claude-agent-sdk'
import {
    agyConversationDbPath,
    agyConversationSummariesDbPath,
    agyStoreFingerprint,
    hasAgyConversationDb,
    openAgySqliteDatabase,
} from '@/agy/roomStartup'
import { codexHome, runtimeAuthHash } from '@/codex/shared/registry'
import { configuration } from '@/configuration'
import { inspectNativeSessionUsage, type NativeSessionUsage } from './nativeSessionUsage'

export type NativeSavedSession = {
    nativeSessionId: string
    providerStoreFingerprint: string
    provider: 'claude' | 'codex' | 'agy'
    workspace: string
    title: string
    modifiedAt: number
    usage?: NativeSessionUsage
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

export async function nativeStoreFingerprint(provider: 'claude' | 'codex' | 'agy'): Promise<string> {
    if (provider === 'agy') {
        return agyStoreFingerprint()
    }
    const home = await realpath(provider === 'claude' ? process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude') : codexHome())
    const hash = createHash('sha256').update(home)
    if (provider === 'codex') hash.update('\0').update(configuration.apiUrl).update('\0').update(runtimeAuthHash())
    return hash.digest('hex')
}

async function agyWorkspaceMatches(workspaceUrisRaw: unknown, canonicalWorkspace: string): Promise<boolean> {
    if (typeof workspaceUrisRaw !== 'string' || !workspaceUrisRaw.trim()) return false
    let parsed: unknown
    try {
        parsed = JSON.parse(workspaceUrisRaw)
    } catch {
        return false
    }
    if (!Array.isArray(parsed)) return false
    for (const entry of parsed) {
        if (typeof entry !== 'string' || !entry.trim()) continue
        let candidatePath = entry.trim()
        if (candidatePath.startsWith('file://')) {
            try {
                candidatePath = fileURLToPath(candidatePath)
            } catch {
                continue
            }
        }
        const resolved = await realpath(candidatePath).catch(() => null)
        if (resolved === canonicalWorkspace) {
            return true
        }
    }
    return false
}

function parseAgyModifiedAt(lastModifiedRaw: unknown, sessionId: string): number {
    if (typeof lastModifiedRaw === 'string' && lastModifiedRaw.trim() && !lastModifiedRaw.trim().startsWith('0001-')) {
        const isoCandidate = lastModifiedRaw.includes('T')
            ? lastModifiedRaw
            : lastModifiedRaw.replace(' ', 'T')
        const parsed = Date.parse(isoCandidate)
        if (Number.isFinite(parsed) && parsed > 0) {
            return parsed
        }
    }
    const dbPath = agyConversationDbPath(sessionId)
    if (dbPath) {
        try {
            return Math.floor(lstatSync(dbPath).mtimeMs)
        } catch {
            // fall through
        }
    }
    return 0
}

async function agySaved(
    workspace: string,
    fingerprint: string,
    exactId?: string,
    limit = 51,
): Promise<NativeSavedSession[]> {
    let db
    try {
        db = await openAgySqliteDatabase(agyConversationSummariesDbPath(), { readonly: true })
    } catch {
        return []
    }
    try {
        type Row = {
            conversation_id?: string
            title?: string | null
            preview?: string | null
            last_modified_time?: string | null
            workspace_uris?: string | null
            parent_conversation_id?: string | null
            killed?: number | null
        }
        const rows = (exactId
            ? [db.prepare(
                'SELECT conversation_id, title, preview, last_modified_time, workspace_uris, parent_conversation_id, killed FROM conversation_summaries WHERE conversation_id = ? LIMIT 1',
            ).get(exactId) as Row | undefined].filter(Boolean)
            : db.prepare(
                'SELECT conversation_id, title, preview, last_modified_time, workspace_uris, parent_conversation_id, killed FROM conversation_summaries WHERE COALESCE(killed, 0) = 0 ORDER BY last_modified_time DESC',
            ).all() as Row[]) as Row[]

        const found: NativeSavedSession[] = []
        for (const row of rows) {
            const id = row?.conversation_id
            if (!id || !uuid.test(id)) continue
            if (row.killed) continue
            if (row.parent_conversation_id && row.parent_conversation_id.trim()) continue
            if (!hasAgyConversationDb(id)) continue
            if (!await agyWorkspaceMatches(row.workspace_uris, workspace)) continue
            if (found.some((s) => s.nativeSessionId === id)) continue
            found.push({
                provider: 'agy',
                nativeSessionId: id,
                providerStoreFingerprint: fingerprint,
                workspace,
                title: row.title?.trim() || row.preview?.trim()?.slice(0, 200) || id,
                modifiedAt: parseAgyModifiedAt(row.last_modified_time, id),
            })
        }
        found.sort((a, b) => b.modifiedAt - a.modifiedAt)
        return found.slice(0, limit)
    } catch {
        return []
    } finally {
        db.close()
    }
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

export async function listNativeSavedSessions(provider: 'claude' | 'codex' | 'agy', directory: string,
    offset = 0, nativeSessionId?:string): Promise<{ sessions: NativeSavedSession[]; nextOffset: number | null }> {
    const workspace = await realpath(directory)
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > 10_000) throw new Error('Invalid session page')
    const fingerprint = await nativeStoreFingerprint(provider)
    const results: NativeSavedSession[] = nativeSessionId
        ? provider === 'codex'
            ? await codexSaved(workspace, nativeSessionId)
            : provider === 'agy'
                ? await agySaved(workspace, fingerprint, nativeSessionId)
                : await getSessionInfo(nativeSessionId, { dir: workspace }).then(s =>
                    s && s.cwd === workspace
                        ? [{
                            nativeSessionId: s.sessionId,
                            providerStoreFingerprint: fingerprint,
                            provider,
                            workspace,
                            title: s.customTitle || s.summary || s.sessionId,
                            modifiedAt: s.lastModified,
                        }]
                        : [],
                )
        : provider === 'codex'
            ? (await codexSaved(workspace, undefined, offset + 51)).slice(offset, offset + 51)
            : provider === 'agy'
                ? (await agySaved(workspace, fingerprint, undefined, offset + 51)).slice(offset, offset + 51)
                : (await listSessions({ dir: workspace, limit: 51, offset }))
                    .filter(s => uuid.test(s.sessionId) && s.cwd === workspace)
                    .map(s => ({
                        nativeSessionId: s.sessionId,
                        providerStoreFingerprint: fingerprint,
                        provider,
                        workspace,
                        title: s.customTitle || s.summary || s.sessionId,
                        modifiedAt: s.lastModified,
                    }))
    const sessions=results.slice(0,50),usage=await inspectNativeSessionUsage(provider,sessions.map(s=>s.nativeSessionId))
    return { sessions: sessions.map(session=>({...session,usage:usage.get(session.nativeSessionId)??'unknown'})), nextOffset: !nativeSessionId&&results.length > 50 ? offset+50 : null }
}

export async function verifyNativeResume(provider: 'claude' | 'codex' | 'agy', directory: string,
    selected: { nativeSessionId: string; providerStoreFingerprint: string }): Promise<void> {
    if (!uuid.test(selected.nativeSessionId) || await nativeStoreFingerprint(provider) !== selected.providerStoreFingerprint)
        throw new Error('Selected native session store identity changed')
    const workspace = await realpath(directory)
    const usage=(await inspectNativeSessionUsage(provider,[selected.nativeSessionId])).get(selected.nativeSessionId)
    if(usage!=='not_detected')throw new Error(usage==='in_use'?'This conversation is still in use; close its original client first':'Could not verify whether this conversation is in use; retry the process check')
    if (provider === 'codex') {
        if (!(await codexSaved(workspace, selected.nativeSessionId)).some(s => s.nativeSessionId === selected.nativeSessionId))
            throw new Error('Exact saved Codex session is unavailable in this workspace')
    } else if (provider === 'agy') {
        if (!(await agySaved(workspace, selected.providerStoreFingerprint, selected.nativeSessionId)).some(s => s.nativeSessionId === selected.nativeSessionId))
            throw new Error('Exact saved Antigravity session is unavailable in this workspace')
    } else {
        const info = await getSessionInfo(selected.nativeSessionId, { dir: workspace })
        if (!info || info.sessionId !== selected.nativeSessionId || !info.cwd || await realpath(info.cwd) !== workspace)
            throw new Error('Exact saved Claude session is unavailable in this workspace')
    }
}
