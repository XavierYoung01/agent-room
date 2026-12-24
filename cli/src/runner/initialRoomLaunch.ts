import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { piRoomDirectory } from '@/pi/roomProfile'
import type { RoomNativeTaskInspectionRequest } from '@hapi/protocol/roomAgentPolicy'
import type { RoomLaunchLedger } from './roomLaunchLedger'

/** A recorded wrapper exit alone is insufficient while provider descendants remain. */
export async function initialProcessGroupGone(pid: number): Promise<boolean> {
    if (process.platform !== 'darwin' && process.platform !== 'linux') return false
    try {
        const { stdout } = await promisify(execFile)('/bin/ps', ['-axo', 'pid=,pgid='], { timeout: 5000, maxBuffer: 4 * 1024 * 1024 })
        return stdout.trim().split('\n').every(line => {
            const [processId, groupId] = line.trim().split(/\s+/).map(Number)
            return Number.isInteger(processId) && Number.isInteger(groupId) && processId !== pid && groupId !== pid
        })
    } catch { return false }
}
export async function inspectInitialRoomLaunch(ledger: RoomLaunchLedger, request: RoomNativeTaskInspectionRequest,
    groupGone = initialProcessGroupGone, directoryFor = piRoomDirectory) {
    const proof = await ledger.inspectInitialFailure(request, groupGone)
    if (!proof) {
        if (request.discardSetup) throw new Error('The previous startup has not been confirmed stopped')
        return null
    }
    if (request.discardSetup && request.provider === 'pi') {
        try { await unlink(join(directoryFor(request), 'connection.json')) }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    }
    return { state: 'initial_failed' as const, proof }
}
