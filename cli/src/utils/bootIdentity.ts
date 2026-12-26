import {execFileSync} from 'node:child_process'
import {readFileSync} from 'node:fs'
import {parseStableNativeBootIdentity} from '@hapi/protocol/nativeBoot'

type BootIdentityReader = {
    platform: NodeJS.Platform
    sysctl: (key: string) => string
    readFile: (path: string) => string
}

const systemReader: BootIdentityReader = {
    platform: process.platform,
    sysctl: key => execFileSync('/usr/sbin/sysctl', ['-n', key], {encoding:'utf8',timeout:2000}),
    readFile: path => readFileSync(path, 'utf8')
}

/** A kernel identity, never rounded uptime or a random process identifier. */
export function readBootIdentity(reader: BootIdentityReader = systemReader):string|null {
    try {
        const raw = reader.platform === 'darwin' ? reader.sysctl('kern.bootsessionuuid')
            : reader.platform === 'linux' ? reader.readFile('/proc/sys/kernel/random/boot_id')
            : null
        if (raw === null) return null
        const identity = `${reader.platform}:${raw.trim().toLowerCase()}`
        return parseStableNativeBootIdentity(identity) ? identity : null
    } catch { /* Unsupported/failed OS proof disables automatic recovery. */ }
    return null
}
export const NATIVE_BOOT_ID=readBootIdentity()
