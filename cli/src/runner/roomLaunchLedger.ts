import { unlink } from 'node:fs/promises'
import { piRoomDirectory } from '@/pi/roomProfile'
import { join } from 'node:path'
import { Database } from 'bun:sqlite'
import { randomUUID } from 'node:crypto'
import { closeSync, constants, lstatSync, mkdirSync, openSync } from 'node:fs'
import { dirname } from 'node:path'
import { createHash } from 'node:crypto'
import { RoomNativeInitialFailureProofSchema, RoomNativeLaunchFailureProofSchema, type RoomNativeInitialFailureProof } from '@hapi/protocol/roomAgentPolicy'
import { RoomLaunchReasonSchema, type RoomLaunchReason } from '@hapi/protocol/roomLaunchReason'
import type { RoomNativeStopRequest, RoomNativeTaskDispatch, RoomNativeLedgerPurge, RoomNativeLaunchFailureProof } from '@hapi/protocol/roomAgentPolicy'

export type RoomLaunchRequest = {
    namespace: string
    roomId: string
    commandId: string
    memberId: string
    launchNonce: string
    provider: 'codex' | 'claude' | 'pi' | 'agy'
    workspace: string
    machineId: string
    runnerGeneration: string
    resume?: { nativeSessionId: string; providerStoreFingerprint: string }
}

export type RoomLaunchReceipt = {
    hapiSessionId: string
    nativeSessionId: string
    providerStoreFingerprint: string
    machineId: string
    runnerGeneration: string
}

export type RoomLaunchRecord = RoomLaunchRequest & {
    state: 'starting' | 'unknown_attempt' | 'bound'
    receipt: RoomLaunchReceipt | null
}

type Row = {
    namespace: string; room_id: string; command_id: string; member_id: string; launch_nonce: string
    provider: 'codex' | 'claude' | 'pi' | 'agy'; workspace: string
    machine_id: string; runner_generation: string
    state: RoomLaunchRecord['state']; receipt_json: string | null; resume_json: string | null
}

function map(row: Row): RoomLaunchRecord {
    return { namespace: row.namespace, roomId: row.room_id, commandId: row.command_id,
        memberId: row.member_id, launchNonce: row.launch_nonce, provider: row.provider,
        workspace: row.workspace, machineId: row.machine_id, runnerGeneration: row.runner_generation,
        resume: row.resume_json ? JSON.parse(row.resume_json) : undefined,
        state: row.state,
        receipt: row.receipt_json ? JSON.parse(row.receipt_json) as RoomLaunchReceipt : null }
}

/**
 * Runner-side at-most-once fence. This is deliberately not a public spawn API:
 * the Hub must first authorize a matching native task reservation and the
 * transport must authenticate the selected Runner. No existing spawn route
 * calls this ledger yet.
 */
export class RoomLaunchLedger {
    private constructor(private readonly db: Database) {}

    static open(file: string): RoomLaunchLedger {
        const directory = dirname(file)
        mkdirSync(directory, { recursive: true, mode: 0o700 })
        const dirStat = lstatSync(directory)
        if (!dirStat.isDirectory() || (dirStat.mode & 0o077) !== 0)
            throw new Error('Room launch ledger directory must be private')
        try {
            const fd = openSync(file, constants.O_CREAT | constants.O_EXCL | constants.O_RDWR |
                (constants.O_NOFOLLOW ?? 0), 0o600)
            closeSync(fd)
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        }
        const fileStat = lstatSync(file)
        if (!fileStat.isFile() || (fileStat.mode & 0o077) !== 0)
            throw new Error('Room launch ledger file must be a private regular file')
        const db = new Database(file)
        try {
            db.exec(`PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL;
                CREATE TABLE IF NOT EXISTS room_launches (
                    namespace TEXT NOT NULL, room_id TEXT NOT NULL, command_id TEXT NOT NULL,
                    member_id TEXT NOT NULL, launch_nonce TEXT NOT NULL UNIQUE,
                    provider TEXT NOT NULL CHECK(provider IN ('codex','claude','pi','agy')),
                    workspace TEXT NOT NULL, machine_id TEXT NOT NULL, runner_generation TEXT NOT NULL,
                    state TEXT NOT NULL CHECK(state IN ('starting','unknown_attempt','bound')),
                    receipt_json TEXT, resume_json TEXT,
                    PRIMARY KEY(room_id,command_id)
                );`)
            db.exec(`CREATE TABLE IF NOT EXISTS room_stops(operation_id TEXT PRIMARY KEY,request_hash TEXT NOT NULL,
                hapi_session_id TEXT NOT NULL,state TEXT NOT NULL CHECK(state IN ('stopping','stopped','unknown')))`) 
            db.exec(`CREATE TABLE IF NOT EXISTS room_ledger_purges (
                room_id TEXT PRIMARY KEY, namespace TEXT NOT NULL, machine_id TEXT NOT NULL,
                command_id TEXT NOT NULL, request_hash TEXT NOT NULL,
                state TEXT NOT NULL CHECK(state IN ('running','unknown','file_pending','complete')),
                records INTEGER NOT NULL DEFAULT 0)`) 
            db.prepare("UPDATE room_stops SET state='unknown' WHERE state='stopping'").run()
            db.exec(`CREATE TABLE IF NOT EXISTS room_launch_failures (
                room_id TEXT NOT NULL, command_id TEXT NOT NULL, proof_json TEXT NOT NULL,
                PRIMARY KEY(room_id,command_id))`)
            // Why a start did not bind (T-208). Explanation only: proofs stay in the two failure tables.
            db.exec(`CREATE TABLE IF NOT EXISTS room_launch_reasons (
                room_id TEXT NOT NULL, command_id TEXT NOT NULL, reason_json TEXT NOT NULL,
                PRIMARY KEY(room_id,command_id))`)
            db.exec(`CREATE TABLE IF NOT EXISTS room_initial_launch_failures (
                room_id TEXT NOT NULL, command_id TEXT NOT NULL, proof_json TEXT NOT NULL,
                PRIMARY KEY(room_id,command_id))`)
            const columns = db.prepare('PRAGMA table_info(room_launches)').all() as Array<{name:string}>
            if (!columns.some(c => c.name === 'resume_json')) db.exec('ALTER TABLE room_launches ADD COLUMN resume_json TEXT')
            const table = (db.prepare("SELECT sql FROM sqlite_master WHERE name='room_launches'").get() as {sql:string}).sql
            if (!table.includes("'pi'") || !table.includes("'agy'")) db.transaction(() => {
                db.exec(`CREATE TABLE room_launches_next (
                    namespace TEXT NOT NULL, room_id TEXT NOT NULL, command_id TEXT NOT NULL,
                    member_id TEXT NOT NULL, launch_nonce TEXT NOT NULL UNIQUE,
                    provider TEXT NOT NULL CHECK(provider IN ('codex','claude','pi','agy')),
                    workspace TEXT NOT NULL, machine_id TEXT NOT NULL, runner_generation TEXT NOT NULL,
                    state TEXT NOT NULL CHECK(state IN ('starting','unknown_attempt','bound')),
                    receipt_json TEXT, resume_json TEXT, PRIMARY KEY(room_id,command_id));
                    INSERT INTO room_launches_next SELECT * FROM room_launches;
                    DROP TABLE room_launches;
                    ALTER TABLE room_launches_next RENAME TO room_launches;`)
            })()
            // A lost Runner may have launched a child. Never infer that a
            // pending row is safe to dispatch after restart.
            db.prepare("UPDATE room_launches SET state='unknown_attempt' WHERE state='starting'").run()
            return new RoomLaunchLedger(db)
        } catch (error) { db.close(); throw error }
    }

    close(): void { this.db.close() }

    get(roomId: string, commandId: string): RoomLaunchRecord | null {
        const row = this.db.prepare('SELECT * FROM room_launches WHERE room_id=? AND command_id=?')
            .get(roomId, commandId) as Row | undefined
        return row ? map(row) : null
    }

    /** Exact read-only reconciliation after a lost RPC response or Runner
     * restart. A changed tuple is a conflict, never a reason to launch. */
    inspect(request: RoomNativeTaskDispatch): RoomLaunchRecord | null {
        const record = this.get(request.roomId, request.commandId)
        if (!record) return null
        for (const key of ['namespace', 'roomId', 'commandId', 'memberId', 'launchNonce',
            'provider', 'workspace', 'machineId'] as const) {
            if (record[key] !== request[key])
                throw new Error('Room launch inspection identity or content changed')
        }
        if (JSON.stringify(record.resume ?? null) !== JSON.stringify(request.resume ?? null))
            throw new Error('Room launch inspection resume identity changed')
        return record
    }

    /** Recover the existing HAPI row from the exact Room/member's attested
     * native identity. No public caller can choose a different HAPI row. */
    resumeHapiSessionId(request: RoomLaunchRequest): string | undefined {
        if (!request.resume) return undefined
        const rows = this.db.prepare(`SELECT * FROM room_launches WHERE namespace=? AND room_id=?
            AND member_id=? AND provider=? AND workspace=? AND state='bound' ORDER BY rowid DESC`)
            .all(request.namespace, request.roomId, request.memberId, request.provider, request.workspace) as Row[]
        for (const row of rows) {
            const receipt = map(row).receipt
            if (receipt?.nativeSessionId === request.resume.nativeSessionId &&
                receipt.providerStoreFingerprint === request.resume.providerStoreFingerprint)
                return receipt.hapiSessionId
        }
        return undefined
    }

    /** A failed resume remains audited. No timer, missing socket or absent RPC
     * can clear it: the Runner must prove the fixed HAPI execution has exited.
     * The exit tombstone is invalidated before each actual child spawn. */
    async inspectResumeFailure(request: RoomNativeTaskDispatch,
        verifiedGone: (hapiSessionId: string) => Promise<boolean>): Promise<RoomNativeLaunchFailureProof | null> {
        const record = this.inspect(request)
        if (!record || record.state !== 'unknown_attempt' || !record.resume) return null
        const preflight = this.db.prepare('SELECT proof_json FROM room_launch_failures WHERE room_id=? AND command_id=?')
            .get(record.roomId, record.commandId) as { proof_json: string } | undefined
        if (preflight) {
            const proof = RoomNativeLaunchFailureProofSchema.parse(JSON.parse(preflight.proof_json))
            if (proof.reason === 'not_started') return proof
        }
        const hapiSessionId = this.resumeHapiSessionId(record)
        if (!hapiSessionId || !await verifiedGone(hapiSessionId)) return null
        // Recheck the tuple after the asynchronous process inspection.
        if (this.inspect(request)?.state !== 'unknown_attempt') return null
        const proof: RoomNativeLaunchFailureProof = {
            roomId: record.roomId, commandId: record.commandId, memberId: record.memberId,
            launchNonce: record.launchNonce, provider: record.provider,
            nativeSessionKey: record.resume.nativeSessionId,
            providerStoreFingerprint: record.resume.providerStoreFingerprint,
            hapiSessionId, machineId: record.machineId, runnerGeneration: record.runnerGeneration,
            reason: 'verified_exit'
        }
        this.db.prepare('INSERT OR IGNORE INTO room_launch_failures VALUES (?,?,?)')
            .run(record.roomId, record.commandId, JSON.stringify(proof))
        return proof
    }

    /** Keeps the newest explanation of one launch command. Never throws into the launch path. */
    recordReason(request: Pick<RoomLaunchRequest, 'roomId' | 'commandId'>, reason: RoomLaunchReason): void {
        try {
            this.db.prepare('INSERT OR REPLACE INTO room_launch_reasons VALUES (?,?,?)')
                .run(request.roomId, request.commandId, JSON.stringify(RoomLaunchReasonSchema.parse(reason)))
        } catch { /* an explanation must not change the outcome of a launch */ }
    }

    reason(roomId: string, commandId: string): RoomLaunchReason | null {
        const row = this.db.prepare('SELECT reason_json FROM room_launch_reasons WHERE room_id=? AND command_id=?')
            .get(roomId, commandId) as { reason_json: string } | undefined
        const parsed = row ? RoomLaunchReasonSchema.safeParse(JSON.parse(row.reason_json)) : undefined
        return parsed?.success ? parsed.data : null
    }

    /** Claude sessions this Runner has bound to a Room member: the files worth keeping a second link to. */
    boundSessions(provider: RoomLaunchRequest['provider'], roomId?: string): Array<{ nativeSessionId: string; workspace: string }> {
        const rows = this.db.prepare(`SELECT workspace,receipt_json FROM room_launches WHERE provider=? AND receipt_json IS NOT NULL
            ${roomId ? 'AND room_id=?' : ''}`).all(...(roomId ? [provider, roomId] : [provider])) as Array<{ workspace: string; receipt_json: string }>
        const seen = new Map<string, string>()
        for (const row of rows) seen.set((JSON.parse(row.receipt_json) as RoomLaunchReceipt).nativeSessionId, row.workspace)
        return [...seen].map(([nativeSessionId, workspace]) => ({ nativeSessionId, workspace }))
    }

    /** Persist exact evidence that resume preflight failed before spawnSession was invoked. */
    recordResumePreflightFailure(request: RoomLaunchRequest): void {
        const record = this.inspect(request)
        if (!record?.resume || record.receipt || !['starting', 'unknown_attempt'].includes(record.state))
            throw new Error('Resume preflight failure differs from the unbound launch')
        const hapiSessionId = this.resumeHapiSessionId(record)
        if (!hapiSessionId) throw new Error('Resume preflight has no attested HAPI identity')
        const proof = RoomNativeLaunchFailureProofSchema.parse({
            roomId: record.roomId, commandId: record.commandId, memberId: record.memberId,
            launchNonce: record.launchNonce, provider: record.provider,
            nativeSessionKey: record.resume.nativeSessionId,
            providerStoreFingerprint: record.resume.providerStoreFingerprint,
            hapiSessionId, machineId: record.machineId, runnerGeneration: record.runnerGeneration,
            reason: 'not_started'
        })
        this.db.prepare('INSERT OR IGNORE INTO room_launch_failures VALUES (?,?,?)')
            .run(record.roomId, record.commandId, JSON.stringify(proof))
    }

    recordInitialFailure(request: RoomLaunchRequest, reason: 'not_started' | 'verified_exit', pid?: number): void {
        const record = this.inspect(request)
        if (!record || record.resume || record.receipt || !['starting','unknown_attempt'].includes(record.state))
            throw new Error('Initial failure differs from the unbound launch')
        const { resume: _resume, state: _state, receipt: _receipt, ...identity } = record
        const proof = RoomNativeInitialFailureProofSchema.parse({ ...identity, reason, ...(pid ? { pid } : {}) })
        this.db.prepare('INSERT OR IGNORE INTO room_initial_launch_failures VALUES (?,?,?)').run(request.roomId, request.commandId, JSON.stringify(proof))
    }

    async inspectInitialFailure(request: RoomNativeTaskDispatch, groupGone: (pid: number) => Promise<boolean>): Promise<RoomNativeInitialFailureProof | null> {
        const record = this.inspect(request)
        if (!record || record.resume || record.receipt || record.state !== 'unknown_attempt') return null
        const row = this.db.prepare('SELECT proof_json FROM room_initial_launch_failures WHERE room_id=? AND command_id=?')
            .get(request.roomId, request.commandId) as { proof_json: string } | undefined
        if (!row) return null
        const proof = RoomNativeInitialFailureProofSchema.parse(JSON.parse(row.proof_json))
        // Pi and Runner-owned Codex app-server children inherit the wrapper's
        // process group. A wrapper exit alone never proves descendants exited.
        if (proof.reason === 'verified_exit' && (!['pi', 'codex', 'agy'].includes(record.provider) || !await groupGone(proof.pid!))) return null
        return this.inspect(request)?.state === 'unknown_attempt' ? proof : null
    }

    /** Commit before any provider or child process call. */
    private claim(request: RoomLaunchRequest): { record: RoomLaunchRecord; inserted: boolean } {
        return this.db.transaction(() => {
            if (this.db.prepare('SELECT 1 FROM room_ledger_purges WHERE room_id=?').get(request.roomId))
                throw new Error('Room launch is permanently fenced by deletion')
            const prior = this.get(request.roomId, request.commandId)
            if (prior) {
                if (Object.keys(request).filter(key => key !== 'resume').some(key => prior[key as keyof RoomLaunchRequest] !== request[key as keyof RoomLaunchRequest]) || JSON.stringify(prior.resume ?? null) !== JSON.stringify(request.resume ?? null))
                    throw new Error('Room launch command identity or content changed')
                return { record: prior, inserted: false }
            }
            this.db.prepare(`INSERT INTO room_launches
                (namespace,room_id,command_id,member_id,launch_nonce,provider,workspace,
                 machine_id,runner_generation,resume_json,state)
                VALUES (?,?,?,?,?,?,?,?,?,?,'starting')`)
                .run(request.namespace, request.roomId, request.commandId, request.memberId,
                    request.launchNonce, request.provider, request.workspace,
                    request.machineId, request.runnerGeneration, request.resume ? JSON.stringify(request.resume) : null)
            return { record: { ...request, state: 'starting' as const, receipt: null }, inserted: true }
        })()
    }

    /** This command can only target a previously attested native launch.
     * Persist before stopping; after crash/timeout inspection never kills twice. */
    async stopOnce(request: RoomNativeStopRequest, stop: (id:string)=>Promise<'stopped'|'already_gone'|'still_alive'>,
        verifiedGone?: (id: string) => Promise<boolean>) {
        const record=this.inspect(request.launch)
        const receipt=record?.receipt
        if (record?.state!=='bound' || !receipt || receipt.hapiSessionId!==request.hapiSessionId ||
            receipt.nativeSessionId!==request.nativeSessionKey || receipt.providerStoreFingerprint!==request.providerStoreFingerprint ||
            receipt.runnerGeneration!==request.runnerGeneration)
            throw new Error('Native stop target differs from the launch receipt')
        const { inspectOnly, ...command } = request
        const hash=createHash('sha256').update(JSON.stringify(command)).digest('hex')
        const inserted=this.db.transaction(()=> {
            const prior=this.db.prepare('SELECT request_hash,state FROM room_stops WHERE operation_id=?').get(request.operationId) as {request_hash:string;state:string}|undefined
            if (prior) {
                if (prior.request_hash!==hash) throw new Error('Native stop command content changed')
                return false
            }
            if (inspectOnly) throw new Error('No durable stop receipt; inspection cannot dispatch')
            this.db.prepare("INSERT INTO room_stops VALUES (?,?,?,'stopping')").run(request.operationId,hash,request.hapiSessionId)
            return true
        })()
        if (inserted) {
            let state='unknown'
            try { const result=await stop(request.hapiSessionId); if(result==='stopped'||result==='already_gone')state='stopped' } catch {}
            this.db.prepare('UPDATE room_stops SET state=? WHERE operation_id=?').run(state,request.operationId)
        }
        // Read-only reconciliation after a lost reply; never dispatch a second
        // stop for an ambiguous command. A durable, exact exit is required.
        if (!inserted && verifiedGone && await verifiedGone(request.hapiSessionId))
            this.db.prepare("UPDATE room_stops SET state='stopped' WHERE operation_id=? AND state='unknown'")
                .run(request.operationId)
        const row=this.db.prepare('SELECT state FROM room_stops WHERE operation_id=?').get(request.operationId) as {state:string}
        if(row.state==='stopped'&&request.launch.provider==='pi') {
            // Hub supplies the owner's current configuration again on exact resume.
            // Remove the stopped process's cached API key without deleting native history.
            await unlink(join(piRoomDirectory(request.launch),'connection.json')).catch(error=>{if(error.code!=='ENOENT')throw error})
        }
        return {operationId:request.operationId,hapiSessionId:request.hapiSessionId,state:row.state==='stopped'?'stopped' as const:'unknown' as const}
    }

    /** Erase exact Room launch metadata after Hub has fenced the Room.
     * Each process stop is claimed durably and never repeated after ambiguity. */
    async purgeRoom(request: RoomNativeLedgerPurge,
        stop: (id: string) => Promise<'stopped' | 'already_gone' | 'still_alive'>) {
        const ids = [...request.launchCommandIds].sort()
        const retained = [...(request.retainedLaunchCommandIds ?? [])].sort()
        if (new Set(retained).size !== retained.length || retained.some(id => !ids.includes(id)))
            throw new Error('Retained launch is outside exact Room inventory')
        if (new Set(ids).size !== ids.length) throw new Error('Duplicate Room launch command')
        const hash = createHash('sha256').update(JSON.stringify({ ...request, launchCommandIds: ids, ...(retained.length ? { retainedLaunchCommandIds: retained } : {}) })).digest('hex')
        const prior = this.db.prepare('SELECT * FROM room_ledger_purges WHERE room_id=?')
            .get(request.roomId) as { namespace: string; machine_id: string; command_id: string;
                request_hash: string; state: string; records: number } | undefined
        if (prior && (prior.namespace !== request.namespace || prior.machine_id !== request.machineId ||
            prior.command_id !== request.commandId || prior.request_hash !== hash))
            throw new Error('Room ledger purge identity changed')
        if (prior?.state === 'complete') return { roomId: request.roomId, commandId: request.commandId,
            state: 'complete' as const, records: prior.records }
        if (prior?.state === 'file_pending') return this.finishPurgeFile(request.roomId, request.commandId, prior.records)
        const rows = this.db.prepare('SELECT * FROM room_launches WHERE room_id=? ORDER BY command_id')
            .all(request.roomId) as Row[]
        if (rows.some(row => row.namespace !== request.namespace || row.machine_id !== request.machineId) ||
            JSON.stringify(rows.map(row => row.command_id)) !== JSON.stringify(ids))
            throw new Error('Runner Room launch inventory differs from Hub reservation inventory')
        if (!prior) this.db.prepare("INSERT INTO room_ledger_purges VALUES (?,?,?,?,?,'running',0)")
            .run(request.roomId, request.namespace, request.machineId, request.commandId, hash)
        for (const row of rows) {
            if (this.db.prepare('SELECT 1 FROM room_launch_failures WHERE room_id=? AND command_id=?')
                .get(row.room_id, row.command_id)) continue
            const initial = await this.inspectInitialFailure(map(row), async pid => {
                const { initialProcessGroupGone } = await import('./initialRoomLaunch')
                return initialProcessGroupGone(pid)
            })
            if (initial) continue
            if (row.state !== 'bound' || !row.receipt_json) {
                this.db.prepare("UPDATE room_ledger_purges SET state='unknown' WHERE room_id=?").run(request.roomId)
                return { roomId: request.roomId, commandId: request.commandId, state: 'unknown' as const, records: rows.length }
            }
            const record = map(row), receipt = record.receipt!
            // Explicit owner release retains the provider process, never calls
            // Stop and never manufactures a stopped receipt.
            if (retained.includes(row.command_id)) continue
            if (this.db.prepare("SELECT 1 FROM room_stops WHERE hapi_session_id=? AND state='stopped'")
                .get(receipt.hapiSessionId)) continue
            const digest = createHash('sha256').update(`${request.commandId}:${row.command_id}`).digest('hex')
            const operationId = `${digest.slice(0,8)}-${digest.slice(8,12)}-4${digest.slice(13,16)}-a${digest.slice(17,20)}-${digest.slice(20,32)}`
            const result = await this.stopOnce({ operationId, controlEpoch: 0,
                launch: { namespace: row.namespace, roomId: row.room_id, commandId: row.command_id,
                    memberId: row.member_id, launchNonce: row.launch_nonce, provider: row.provider,
                    workspace: row.workspace, machineId: row.machine_id, ...(record.resume ? { resume: record.resume } : {}) },
                hapiSessionId: receipt.hapiSessionId, nativeSessionKey: receipt.nativeSessionId,
                providerStoreFingerprint: receipt.providerStoreFingerprint,
                runnerGeneration: receipt.runnerGeneration }, stop)
            if (result.state !== 'stopped') {
                this.db.prepare("UPDATE room_ledger_purges SET state='unknown' WHERE room_id=?").run(request.roomId)
                return { roomId: request.roomId, commandId: request.commandId, state: 'unknown' as const, records: rows.length }
            }
        }
        // Clear only this stopped Room's managed API key. Native histories may remain.
        for (const row of rows.filter(row=>row.provider==='pi'&&!retained.includes(row.command_id))) {
            const dir=piRoomDirectory({namespace:row.namespace,roomId:row.room_id,memberId:row.member_id})
            await unlink(join(dir,'connection.json')).catch(error=>{if(error.code!=='ENOENT')throw error})
        }
        this.db.transaction(() => {
            this.db.exec('PRAGMA secure_delete=ON')
            for (const row of rows) {
                if (!row.receipt_json) continue
                const receipt = JSON.parse(row.receipt_json!) as RoomLaunchReceipt
                this.db.prepare('DELETE FROM room_stops WHERE hapi_session_id=?').run(receipt.hapiSessionId)
            }
            this.db.prepare('DELETE FROM room_launches WHERE room_id=?').run(request.roomId)
            this.db.prepare('DELETE FROM room_launch_failures WHERE room_id=?').run(request.roomId)
            this.db.prepare('DELETE FROM room_launch_reasons WHERE room_id=?').run(request.roomId)
            this.db.prepare('DELETE FROM room_initial_launch_failures WHERE room_id=?').run(request.roomId)
            this.db.prepare("UPDATE room_ledger_purges SET state='file_pending',records=? WHERE room_id=?")
                .run(rows.length, request.roomId)
        })()
        return this.finishPurgeFile(request.roomId, request.commandId, rows.length)
    }

    private finishPurgeFile(roomId: string, commandId: string, records: number) {
        // The room rows are already gone; a crash here must retry file cleanup,
        // never a process stop or provider operation.
        this.db.exec('VACUUM')
        const integrity = this.db.prepare('PRAGMA integrity_check').get() as Record<string, string>
        const freelist = this.db.prepare('PRAGMA freelist_count').get() as Record<string, number>
        if (Object.values(integrity)[0] !== 'ok' || Object.values(freelist)[0] !== 0)
            throw new Error('Runner ledger file compaction was not verified')
        const changed = this.db.prepare("UPDATE room_ledger_purges SET state='complete' WHERE room_id=? AND command_id=? AND state='file_pending'")
            .run(roomId, commandId)
        if (changed.changes !== 1) throw new Error('Runner ledger purge state changed during compaction')
        return { roomId, commandId, state: 'complete' as const, records }
    }

    /** A retry observes the old outcome; it never invokes dispatch twice. */
    async runOnce(request: RoomLaunchRequest,
        dispatch: () => Promise<RoomLaunchReceipt>): Promise<RoomLaunchRecord> {
        const claim = this.claim(request)
        if (!claim.inserted) return claim.record
        try {
            const receipt = await dispatch()
            if (!receipt.hapiSessionId || !receipt.nativeSessionId ||
                !/^[0-9a-f]{64}$/.test(receipt.providerStoreFingerprint) ||
                receipt.machineId !== request.machineId ||
                receipt.runnerGeneration !== request.runnerGeneration)
                throw new Error('Room launch receipt lacks exact native and HAPI identity')
            if (request.resume && (receipt.nativeSessionId !== request.resume.nativeSessionId || receipt.providerStoreFingerprint !== request.resume.providerStoreFingerprint))
                throw new Error('Room launch receipt differs from selected resume identity')
            this.db.prepare("UPDATE room_launches SET state='bound',receipt_json=? WHERE room_id=? AND command_id=? AND state='starting'")
                .run(JSON.stringify(receipt), request.roomId, request.commandId)
        } catch {
            this.db.prepare("UPDATE room_launches SET state='unknown_attempt' WHERE room_id=? AND command_id=? AND state='starting'")
                .run(request.roomId, request.commandId)
        }
        return this.get(request.roomId, request.commandId)!
    }
}

export function newRunnerGeneration(): string { return randomUUID() }
