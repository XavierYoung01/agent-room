import { afterEach, describe, expect, it, vi } from 'vitest'
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { existsSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { Metadata } from '@/api/types'
import {
    agyConversationDbPath,
    agyStoreDirectory,
    agyStoreFingerprint,
    confirmAgyRoomStartup,
    hasAgyConversationDb,
    openAgySqliteDatabase,
} from './roomStartup'

describe('roomStartup (agy)', () => {
    let storeDir = ''

    afterEach(async () => {
        vi.unstubAllEnvs()
        if (storeDir) {
            await rm(storeDir, { recursive: true, force: true })
            storeDir = ''
        }
    })

    it('reads a closed WAL catalog without creating a missing database', async () => {
        storeDir = realpathSync(await mkdtemp(join(tmpdir(), 'agy-room-startup-')))
        const dbPath = join(storeDir, 'conversation_summaries.db')
        await expect(openAgySqliteDatabase(dbPath, { readonly: true })).rejects.toThrow()
        expect(existsSync(dbPath)).toBe(false)

        const fixturePath = join(storeDir, 'fixture.db')
        const writer = await openAgySqliteDatabase(fixturePath)
        try {
            writer.prepare('PRAGMA journal_mode = WAL').get()
            writer.exec('CREATE TABLE conversation_summaries (conversation_id TEXT)')
            writer.prepare('INSERT INTO conversation_summaries VALUES (?)').run('saved-session')
            expect(writer.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()).toMatchObject({ busy: 0 })
        } finally {
            writer.close()
        }
        await copyFile(fixturePath, dbPath)
        expect(existsSync(`${dbPath}-wal`)).toBe(false)
        expect(existsSync(`${dbPath}-shm`)).toBe(false)

        const reader = await openAgySqliteDatabase(dbPath, { readonly: true })
        try {
            expect(reader.prepare('SELECT conversation_id FROM conversation_summaries').get())
                .toEqual({ conversation_id: 'saved-session' })
            expect(() => reader.exec('DELETE FROM conversation_summaries')).toThrow()
        } finally {
            reader.close()
        }
    })

    it('resolves store directory and deterministic store fingerprint from HAPI_AGY_STORE_DIR', async () => {
        storeDir = realpathSync(await mkdtemp(join(tmpdir(), 'agy-room-startup-')))
        vi.stubEnv('HAPI_AGY_STORE_DIR', storeDir)

        expect(agyStoreDirectory()).toBe(storeDir)
        const fp = agyStoreFingerprint()
        expect(fp).toMatch(/^[0-9a-f]{64}$/)
        expect(agyStoreFingerprint(storeDir)).toBe(fp)
    })

    it('checks conversation DB existence and rejects non-UUID conversation IDs', async () => {
        storeDir = realpathSync(await mkdtemp(join(tmpdir(), 'agy-room-startup-')))
        const validId = '00000000-0000-4000-8000-000000000001'
        expect(hasAgyConversationDb(validId, storeDir)).toBe(false)
        expect(hasAgyConversationDb('../escape', storeDir)).toBe(false)

        await mkdir(join(storeDir, 'conversations'), { recursive: true })
        await writeFile(agyConversationDbPath(validId, storeDir)!, 'sqlite-data')
        expect(hasAgyConversationDb(validId, storeDir)).toBe(true)
    })

    it('confirms startup only when conversation DB exists and Hub acknowledges acp-session identity metadata', async () => {
        storeDir = realpathSync(await mkdtemp(join(tmpdir(), 'agy-room-startup-')))
        const validId = '00000000-0000-4000-8000-000000000002'
        await mkdir(join(storeDir, 'conversations'), { recursive: true })
        await writeFile(agyConversationDbPath(validId, storeDir)!, 'sqlite-placeholder')
        const fp = agyStoreFingerprint(storeDir)

        const metadata: Metadata = {
            path: '/tmp/workspace',
            host: 'localhost',
            homeDir: '/tmp',
            happyHomeDir: '/tmp/.hapi',
            happyLibDir: '/tmp/lib',
            happyToolsDir: '/tmp/tools',
            flavor: 'agy',
            agySessionId: validId,
            agyStoreFingerprint: fp,
            agyNativeIdentitySource: 'acp-session',
        }
        const client = {
            flushMetadata: vi.fn(async () => true),
            getMetadata: () => metadata,
        }

        const confirmed = await confirmAgyRoomStartup(client, validId, fp, null, storeDir)
        expect(confirmed.agySessionId).toBe(validId)
        expect(confirmed.agyStoreFingerprint).toBe(fp)
        expect(confirmed.agyNativeIdentitySource).toBe('acp-session')
        expect(client.flushMetadata).toHaveBeenCalledTimes(1)
    })

    it('fails closed when the conversation DB file does not exist', async () => {
        storeDir = realpathSync(await mkdtemp(join(tmpdir(), 'agy-room-startup-')))
        const validId = '00000000-0000-4000-8000-000000000003'
        const fp = agyStoreFingerprint(storeDir)
        const client = {
            flushMetadata: vi.fn(async () => true),
            getMetadata: () => null,
        }

        await expect(
            confirmAgyRoomStartup(client, validId, fp, null, storeDir)
        ).rejects.toThrow('does not exist in store')
        expect(client.flushMetadata).not.toHaveBeenCalled()
    })
})
