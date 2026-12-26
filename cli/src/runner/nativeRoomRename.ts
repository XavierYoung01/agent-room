import { getSessionInfo, renameSession } from '@anthropic-ai/claude-agent-sdk'
import { realpath } from 'node:fs/promises'
import { RoomNativeSessionRenameRequestSchema, type RoomNativeSessionRenameRequest } from '@hapi/protocol/roomAgentPolicy'
import { readAgyConversationTitle, writeAgyConversationTitle } from '@/agy/utils/agySessionTitle'
import { CodexAppServerClient } from '@/codex/codexAppServerClient'
import { initializeSharedClient } from '@/codex/shared/launch'
import { findRuntime } from '@/codex/shared/registry'
import { nativeStoreFingerprint } from './nativeSavedSessions'
import type { RoomLaunchLedger } from './roomLaunchLedger'

/** Metadata only: no resume, turn, message, permission or replacement session. */
export async function renameNativeRoomSession(ledger: RoomLaunchLedger, raw: RoomNativeSessionRenameRequest,
    rename = renameProviderSession): Promise<{success:true;title:string}> {
    const request = RoomNativeSessionRenameRequestSchema.parse(raw)
    const record = ledger.inspect(request.launch), receipt = record?.receipt
    if (record?.state !== 'bound' || !receipt || receipt.hapiSessionId !== request.hapiSessionId ||
        receipt.nativeSessionId !== request.nativeSessionKey || receipt.providerStoreFingerprint !== request.providerStoreFingerprint)
        throw new Error('Native naming target differs from the attested launch')
    if (record.provider === 'pi') throw new Error('Use the connected Pi session to rename it')
    if (await nativeStoreFingerprint(record.provider) !== request.providerStoreFingerprint ||
        await realpath(record.workspace) !== record.workspace)
        throw new Error('Native naming provider store or workspace changed')
    await rename(request)
    return {success:true,title:request.title}
}

export async function renameProviderSession(request: RoomNativeSessionRenameRequest, runtimeResolver = findRuntime): Promise<void> {
    const workspace = request.launch.workspace, id = request.nativeSessionKey
    if (request.launch.provider === 'claude') {
        const info = await getSessionInfo(id,{dir:workspace})
        if (!info || info.sessionId !== id || !info.cwd || await realpath(info.cwd) !== workspace)
            throw new Error('Exact Claude session is unavailable in this workspace')
        await renameSession(id,request.title,{dir:workspace})
        if ((await getSessionInfo(id,{dir:workspace}))?.customTitle !== request.title)
            throw new Error('Native Claude session name was not confirmed')
        return
    }
    if (request.launch.provider === 'agy') {
        await writeAgyConversationTitle(id, request.title)
        if ((await readAgyConversationTitle(id)) !== request.title)
            throw new Error('Native Antigravity session name was not confirmed')
        return
    }
    const runtime = await runtimeResolver(request.hapiSessionId)
    if (!runtime) throw new Error('Online Codex session has no verified shared runtime; reconnect this Agent')
    if (runtime.sessions[request.hapiSessionId]?.threadId !== id ||
        runtime.sessions[request.hapiSessionId]?.namespace !== request.launch.namespace)
        throw new Error('Live Codex session binding changed')
    const client = new CodexAppServerClient({endpoint:runtime.endpoint,token:runtime.token})
    client.setServerRequestHandler(() => {})
    try {
        await initializeSharedClient(client)
        const before = await client.request<{thread:{id:string;cwd:string}}>('thread/read',{threadId:id,includeTurns:false},{timeoutMs:8000})
        if (before.thread.id !== id || await realpath(before.thread.cwd) !== workspace)
            throw new Error('Exact Codex session is unavailable in this workspace')
        await client.request('thread/name/set',{threadId:id,name:request.title},{timeoutMs:8000})
        const after = await client.request<{thread:{name?:string}}>('thread/read',{threadId:id,includeTurns:false},{timeoutMs:8000})
        if (after.thread.name !== request.title) throw new Error('Native Codex session name was not confirmed')
    } finally { await client.disconnect() }
}
