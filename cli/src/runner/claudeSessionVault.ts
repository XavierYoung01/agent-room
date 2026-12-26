import { link, lstat, mkdir, readdir, readFile, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { configuration } from '@/configuration'
import { logger } from '@/ui/logger'

/**
 * A second hard link to the transcript of every Claude session bound to a Room member (D-084, T-208).
 * Claude Code removes transcripts older than its retention period; the link keeps the same file alive,
 * and a resume whose transcript is gone gets it linked back at the path Claude expects.
 * A hard link is the same file, not a copy: appends stay visible, and no content is duplicated.
 */
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

export type ClaudeVaultPaths = { claudeHome: string; vault: string }
export const defaultVaultPaths = (): ClaudeVaultPaths => ({
    claudeHome: process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'),
    vault: join(configuration.happyHomeDir, 'claude-session-vault'),
})

const stat = (path: string) => lstat(path).then(s => s.isFile() ? s : null, () => null)

async function findTranscript(claudeHome: string, id: string): Promise<{ project: string; path: string } | null> {
    const root = join(claudeHome, 'projects')
    for (const project of await readdir(root).catch(() => [] as string[])) {
        const path = join(root, project, `${id}.jsonl`)
        if (await stat(path)) return { project, path }
    }
    return null
}

/** Links the transcript into the vault, or refreshes the link if Claude replaced the file. */
export async function preserveClaudeSession(id: string, paths = defaultVaultPaths()): Promise<'linked' | 'current' | 'absent' | 'failed'> {
    if (!uuid.test(id)) return 'failed'
    try {
        const found = await findTranscript(paths.claudeHome, id)
        if (!found) return 'absent'
        const source = (await stat(found.path))!, kept = join(paths.vault, `${id}.jsonl`), existing = await stat(kept)
        if (existing && existing.ino === source.ino && existing.dev === source.dev) return 'current'
        await mkdir(paths.vault, { recursive: true, mode: 0o700 })
        if (existing) await unlink(kept)
        await link(found.path, kept)
        await writeFile(join(paths.vault, `${id}.json`), JSON.stringify({ project: found.project }), { mode: 0o600 })
        return 'linked'
    } catch (error) {
        logger.debug('[RUNNER CLAUDE VAULT] Could not keep a link', { id, message: error instanceof Error ? error.message : String(error) })
        return 'failed'
    }
}

export async function hasPreservedClaudeSession(id: string, paths = defaultVaultPaths()): Promise<boolean> {
    return uuid.test(id) && !!await stat(join(paths.vault, `${id}.jsonl`)) && !!await stat(join(paths.vault, `${id}.json`))
}

/** Puts a removed transcript back. Does nothing while the original exists. */
export async function restoreClaudeSession(id: string, paths = defaultVaultPaths()): Promise<boolean> {
    if (!uuid.test(id)) return false
    try {
        if (await findTranscript(paths.claudeHome, id) || !await hasPreservedClaudeSession(id, paths)) return false
        const meta = JSON.parse(await readFile(join(paths.vault, `${id}.json`), 'utf8')) as { project?: unknown }
        if (typeof meta.project !== 'string' || !meta.project || meta.project.includes('/') || meta.project.startsWith('.')) return false
        const target = join(paths.claudeHome, 'projects', meta.project, `${id}.jsonl`)
        await mkdir(dirname(target), { recursive: true, mode: 0o700 })
        await link(join(paths.vault, `${id}.jsonl`), target)
        logger.debug('[RUNNER CLAUDE VAULT] Restored a removed transcript', { id })
        return true
    } catch (error) {
        logger.debug('[RUNNER CLAUDE VAULT] Could not restore', { id, message: error instanceof Error ? error.message : String(error) })
        return false
    }
}

export async function forgetClaudeSession(id: string, paths = defaultVaultPaths()): Promise<void> {
    if (!uuid.test(id)) return
    for (const name of [`${id}.jsonl`, `${id}.json`]) await unlink(join(paths.vault, name)).catch(() => {})
}

/** Claude Code's transcript retention in days, or null when the default (30) applies. Read-only. */
export async function claudeRetentionDays(paths = defaultVaultPaths()): Promise<number | null> {
    try {
        const value = (JSON.parse(await readFile(join(paths.claudeHome, 'settings.json'), 'utf8')) as { cleanupPeriodDays?: unknown }).cleanupPeriodDays
        return typeof value === 'number' && Number.isFinite(value) ? value : null
    } catch { return null }
}
