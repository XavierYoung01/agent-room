import { existsSync } from 'node:fs';
import { join } from 'node:path';

/** Compatible data-preserving off switch. Do not run v82 over stored passive
 * input: its ordinary queue cannot distinguish context from a wake request. */
export function passiveNoticesEnabled(): boolean {
    return process.env.ROOM_PASSIVE_NOTICES_DISABLED !== '1'
        && !(process.env.HAPI_HOME && existsSync(join(process.env.HAPI_HOME, 'room-passive-notices.disabled')));
}
