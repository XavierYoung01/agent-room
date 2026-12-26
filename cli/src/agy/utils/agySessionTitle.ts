import { normalizeNativeSessionTitle } from '@/agent/nativeSessionTitle'
import {
    CANONICAL_AGY_UUID_RE,
    agyConversationSummariesDbPath,
    hasAgyConversationDb,
    openAgySqliteDatabase,
} from '@/agy/roomStartup'
import { logger } from '@/ui/logger'

type AgyConversationSummaryRow = {
    title?: unknown
}

export type ReadAgyConversationTitle = (conversationId: string) => Promise<string | null>

type QueryAgyConversationTitle = (conversationId: string) => Promise<unknown>

/** Reads a native Anti-Gravity title and applies HAPI's placeholder filtering. */
export async function readAgyConversationTitle(
    conversationId: string,
    query?: QueryAgyConversationTitle,
    storeDir?: string,
): Promise<string | null> {
    if (!CANONICAL_AGY_UUID_RE.test(conversationId)) {
        return null
    }

    try {
        const effectiveQuery = query ?? ((id: string) => queryAgyConversationTitle(id, storeDir))
        return normalizeNativeSessionTitle(await effectiveQuery(conversationId))
    } catch (error) {
        logger.debug('[agy-title] native title lookup unavailable', error)
        return null
    }
}

async function queryAgyConversationTitle(conversationId: string, storeDir?: string): Promise<unknown> {
    const db = await openAgySqliteDatabase(agyConversationSummariesDbPath(storeDir), { readonly: true })
    try {
        const row = db.prepare(
            'SELECT title FROM conversation_summaries WHERE conversation_id = ? LIMIT 1',
        ).get(conversationId) as AgyConversationSummaryRow | null
        return row?.title ?? null
    } finally {
        db.close()
    }
}

/** Updates a native Antigravity conversation title in conversation_summaries.db. */
export async function writeAgyConversationTitle(
    conversationId: string,
    title: string,
    storeDir?: string,
): Promise<void> {
    if (!CANONICAL_AGY_UUID_RE.test(conversationId)) {
        throw new Error('Invalid Antigravity conversation ID')
    }
    const normalized = title.trim()
    if (!normalized || /[\r\n\x00-\x1f]/.test(normalized)) {
        throw new Error('Invalid Antigravity conversation title')
    }
    if (!hasAgyConversationDb(conversationId, storeDir)) {
        throw new Error(`Antigravity conversation ${conversationId} does not exist in store`)
    }

    const db = await openAgySqliteDatabase(agyConversationSummariesDbPath(storeDir))
    try {
        db.exec(`
            CREATE TABLE IF NOT EXISTS conversation_summaries (
                conversation_id TEXT PRIMARY KEY,
                title TEXT,
                preview TEXT,
                step_count INTEGER,
                last_modified_time TEXT,
                workspace_uris TEXT,
                parent_conversation_id TEXT,
                killed INTEGER DEFAULT 0
            )
        `)
        db.prepare(`
            INSERT INTO conversation_summaries (
                conversation_id, title, preview, step_count, last_modified_time, workspace_uris, parent_conversation_id, killed
            ) VALUES (?, ?, '', 0, ?, '[]', '', 0)
            ON CONFLICT(conversation_id) DO UPDATE SET title = excluded.title
        `).run(conversationId, normalized, new Date().toISOString())
    } finally {
        db.close()
    }
}
