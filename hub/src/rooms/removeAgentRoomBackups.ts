import { lstatSync, readdirSync, realpathSync, rmSync } from 'node:fs'
import { basename, join, resolve, sep } from 'node:path'
import { RoomConflictError } from './errors'

/** Old Agent Room rollback snapshots are shared across Rooms, so drop the whole history. */
export function removeAgentRoomBackups(stateDir = resolve(process.env.HAPI_HOME ??
    join(process.env.HOME ?? '', 'Library/Application Support/AgentRoom/state'))): number {
    if (basename(stateDir) !== 'state')
        throw new RoomConflictError('Agent Room state directory identity is not verified')
    const root = resolve(stateDir, '..', 'backups')
    if (process.env.ROOM_BACKUP_DIR && resolve(process.env.ROOM_BACKUP_DIR) !== root)
        throw new RoomConflictError('Custom Agent Room backup directory needs separate erasure verification')
    return clearBackupRoot(root) + clearBackupRoot(resolve(stateDir, '..', 'review-backups')) +
        removeMigrationBackups(stateDir)
}

function clearBackupRoot(root: string): number {
    let rootStat
    try { rootStat = lstatSync(root) }
    catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0
        throw error
    }
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink())
        throw new RoomConflictError('Agent Room backup root is not a real directory')
    const canonicalRoot = realpathSync(root)
    let removed = 0
    for (const entry of readdirSync(root)) {
        const path = join(root, entry)
        const stat = lstatSync(path)
        if (stat.isSymbolicLink() || realpathSync(path) !== canonicalRoot + sep + entry)
            throw new RoomConflictError('Agent Room backup contains a symlink or escaped entry')
        rmSync(path, { recursive: true, force: false })
        removed++
    }
    if (readdirSync(root).length) throw new RoomConflictError('Agent Room backup history remains')
    return removed
}

function removeMigrationBackups(state: string): number {
    let entries: string[]
    try { entries = readdirSync(state) }
    catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0
        throw error
    }
    const stat = lstatSync(state)
    if (!stat.isDirectory() || stat.isSymbolicLink())
        throw new RoomConflictError('Agent Room state root is not a real directory')
    const canonical = realpathSync(state)
    let removed = 0
    for (const entry of entries.filter(name => /^pre-room-v\d+-backups$/.test(name))) {
        const path = join(state, entry)
        const child = lstatSync(path)
        if (!child.isDirectory() || child.isSymbolicLink() || realpathSync(path) !== canonical + sep + entry)
            throw new RoomConflictError('Agent Room migration backup path is unsafe')
        rmSync(path, { recursive: true, force: false })
        removed++
    }
    return removed
}
