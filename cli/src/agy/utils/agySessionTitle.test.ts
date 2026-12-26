import { describe, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { openAgySqliteDatabase } from '../roomStartup'
import { readAgyConversationTitle, writeAgyConversationTitle } from './agySessionTitle'

describe('readAgyConversationTitle', () => {
    const conversationId = '00000000-0000-4000-8000-000000000001'

    it('reads and normalizes a native title', async () => {
        const query = vi.fn(async () => '  Native AGY title  ')

        await expect(readAgyConversationTitle(conversationId, query)).resolves.toBe('Native AGY title')
        expect(query).toHaveBeenCalledWith(conversationId)
    })

    it('ignores empty and placeholder native titles', async () => {
        const query = vi.fn(async () => 'New Session')

        await expect(readAgyConversationTitle(conversationId, query)).resolves.toBeNull()
    })

    it('rejects invalid conversation IDs before querying', async () => {
        const query = vi.fn(async () => 'Should not be read')

        await expect(readAgyConversationTitle('../other.db', query)).resolves.toBeNull()
        expect(query).not.toHaveBeenCalled()
    })

    it('treats database failures as an unavailable title', async () => {
        const query = vi.fn(async () => { throw new Error('database is locked') })

        await expect(readAgyConversationTitle(conversationId, query)).resolves.toBeNull()
    })

    it('writes and reads back a conversation title in conversation_summaries.db', async () => {
        const storeDir = await mkdtemp(join(tmpdir(), 'agy-title-test-'))
        try {
            await mkdir(join(storeDir, 'conversations'), { recursive: true })
            await writeFile(join(storeDir, 'conversations', `${conversationId}.db`), 'sqlite-data')
            const dbPath = join(storeDir, 'conversation_summaries.db')
            const db = await openAgySqliteDatabase(dbPath)
            db.prepare('CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT, step_count INTEGER, last_modified_time TEXT, workspace_uris TEXT, parent_conversation_id TEXT, killed INTEGER DEFAULT 0)').run()
            db.prepare('INSERT INTO conversation_summaries (conversation_id, title) VALUES (?, ?)').run(conversationId, 'Initial Title')
            db.close()

            await writeAgyConversationTitle(conversationId, '  Updated Room Title  ', storeDir)
            const readBack = await readAgyConversationTitle(conversationId, undefined, storeDir)
            expect(readBack).toBe('Updated Room Title')
        } finally {
            await rm(storeDir, { recursive: true, force: true })
        }
    })
})
