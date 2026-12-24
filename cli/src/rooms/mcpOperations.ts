import { randomUUID, createHash } from 'node:crypto'
import { existsSync, mkdirSync, lstatSync, readFileSync, writeFileSync, renameSync, unlinkSync, openSync, closeSync, fsyncSync } from 'node:fs'
import { getProcessStartMarker } from '@/utils/process'
import { dirname } from 'node:path'

function canonical(value: unknown): string {
    return JSON.stringify(value,(_key,v)=>v && !Array.isArray(v) && typeof v==='object' ? Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])) : v)
}

type Operation = { retry: string; commandId: string; path: string; bodyHash: string; credentialHash: string;
    state: 'pending' | 'settled'; result?: string; isError?: boolean }

// An uncertain creation must fence another creation, not unrelated reporting.
// Alternate visible-message endpoints share one fence to prevent changing the
// transport into a duplicate after an unknown post result.
function operationLane(path: string): string {
    const tool = path.split('/').pop()
    return ['post', 'post-short', 'forward'].includes(tool ?? '') ? 'message' : path
}

/** Session-local durable operation identities. Never infer a retry from equal text. */
export class RoomMcpOperations {
    constructor(private readonly file: string) {}
    private change<T>(fn: (operations: Operation[]) => T): T {
        mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 })
        const directory=lstatSync(dirname(this.file))
        if(!directory.isDirectory()||directory.isSymbolicLink()||(directory.mode&0o077))throw Error('Unsafe Room operation directory')
        const lock = this.file + '.lock'
        if (existsSync(lock)) {
            const stat=lstatSync(lock)
            if(!stat.isFile()||stat.isSymbolicLink()||(stat.mode&0o077))throw Error('Unsafe Room journal lock')
            const owner=JSON.parse(readFileSync(lock,'utf8')) as {pid:number;marker:string}
            if(!Number.isSafeInteger(owner.pid)||owner.pid<=0||typeof owner.marker!=='string')throw Error('Invalid Room journal lock')
            let gone=false
            try{process.kill(owner.pid,0)}catch(error){gone=(error as NodeJS.ErrnoException).code==='ESRCH'}
            const marker=gone?null:getProcessStartMarker(owner.pid)
            if(!gone&&(!marker||marker===owner.marker))throw Error('Room operation journal is busy')
            if(lstatSync(lock).ino!==stat.ino)throw Error('Room journal lock changed')
            unlinkSync(lock)
        }
        const fd = openSync(lock, 'wx', 0o600)
        writeFileSync(fd,JSON.stringify({pid:process.pid,marker:getProcessStartMarker(process.pid)??''}))
        let tmp: string | null = null
        try {
            const operations = this.load()
            const result = fn(operations)
            tmp = this.file + '.' + randomUUID()
            const output = openSync(tmp, 'wx', 0o600)
            try { writeFileSync(output, JSON.stringify(operations)); fsyncSync(output) } finally { closeSync(output) }
            renameSync(tmp, this.file)
            return result
        } finally {
            closeSync(fd); unlinkSync(lock)
            if (tmp && existsSync(tmp)) unlinkSync(tmp)
        }
    }
    private load(): Operation[] {
        if (!existsSync(this.file)) return []
        const stat = lstatSync(this.file)
        if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o077)) throw Error('Unsafe Room operation journal')
        const value: unknown = JSON.parse(readFileSync(this.file, 'utf8'))
        if (!Array.isArray(value) || value.some(op => !op || typeof op.commandId !== 'string' || typeof op.retry !== 'string'
            || !['pending','settled'].includes(op.state) || typeof op.path !== 'string' || typeof op.credentialHash !== 'string'
            || typeof op.bodyHash !== 'string')) throw Error('Invalid Room operation journal')
        return value as Operation[]
    }
    list() {
        const operations = this.load()
        return operations.filter((op, index) => op.state === 'pending' || index >= operations.length - 50)
            .map(({retry, path, state}) => ({retry, tool: path.split('/').pop(), state}))
    }
    begin(path: string, body: Record<string, unknown>, credential: string, retry?: string): Operation {
        return this.change(operations => {
            const credentialHash = createHash('sha256').update(credential).digest('hex')
            const bodyHash = createHash('sha256').update(canonical(body)).digest('hex')
            if (retry) {
                const prior = operations.find(op => op.retry === retry)
                if (!prior || prior.path !== path || prior.credentialHash !== credentialHash) throw Error('Retry identity changed; inspect Room state. No request sent.')
                if (bodyHash !== prior.bodyHash) throw Error('Retry body changed. No request sent.')
                return prior
            }
            const unsettled = operations.find(op => op.state === 'pending' && operationLane(op.path) === operationLane(path))
            if (unsettled) throw Error(`An operation is unsettled; inspect room_operations and retry ${unsettled.retry}. No new request sent.`)
            const op: Operation = { retry: 'op-' + randomUUID().slice(0, 12), commandId: randomUUID(), path, bodyHash, credentialHash, state: 'pending' }
            while (operations.length >= 200) {
                const settled = operations.findIndex(op => op.state === 'settled')
                if (settled < 0) throw Error('Too many unsettled Room operations; inspect room_operations. No request sent.')
                operations.splice(settled, 1)
            }
            operations.push(op)
            return op
        })
    }
    settle(commandId: string, result: string, isError: boolean): void {
        this.change(operations => {
            const op = operations.find(op => op.commandId === commandId)
            if (!op) throw Error('Room operation identity lost')
            op.state = 'settled'; op.result = result; op.isError = isError
        })
    }
}
