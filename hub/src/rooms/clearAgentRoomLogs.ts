import { closeSync, constants, fstatSync, fsyncSync, ftruncateSync, lstatSync,
    openSync, readFileSync, readdirSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { RoomConflictError } from './errors'

/** Discard Agent Room-owned log history, including files held open by launchd. */
export function clearAgentRoomLogs(roomId: string, stateDir = resolve(process.env.HAPI_HOME ??
    join(process.env.HOME ?? '', 'Library/Application Support/AgentRoom/state'))): number {
    if (basename(stateDir) !== 'state')
        throw new RoomConflictError('Agent Room state directory identity is not verified')
    const roots = [join(stateDir, 'logs'), resolve(stateDir, '..', 'native-runner', 'logs')]
    let cleared = 0
    for (const root of roots) {
        let directory
        try { directory = lstatSync(root) }
        catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
            throw error
        }
        if (!directory.isDirectory() || directory.isSymbolicLink())
            throw new RoomConflictError('Agent Room log root is not a real directory')
        for (const name of readdirSync(root)) {
            const path = join(root, name), before = lstatSync(path)
            if (!before.isFile() || before.isSymbolicLink())
                throw new RoomConflictError('Agent Room log entry is not a regular file')
            const fd = openSync(path, constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0))
            try {
                const opened = fstatSync(fd)
                if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino)
                    throw new RoomConflictError('Agent Room log changed during cleanup')
                ftruncateSync(fd, 0)
                fsyncSync(fd)
            } finally { closeSync(fd) }
            if (readFileSync(path).includes(roomId))
                throw new RoomConflictError('Target Room identity reappeared in Agent Room logs')
            cleared++
        }
    }
    return cleared
}
