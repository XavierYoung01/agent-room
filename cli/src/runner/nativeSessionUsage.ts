import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { lstat as stat } from 'node:fs/promises'
import { join } from 'node:path'
import { agyStoreDirectory } from '@/agy/roomStartup'
import { codexHome, readStoreRuntimes, runtimeMayBeAlive } from '@/codex/shared/registry'
import { getDefaultClaudeCodePath } from '@/claude/sdk/utils'

export type NativeSessionUsage = 'in_use' | 'not_detected' | 'unknown'
const execute = promisify(execFile)
const run = (command:string,args:string[]) => execute(command,args,{timeout:5000,maxBuffer:2*1024*1024,encoding:'utf8'})

/** Native discovery only. Never resumes, signals, locks or sends model input.
 * No match is a point-in-time observation, not a promise of future exclusivity. */
export async function inspectNativeSessionUsage(
    provider: 'claude' | 'codex' | 'agy',
    ids: string[],
    deps: {
        run: typeof run
        readOwners: typeof readStoreRuntimes
        mayBeAlive: typeof runtimeMayBeAlive
        stat: typeof stat
        home: typeof codexHome
        agyHome?: () => string
    } = { run, readOwners: readStoreRuntimes, mayBeAlive: runtimeMayBeAlive, stat, home: codexHome, agyHome: () => agyStoreDirectory() },
): Promise<Map<string, NativeSessionUsage>> {
    const result = new Map<string,NativeSessionUsage>(ids.map(id=>[id,'unknown']))
    if (!ids.length) return result
    try {
        if (provider==='claude') {
            const response=await deps.run(getDefaultClaudeCodePath(),['agents','--json'])
            const records:unknown=JSON.parse(response.stdout)
            if (!Array.isArray(records) || records.some(row=>!row||typeof row!=='object'||typeof row.sessionId!=='string')) return result
            const active=new Set(records.filter(row=>!['completed','failed','stopped'].includes(row.state)).map(row=>row.sessionId))
            for (const id of ids) result.set(id,active.has(id)?'in_use':'not_detected')
            return result
        }
        if (provider === 'agy') {
            const storeRoot = (deps.agyHome ?? (() => agyStoreDirectory()))()
            const paths = new Map<string, string>()
            for (const id of ids) {
                const path = join(storeRoot, 'conversations', `${id}.db`)
                try {
                    const st = await deps.stat(path)
                    if (st.isFile() && !st.isSymbolicLink()) paths.set(path, id)
                } catch (error) {
                    if ((error as NodeJS.ErrnoException).code === 'ENOENT') result.set(id, 'not_detected')
                }
            }
            if (paths.size) {
                let output: string
                try { output = (await deps.run('/usr/sbin/lsof', ['-Fn', '--', ...paths.keys()])).stdout }
                catch (error) {
                    const e = error as { code?: number; stdout?: string; stderr?: string }
                    if (e.code !== 1 || e.stdout || e.stderr) return result
                    output = ''
                }
                const openPaths = new Set(output.split('\n').filter(line => line.startsWith('n')).map(line => line.slice(1)))
                for (const [path, id] of paths) result.set(id, openPaths.has(path) ? 'in_use' : 'not_detected')
            }
            return result
        }
        const owners=(await deps.readOwners()).filter(owner=>deps.mayBeAlive(owner))
        const active=new Set(owners.flatMap(owner=>Object.values(owner.sessions).filter(session=>session.active).map(session=>session.threadId)))
        const unconfirmed=owners.some(owner=>owner.pendingCreations?.length)
        for (const id of ids) {
            if (active.has(id)) result.set(id,'in_use')
        }
        if(unconfirmed)return result
        const paths=new Map<string,string>()
        for (const id of ids) {
            if (result.get(id)==='in_use') continue
            const path=join(deps.home(),'thread-writer-locks',`${id}.lock`)
            try { if ((await deps.stat(path)).isFile()) paths.set(path,id) }
            catch(error) { if ((error as NodeJS.ErrnoException).code==='ENOENT') result.set(id,'not_detected') }
        }
        if (paths.size) {
            let output:string
            try { output=(await deps.run('/usr/sbin/lsof',['-Fn','--',...paths.keys()])).stdout }
            catch(error) {
                const e=error as {code?:number;stdout?:string;stderr?:string}
                if(e.code!==1 || e.stdout || e.stderr) return result
                output=''
            }
            const openPaths=new Set(output.split('\n').filter(line=>line.startsWith('n')).map(line=>line.slice(1)))
            for(const [path,id] of paths) result.set(id,openPaths.has(path)?'in_use':'not_detected')
        }
    } catch { /* Failure to inspect must not look like an exited process. */ }
    return result
}
