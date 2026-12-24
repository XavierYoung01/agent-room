import { realpathSync } from 'node:fs'
import { realpath, stat } from 'node:fs/promises'
import { RoomConflictError } from './errors'

const verified = Symbol('verified-room-workspace')
export type VerifiedRoomWorkspace = { readonly requested: string; readonly canonical: string; readonly [verified]: true }
type WorkspaceIO = {
    realpath: (path: string) => Promise<string>
    stat: (path: string) => Promise<{ isDirectory(): boolean }>
}

export function createWorkspaceVerifier(io: WorkspaceIO) {
    const pending = new Map<string, Promise<VerifiedRoomWorkspace>>()
    // A timeout cannot cancel an OS authorization wait. Keep that operation in
    // the bounded map and coalesce retries until the OS actually settles it.
    return async function verifyRoomWorkspace(path: string, timeoutMs = 5_000): Promise<VerifiedRoomWorkspace> {
        let job = pending.get(path)
        if (!job) {
            if (pending.size >= 8) throw new RoomConflictError('Folder checks are busy; check system folder permissions before retrying')
            job = (async () => {
                try {
                    const canonical = await io.realpath(path)
                    if (!(await io.stat(canonical)).isDirectory()) throw new Error('not a directory')
                    return { requested: path, canonical, [verified]: true as const }
                } catch {
                    throw new RoomConflictError('This folder is unavailable or cannot be accessed')
                } finally { pending.delete(path) }
            })()
            pending.set(path, job)
        }
        let timer: ReturnType<typeof setTimeout> | undefined
        try {
            return await Promise.race([job, new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(new RoomConflictError('Folder check timed out; check the drive and system folder permissions')), timeoutMs)
            })])
        } finally { clearTimeout(timer) }
    }
}

export const verifyRoomWorkspace = createWorkspaceVerifier({ realpath, stat })

/** HTTP callers pass a server-created proof; direct internal callers retain canonicalization. */
export function canonicalRoomWorkspace(path: string, proof?: VerifiedRoomWorkspace): string {
    if (!proof) return realpathSync(path)
    if (proof[verified] !== true || (path !== proof.requested && path !== proof.canonical))
        throw new RoomConflictError('Folder verification does not match this request')
    return proof.canonical
}
