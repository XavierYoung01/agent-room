import { lstat, open, readFile, readdir, realpath, rmdir, unlink } from 'node:fs/promises'
import { constants } from 'node:fs'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { basename, dirname, join, resolve } from 'node:path'
import type { Stats } from 'node:fs'
import { RoomConflictError } from './errors'

type Entry = { path: string; stat: Stats; remove: boolean }
const runtimeFile = (name: string) => /\.(?:[cm]?js|tsx?|py|sh|swift)$/.test(name) || name === 'room-image-normalize'
const keepBuildFile = (name: string) => runtimeFile(name) || name === 'PACKAGE.json' || name === 'TOOLS.json'
const ps = promisify(execFile)
async function processMarker(pid: number): Promise<string> {
    const { stdout } = await ps('/bin/ps', ['-p', String(pid), '-o', 'lstart='], {
        env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' }, timeout: 1_000 })
    if (!stdout.trim()) throw new RoomConflictError('Room journal process identity is unknown')
    return stdout.trim()
}

async function lockJournal(path: string): Promise<() => Promise<void>> {
    try {
        const stat = await lstat(path)
        if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o077))
            throw new RoomConflictError('Unsafe Room journal lock')
        const owner = JSON.parse(await readFile(path, 'utf8')) as { pid: number; marker: string }
        if (!Number.isSafeInteger(owner.pid) || owner.pid <= 0 || !owner.marker)
            throw new RoomConflictError('Room journal lock identity is unknown')
        let gone = false
        try { process.kill(owner.pid, 0) }
        catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') gone = true; else throw error }
        if (!gone && await processMarker(owner.pid) === owner.marker)
            throw new RoomConflictError('Room operation journal is busy; retry cleanup')
        const now = await lstat(path)
        if (now.ino !== stat.ino || now.dev !== stat.dev || now.isSymbolicLink())
            throw new RoomConflictError('Room journal lock changed')
        await unlink(path) // Proven exited PID or a different PID generation; never signal it.
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    const marker = await processMarker(process.pid)
    const handle = await open(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600)
    const owned = await handle.stat()
    try { await handle.writeFile(JSON.stringify({ pid: process.pid, marker })); await handle.sync() }
    finally { await handle.close() }
    return async () => {
        const now = await lstat(path)
        if (now.ino !== owned.ino || now.dev !== owned.dev || now.isSymbolicLink())
            throw new RoomConflictError('Room journal cleanup lock changed')
        await unlink(path)
    }
}

/** A two-pass, asynchronous erasure plan. Validate all selected paths before
 * the first write, then recheck every ancestor and inode before each removal.
 * Never use recursive rm: a replaced parent must not redirect deletion. */
class HistoryPlan {
    private readonly entries = new Map<string, Entry>()
    constructor(private readonly anchor: string) {}

    async inspect(path: string, remove: boolean): Promise<Entry | null> {
        let stat: Stats
        try { stat = await lstat(path) }
        catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error }
        // Historical build trees can contain links and test pipes. Unlink the
        // entry itself without opening it or following a target.
        if (!stat.isFile() && !stat.isDirectory() &&
            !(remove && (stat.isSymbolicLink() || stat.isFIFO())))
            throw new RoomConflictError('Agent Room history contains an unsafe path')
        const prior = this.entries.get(path)
        if (prior && (prior.stat.ino !== stat.ino || prior.stat.dev !== stat.dev))
            throw new RoomConflictError('Agent Room history path changed')
        const entry = { path, stat, remove: remove || prior?.remove === true }
        this.entries.set(path, entry)
        return entry
    }

    async tree(path: string, keep: (name: string) => boolean = () => false, removeRoot = false) {
        const entry = await this.inspect(path, removeRoot)
        if (!entry) return
        if (!entry.stat.isDirectory()) throw new RoomConflictError('Agent Room history root is not a directory')
        for (const name of await readdir(path)) {
            const child = await this.inspect(join(path, name), !keep(name))
            if (child?.stat.isDirectory()) await this.tree(child.path, keep, !keep(name))
        }
    }

    async children(path: string): Promise<string[]> {
        const entry = await this.inspect(path, false)
        if (!entry) return []
        if (!entry.stat.isDirectory()) throw new RoomConflictError('Agent Room history root is not a directory')
        return readdir(path)
    }

    private async unchanged(entry: Entry): Promise<boolean> {
        let now: Stats
        try { now = await lstat(entry.path) }
        catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error }
        if (now.ino !== entry.stat.ino || now.dev !== entry.stat.dev ||
            (now.mode & constants.S_IFMT) !== (entry.stat.mode & constants.S_IFMT))
            throw new RoomConflictError('Agent Room history path changed during cleanup')
        return true
    }

    private retainParents() {
        // A directory containing retained runtime code must also remain.
        for (const entry of [...this.entries.values()].reverse()) {
            if (!entry.remove) {
                const parent = this.entries.get(dirname(entry.path))
                if (parent) parent.remove = false
            }
        }
    }

    summary() {
        this.retainParents()
        const selected = [...this.entries.values()].filter(entry => entry.remove)
        return { files: selected.filter(entry => !entry.stat.isDirectory()).length,
            directories: selected.filter(entry => entry.stat.isDirectory()).length }
    }

    async execute(): Promise<number> {
        this.retainParents()
        let removed = 0
        for (const entry of [...this.entries.values()].reverse().filter(item => item.remove)) {
            let parent = dirname(entry.path)
            while (parent !== dirname(this.anchor)) {
                const guard = this.entries.get(parent)
                if (!guard || !await this.unchanged(guard))
                    throw new RoomConflictError('Agent Room history parent changed during cleanup')
                if (parent === this.anchor) break
                parent = dirname(parent)
            }
            if (!await this.unchanged(entry)) continue // Concurrent identical cleanup is idempotent.
            try {
                if (entry.stat.isDirectory()) {
                    if ((await readdir(entry.path)).length) {
                        throw new RoomConflictError('New Agent Room history appeared during cleanup')
                    }
                    await rmdir(entry.path)
                } else await unlink(entry.path)
                removed++
            } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
        }
        return removed
    }
}

async function planForState(stateDir: string): Promise<{ root: string; plan: HistoryPlan }> {
    if (basename(stateDir) !== 'state') throw new RoomConflictError('Agent Room state directory identity is not verified')
    const root = resolve(stateDir, '..')
    const plan = new HistoryPlan(root)
    const entry = await plan.inspect(root, false)
    if (!entry?.stat.isDirectory()) throw new RoomConflictError('Agent Room root is not a real directory')
    const state = await plan.inspect(stateDir, false)
    if (!state?.stat.isDirectory()) throw new RoomConflictError('Agent Room state root is not a real directory')
    // OS-owned ancestors such as /var may be aliases; the owned roots may not.
    if (await realpath(stateDir) !== join(await realpath(root), 'state'))
        throw new RoomConflictError('Agent Room state path escaped its root')
    return { root, plan }
}

const defaultState = () => resolve(process.env.HAPI_HOME ??
    join(process.env.HOME ?? '', 'Library/Application Support/AgentRoom/state'))

/** D-017 allows discarding shared historical evidence, but never live code,
 * provider transcripts, workspaces or other Rooms' current databases. */
async function historyPlan(stateDir: string): Promise<HistoryPlan> {
    const { root, plan } = await planForState(stateDir)
    if (process.env.ROOM_BACKUP_DIR && resolve(process.env.ROOM_BACKUP_DIR) !== join(root, 'backups'))
        throw new RoomConflictError('Custom Agent Room backup directory needs separate erasure verification')
    for (const name of ['project-archives', 'review-candidates', 'quarantine']) await plan.tree(join(root, name))
    const builds = join(root, 'builds')
    for (const name of await plan.children(builds)) {
        const build = join(builds, name)
        const buildEntry = await plan.inspect(build, false)
        if (!buildEntry) continue
        if (buildEntry.stat.isFile()) {
            if (!keepBuildFile(name)) await plan.inspect(build, true)
            continue
        }
        for (const child of await plan.children(build)) {
            const path = join(build, child)
            if (['candidate-final', 'staged', '__pycache__'].includes(child)) continue
            if (keepBuildFile(child)) continue
            const entry = await plan.inspect(path, true)
            if (entry?.stat.isDirectory()) await plan.tree(path, () => false, true)
        }
    }
    const releases = join(root, 'releases')
    for (const name of await plan.children(releases)) {
        const release = join(releases, name)
        const entry = await plan.inspect(release, false)
        if (!entry?.stat.isDirectory()) {
            // Historical TARs sometimes sit alongside installed releases.
            if (/\.(?:tar(?:\.(?:gz|zst|xz))?|tgz|zip)$/.test(name)) await plan.inspect(release, true)
            continue
        }
        await plan.tree(join(release, 'ops'), runtimeFile)
        const source = join(release, 'source')
        if (await plan.inspect(source, false)) await plan.tree(join(source, 'ops'), runtimeFile)
    }
    return plan
}

/** Read-only preflight; no filesystem mutation or Room operation. */
export async function inspectAgentRoomHistory(stateDir = defaultState()) {
    return (await historyPlan(stateDir)).summary()
}

export async function removeAgentRoomHistory(stateDir = defaultState()): Promise<number> {
    return (await historyPlan(stateDir)).execute()
}

/** Exact target identities are obtained from the still-fenced Room DB before
 * deleting its bindings. A busy journal remains visible and can be retried. */
export async function removeRoomOperationJournals(identities: { sessions: string[]; credentialHashes: string[] },
    stateDir = defaultState()): Promise<number> {
    const { root, plan } = await planForState(stateDir)
    const runner = join(root, 'native-runner')
    if (!await plan.inspect(runner, false)) return 0
    const journals = join(runner, 'room-operations')
    const entries = await plan.children(journals)
    const stems = new Set<string>()
    for (const session of identities.sessions) {
        if (!/^[a-zA-Z0-9_-]+$/.test(session)) throw new RoomConflictError('Unsafe Room journal session identity')
        stems.add(session)
    }
    for (const hash of identities.credentialHashes) {
        if (!/^[a-f0-9]{64}$/.test(hash)) throw new RoomConflictError('Unsafe Room journal credential identity')
        stems.add('standalone-' + hash)
    }
    const releases: Array<() => Promise<void>> = []
    try {
        for (const stem of [...stems].sort()) {
            const matches = entries.filter(name => name === stem + '.json' || name.startsWith(stem + '.json.'))
            if (!matches.length) continue
            releases.push(await lockJournal(join(journals, stem + '.json.lock')))
            for (const name of await readdir(journals)) {
                if (name === stem + '.json.lock' || (name !== stem + '.json' && !name.startsWith(stem + '.json.'))) continue
                const entry = await plan.inspect(join(journals, name), true)
                if (!entry?.stat.isFile()) throw new RoomConflictError('Room operation journal is not a regular file')
            }
        }
        return await plan.execute()
    } finally { for (const release of releases.reverse()) await release() }
}
