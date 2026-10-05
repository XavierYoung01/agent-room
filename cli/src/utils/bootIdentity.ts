import {execFileSync} from 'node:child_process'
import {readFileSync} from 'node:fs'
/** A kernel identity, never rounded uptime or a random process identifier. */
export function readBootIdentity():string|null {
    try {
        if(process.platform==='darwin') {
            const raw=execFileSync('/usr/sbin/sysctl',['-n','kern.boottime'],{encoding:'utf8',timeout:2000})
            const m=raw.match(/sec\s*=\s*(\d+),\s*usec\s*=\s*(\d+)/)
            return m?`darwin:${m[1]}:${m[2]}`:null
        }
        if(process.platform==='linux') {
            const id=readFileSync('/proc/sys/kernel/random/boot_id','utf8').trim()
            return /^[0-9a-f-]{36}$/.test(id)?'linux:'+id:null
        }
    } catch { /* Unsupported/failed OS proof disables automatic recovery. */ }
    return null
}
export const NATIVE_BOOT_ID=readBootIdentity()
