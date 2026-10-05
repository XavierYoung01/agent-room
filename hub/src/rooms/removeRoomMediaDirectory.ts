import { lstatSync, realpathSync, rmSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { RoomConflictError } from './errors'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

/** Delete only the exact Room media directory; absence is an idempotent success. */
export function removeRoomMediaDirectory(roomId: string, root = resolve(process.env.AGENT_ROOM_MEDIA_ROOT ??
    join(process.env.HAPI_HOME ?? join(process.env.HOME ?? '', 'Library/Application Support/AgentRoom/state'), 'room-media'))): void {
    if (!UUID.test(roomId)) throw new RoomConflictError('Invalid Room media directory identity')
    let rootStat
    try { rootStat = lstatSync(root) }
    catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
        throw error
    }
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink())
        throw new RoomConflictError('Room media root is not a real directory')
    const canonicalRoot = realpathSync(root)
    const child = join(root, roomId)
    let childStat
    try { childStat = lstatSync(child) }
    catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
        throw error
    }
    if (!childStat.isDirectory() || childStat.isSymbolicLink() ||
        realpathSync(child) !== canonicalRoot + sep + roomId)
        throw new RoomConflictError('Room media target is not the exact owned directory')
    rmSync(child, { recursive: true, force: false })
}
