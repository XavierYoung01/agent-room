import { hostname } from 'node:os'
import type { Machine } from '../sync/syncEngine'

/** No arbitrary first-machine fallback when local identity is absent or ambiguous. */
export function localRoomRunner(machines: readonly Machine[], localHost = hostname()): Machine | null {
    const local = machines.filter(machine => machine.active && machine.metadata?.host === localHost &&
        machine.metadata.capabilities?.includes('launch-native-room-task'))
    return local.length === 1 ? local[0]! : null
}
