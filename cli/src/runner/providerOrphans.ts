import { execFile } from 'node:child_process'
import { basename } from 'node:path'
import { promisify } from 'node:util'
import { logger } from '@/ui/logger'

const execute = promisify(execFile)

export type ProcessRow = { pid: number; pgid: number; command: string }
export type OrphanDeps = {
    list: () => Promise<ProcessRow[]>
    alive: (pid: number) => boolean
    signal: (pid: number, signal: 'SIGTERM' | 'SIGKILL') => void
    sleep: (ms: number) => Promise<void>
}

const defaults: OrphanDeps = {
    list: async () => (await execute('/bin/ps', ['-axo', 'pid=,pgid=,comm='], { timeout: 5000, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8' })).stdout
        .split('\n').map(line => /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(line)).filter((m): m is RegExpExecArray => !!m)
        .map(m => ({ pid: Number(m[1]), pgid: Number(m[2]), command: m[3].trim() })),
    alive: pid => { try { process.kill(pid, 0); return true } catch { return false } },
    signal: (pid, signal) => { try { process.kill(pid, signal) } catch { /* already gone */ } },
    sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
}

/** Provider executables a HAPI wrapper starts inside its own process group. Codex is absent on purpose:
 *  its app-server is shared between wrappers and outlives each of them. */
const PROVIDER_COMMANDS = new Set(['claude'])

/**
 * After a wrapper has exited, ends the provider processes it left in its process group (D-084, T-208).
 * A wrapper that crashes leaves its Claude child running; that child keeps the saved session "in use"
 * and every resume is refused until it goes away by itself (Riley, 2026-12-22: five minutes).
 *
 * Exact by construction: the Runner starts each wrapper detached, so the wrapper's PID is the group id,
 * and a group id cannot be reused while a member is alive. Nothing is touched while the wrapper PID is
 * alive, and only provider executables are signalled, never shells or programs the Agent started.
 */
export async function reapProviderOrphans(wrapperPid: number, deps: Partial<OrphanDeps> = {}): Promise<number[]> {
    const d = { ...defaults, ...deps }
    if (!Number.isSafeInteger(wrapperPid) || wrapperPid <= 1 || d.alive(wrapperPid)) return []
    const members = async () => (await d.list()).filter(row =>
        row.pgid === wrapperPid && row.pid !== wrapperPid && PROVIDER_COMMANDS.has(basename(row.command)))
    try {
        const found = await members()
        if (!found.length) return []
        for (const row of found) d.signal(row.pid, 'SIGTERM')
        for (let waited = 0; waited < 5000; waited += 250) {
            await d.sleep(250)
            if (!found.some(row => d.alive(row.pid))) break
        }
        // Re-read before the hard signal: only what is still in the dead wrapper's group.
        if (!d.alive(wrapperPid)) for (const row of await members()) d.signal(row.pid, 'SIGKILL')
        logger.debug('[RUNNER RUN] Ended provider processes left by an exited wrapper', { wrapperPid, pids: found.map(row => row.pid) })
        return found.map(row => row.pid)
    } catch (error) {
        logger.debug('[RUNNER RUN] Could not check for left-over provider processes', { wrapperPid, message: error instanceof Error ? error.message : String(error) })
        return []
    }
}
