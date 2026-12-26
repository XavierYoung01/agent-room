import { getSessionInfo, getSessionMessages, importSessionToStore, type SessionStore, type SessionStoreEntry } from '@anthropic-ai/claude-agent-sdk'
import { matchClaudeInputReceipts } from '@hapi/protocol/claudeInputReceipts'
import type { Database } from 'bun:sqlite'
import { createHash } from 'node:crypto'
import { readFile, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { decodeMessageContent } from '../store/contentCodec'

type Binding = {
    roomId: string; namespace: string; memberId: string; sessionId: string
    nativeSessionKey: string; fingerprint: string; workspace: string
    credentialId: string; epoch: number; currentMemberEpoch: number; machineId: string; credentialCreatedAt: number; revokedAt: number | null
}
export type ClaudeReceiptCandidate = {
    id: string; localId: string; text: string; createdAt: number; contentHash: string
    binding: Binding; eventId: string | null
}
export type ClaudeReceiptTarget = {
    sessionId: string; nativeSessionKey: string; fingerprint: string; workspace: string
    nativeBootId: string | null; machineBootId: string | null; machineHome: string
    currentMemberEpoch: number; machineId: string; currentEnrollmentKey: string | null
    candidates: ClaudeReceiptCandidate[]
}
export type ClaudeReceiptChange = {
    namespace: string; roomId: string; sessionId: string; localIds: string[]; invokedAt: number
}
const hash = (text: string) => createHash('sha256').update(text).digest('hex')
const object = (v: unknown): Record<string, any> | null =>
    v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, any> : null

/** Trusted local evidence recovery, independent of the lifetime of a CLI socket.
 * The original enrollment era is checked even when that credential was since
 * revoked. Revocation cannot erase an already committed historical receipt. */
export class ClaudeInputReceiptStore {
    constructor(private readonly db: Database) {}

    targets(): ClaudeReceiptTarget[] {
        const bindings = this.db.prepare(`SELECT room.id roomId,room.namespace,m.id memberId,m.session_id sessionId,
            r.native_session_key nativeSessionKey,r.provider_store_fingerprint fingerprint,r.workspace,
            r.enrollment_credential_id credentialId,r.enrollment_epoch epoch,m.control_epoch currentMemberEpoch,m.machine_id machineId,
            c.created_at credentialCreatedAt,c.revoked_at revokedAt,s.metadata,machine.metadata machineMetadata
            FROM room_native_task_reservations r
            JOIN room_members m ON m.id=r.member_id AND m.room_id=r.room_id
            JOIN room_rooms room ON room.id=r.room_id
            JOIN sessions s ON s.id=r.hapi_session_id AND s.id=m.session_id AND s.namespace=room.namespace
            JOIN machines machine ON machine.id=m.machine_id AND machine.namespace=room.namespace
            JOIN room_worker_credentials c ON c.id=r.enrollment_credential_id AND c.member_id=m.id AND c.room_id=room.id
            WHERE room.lifecycle_state='active' AND m.execution_backend='native-hapi'
            AND m.provider='claude' AND r.provider='claude' AND r.state IN ('active','completed')
            AND m.machine_id=r.machine_id AND s.machine_id=m.machine_id
            AND EXISTS (SELECT 1 FROM messages q WHERE q.session_id=s.id AND q.local_id IS NOT NULL AND q.invoked_at IS NULL)`)
            .all() as Array<Binding & { metadata: string; machineMetadata: string }>
        const targets = new Map<string, ClaudeReceiptTarget>()
        const sessionInputs = new Map<string, { bodyCounts: Map<string, number>; decoded: Array<{
            row: { id: string; local_id: string; content: string | Uint8Array; created_at: number; invoked_at: number | null };
            content: Record<string, any> | null; body: Record<string, any> | null; text: string | null
        }> }>()
        for (const b of bindings) {
            let metadata: Record<string, any> | null
            try { metadata = object(JSON.parse(b.metadata)) } catch { continue }
            let machine: Record<string, any> | null
            try { machine = object(JSON.parse(b.machineMetadata)) } catch { continue }
            if (metadata?.startedBy !== 'runner' || metadata.claudeSessionId !== b.nativeSessionKey
                || metadata.claudeStoreFingerprint !== b.fingerprint
                || metadata.claudeNativeIdentitySource !== 'sdk-session-start'
                || !machine
                || typeof machine.homeDir !== 'string') continue
            let inputs = sessionInputs.get(b.sessionId)
            if (!inputs) {
                const rows = this.db.prepare(`SELECT id,local_id,content,created_at,invoked_at FROM messages
                    WHERE session_id=? AND local_id IS NOT NULL ORDER BY seq`).all(b.sessionId) as Array<{
                        id: string; local_id: string; content: string | Uint8Array; created_at: number; invoked_at: number | null
                    }>
                const bodyCounts = new Map<string, number>()
                const decoded = rows.map(row => {
                    const content = object(decodeMessageContent(row.content)), body = object(content?.content)
                    const text = content?.role === 'user' && body?.type === 'text' && typeof body.text === 'string' ? body.text : null
                    if (text) bodyCounts.set(text, (bodyCounts.get(text) ?? 0) + 1)
                    return { row, content, body, text }
                })
                inputs = { bodyCounts, decoded }; sessionInputs.set(b.sessionId, inputs)
            }
            const { bodyCounts, decoded } = inputs
            const active = this.db.prepare(`SELECT command_id,enrollment_credential_id,runner_generation,enrollment_epoch
                FROM room_native_task_reservations WHERE room_id=? AND member_id=? AND hapi_session_id=?
                AND state='active' AND enrollment_epoch=? ORDER BY updated_at DESC LIMIT 1`)
                .get(b.roomId,b.memberId,b.sessionId,b.currentMemberEpoch) as Record<string, unknown> | undefined
            const currentEnrollmentKey = active ? JSON.stringify(active) : null
            const key = [b.sessionId,b.nativeSessionKey,b.fingerprint,b.workspace].join('\0')
            const target: ClaudeReceiptTarget = targets.get(key) ?? { sessionId: b.sessionId, nativeSessionKey: b.nativeSessionKey,
                fingerprint: b.fingerprint, workspace: b.workspace, nativeBootId: metadata.nativeBootId ?? null,
                machineBootId: machine.nativeBootId ?? null,
                machineHome: machine.homeDir, currentMemberEpoch: b.currentMemberEpoch, machineId: b.machineId,
                currentEnrollmentKey, candidates: [] }
            for (const { row, content, body, text } of decoded) {
                if (row.invoked_at !== null || !text || bodyCounts.get(text) !== 1
                    || content?.meta?.nativeRoomCredentialId !== b.credentialId
                    || (body?.attachments?.length ?? 0) !== 0
                    || row.created_at < b.credentialCreatedAt || (b.revokedAt !== null && row.created_at >= b.revokedAt)) continue
                const delivery = this.db.prepare(`SELECT event_id eventId FROM room_deliveries
                    WHERE id=? AND room_id=? AND member_id=? AND session_id=? AND control_epoch=?
                    AND state IN ('sending','accepted','unknown')`)
                    .get(row.local_id,b.roomId,b.memberId,b.sessionId,b.epoch) as { eventId: string } | undefined
                if (!delivery && this.db.prepare('SELECT 1 FROM room_deliveries WHERE id=?').get(row.local_id)) continue
                target.candidates.push({ id: row.id, localId: row.local_id, text, createdAt: row.created_at,
                    contentHash: hash(JSON.stringify(content)), binding: b, eventId: delivery?.eventId ?? null })
            }
            if (target.candidates.length) targets.set(key, target)
        }
        return [...targets.values()]
    }

    /** The caller must supply only official, committed SDK history read from
     * the independently verified local store. No raw queue or model output. */
    confirm(target: ClaudeReceiptTarget, history: readonly unknown[], observedAt = Date.now()): ClaudeReceiptChange[] {
        return this.db.transaction(() => {
            // Re-read every identity and input after the asynchronous disk read.
            const current = this.targets().find(t => t.sessionId === target.sessionId
                && t.nativeSessionKey === target.nativeSessionKey && t.fingerprint === target.fingerprint && t.workspace === target.workspace
                && t.nativeBootId === target.nativeBootId && t.machineBootId === target.machineBootId && t.machineHome === target.machineHome
                && t.currentMemberEpoch === target.currentMemberEpoch && t.machineId === target.machineId
                && t.currentEnrollmentKey === target.currentEnrollmentKey)
            if (!current) return []
            const candidates = current.candidates.filter(c => target.candidates.some(old => old.id === c.id
                && old.localId === c.localId && old.contentHash === c.contentHash
                && old.binding.credentialId === c.binding.credentialId && old.binding.epoch === c.binding.epoch))
            const matches = candidates.flatMap(candidate => {
                // A direct owner prompt can repeat text from before adoption,
                // outside HAPI history. Unlike a Room body with its event UUID,
                // it needs the original native commit time as well as its body.
                const eligible = history.filter(value => {
                    const receivedAt = object(value)?.nativeInputReceiptAt
                    if (receivedAt === undefined) return candidate.eventId !== null
                    return typeof receivedAt === 'number' && Number.isFinite(receivedAt)
                        && receivedAt >= candidate.createdAt && receivedAt >= candidate.binding.credentialCreatedAt
                        && receivedAt <= observedAt
                        && (candidate.binding.revokedAt === null || receivedAt < candidate.binding.revokedAt)
                })
                return matchClaudeInputReceipts(eligible,target.nativeSessionKey,[candidate]).map(receipt => ({
                    ...receipt, receivedAt: object(eligible.find(value => object(value)?.uuid === receipt.nativeUuid))?.nativeInputReceiptAt as number | undefined
                }))
            })
            const changes = new Map<string, ClaudeReceiptChange>()
            for (const receipt of matches) {
                const candidate = candidates.find(c => c.id === receipt.id)!, b = candidate.binding
                const at = Math.max(candidate.createdAt, receipt.receivedAt ?? observedAt)
                const updated = this.db.prepare(`UPDATE messages SET invoked_at=?,delivery_state='queued'
                    WHERE id=? AND session_id=? AND local_id=? AND invoked_at IS NULL`)
                    .run(at,candidate.id,b.sessionId,candidate.localId).changes
                if (!updated) continue
                if (candidate.eventId) this.db.prepare(`INSERT OR IGNORE INTO room_message_readers
                    (room_id,event_id,member_id,session_id,native_session_key,control_epoch,source,read_at)
                    SELECT ?,?,?,?,?,?,'native-input',? WHERE EXISTS
                    (SELECT 1 FROM room_events WHERE id=? AND room_id=? AND actor_id!=?
                        AND kind IN ('message','reminder_received'))`)
                    .run(b.roomId,candidate.eventId,b.memberId,b.sessionId,b.nativeSessionKey,b.epoch,at,
                        candidate.eventId,b.roomId,b.memberId)
                const key = [b.roomId,b.namespace,b.sessionId,at].join(':')
                const change = changes.get(key) ?? { namespace: b.namespace, roomId: b.roomId,
                    sessionId: b.sessionId, localIds: [], invokedAt: at }
                change.localIds.push(candidate.localId); changes.set(key,change)
            }
            return [...changes.values()]
        })()
    }
}

/** Add internally verified commit times to canonical SDK messages. Raw
 * attachment/queue records alone never become receipts or bypass SDK parsing. */
export function withClaudeInputReceiptTimes(history: readonly unknown[], entries: readonly SessionStoreEntry[], nativeSessionKey: string): unknown[] {
    const text = (value: unknown): string | null => {
        if (typeof value === 'string') return value
        if (!Array.isArray(value) || !value.length) return null
        return value.every(part => object(part)?.type === 'text' && typeof object(part)?.text === 'string')
            ? value.map(part => object(part)!.text).join('') : null
    }
    const timestamp = (value: unknown): number | null => {
        const at = typeof value === 'string' ? Date.parse(value) : NaN
        return Number.isFinite(at) && at > 0 ? at : null
    }
    const commits = new Map<string, Array<{ body: string; at: number }>>()
    const add = (uuid: string, body: string, at: number) => {
        const list = commits.get(uuid) ?? []; list.push({ body, at }); commits.set(uuid,list)
    }
    const main = entries.filter(row => row.sessionId === nativeSessionKey && row.isSidechain !== true
        && row.parent_tool_use_id == null && row.parent_agent_id == null)
    const removals = new Map<string, SessionStoreEntry[]>()
    for (const row of main) {
        if (row.type !== 'queue-operation' || row.operation !== 'remove' || row.reason !== 'absorbed_mid_turn'
            || typeof row.commandUuid !== 'string' || typeof row.deliveryId !== 'string') continue
        const key = row.commandUuid + '\0' + row.deliveryId
        const list = removals.get(key) ?? []; list.push(row); removals.set(key,list)
    }
    for (const row of main) {
        const message = object(row.message), at = timestamp(row.timestamp)
        if (row.type === 'user' && typeof row.uuid === 'string' && message?.role === 'user'
            && row.isMeta !== true && at !== null) {
            const body = text(message.content)
            if (body !== null) add(row.uuid,body,at)
        }
        const attachment = object(row.attachment)
        if (row.type !== 'attachment' || attachment?.type !== 'queued_command' || typeof attachment.source_uuid !== 'string'
            || typeof attachment.delivery_id !== 'string' || typeof attachment.prompt !== 'string' || at === null) continue
        for (const removed of removals.get(attachment.source_uuid + '\0' + attachment.delivery_id) ?? []) {
            const committedAt = timestamp(removed.timestamp)
            if (removed.type === 'queue-operation' && removed.operation === 'remove' && removed.reason === 'absorbed_mid_turn'
                && removed.commandUuid === attachment.source_uuid && removed.deliveryId === attachment.delivery_id
                && removed.content === attachment.prompt && committedAt !== null && committedAt >= at)
                add(attachment.source_uuid,attachment.prompt,committedAt)
        }
    }
    return history.map(value => {
        const row = object(value), message = object(row?.message), body = text(message?.content)
        if (!row) return value
        const { nativeInputReceiptAt: _untrusted, ...canonical } = row
        if (row.type !== 'user' || row.session_id !== nativeSessionKey || row.parent_tool_use_id !== null
            || typeof row.uuid !== 'string' || body === null) return canonical
        const times = new Set((commits.get(row.uuid) ?? []).filter(commit => commit.body === body).map(commit => commit.at))
        return times.size === 1 ? { ...canonical, nativeInputReceiptAt: [...times][0] } : canonical
    })
}

type HistoryReader = (target: ClaudeReceiptTarget) => Promise<readonly unknown[] | null>
export type LocalClaudeHistoryOptions = { dataDir: string; listenPort: number; cliApiToken: string }

/** Prove the registered machine belongs to this local Hub without relying on
 * a current process or boot: a receipt can predate either. These are the only
 * application-owned registration locations, never paths supplied by metadata. */
export async function hasLocalRunnerRegistration(machineId: string, options: LocalClaudeHistoryOptions): Promise<boolean> {
    if (!machineId || !options.cliApiToken.trim() || !Number.isInteger(options.listenPort)
        || options.listenPort < 1 || options.listenPort > 65535) return false
    let dataDir: string
    try { dataDir = await realpath(options.dataDir) } catch { return false }
    const tokenHash = hash(options.cliApiToken.trim())
    let found = false
    for (const dir of new Set([dataDir, join(dirname(dataDir),'native-runner')])) {
        let appliesToTarget = false
        try {
            const [settings, state] = await Promise.all([
                readFile(join(dir,'settings.json'),'utf8').then(value => object(JSON.parse(value))),
                readFile(join(dir,'runner.state.json'),'utf8').then(value => object(JSON.parse(value)))
            ])
            // Multiple local Runners can register different machine IDs with
            // the same Hub. Only this target's complete registration grants
            // authority; a conflicting registration for it fails closed.
            if (settings?.machineId !== machineId && state?.startedWithMachineId !== machineId) continue
            appliesToTarget = true
            if (settings?.machineId !== machineId || state?.startedWithMachineId !== machineId
                || state.startedWithCliApiTokenHash !== tokenHash
                || typeof state.startedWithApiUrl !== 'string') return false
            const api = new URL(state.startedWithApiUrl)
            const port = Number(api.port || (api.protocol === 'https:' ? 443 : 80))
            if (!['http:','https:'].includes(api.protocol) || !['127.0.0.1','[::1]','localhost'].includes(api.hostname)
                || port !== options.listenPort || api.username || api.password || api.pathname !== '/' || api.search || api.hash) return false
            found = true
        } catch {
            if (appliesToTarget) return false
            // Missing, unreadable or invalid registration is no proof.
        }
    }
    return found
}
/** No model query, session mutation or replay. A foreign machine/store cannot
 * be inferred from a matching session name or workspace. */
export async function readLocalClaudeInputHistory(target: ClaudeReceiptTarget, options: LocalClaudeHistoryOptions): Promise<readonly unknown[] | null> {
    if (!await hasLocalRunnerRegistration(target.machineId,options)
        || await realpath(homedir()) !== await realpath(target.machineHome)) return null
    const fingerprint = async () => hash(await realpath(process.env.CLAUDE_CONFIG_DIR || join(homedir(),'.claude')))
    if (await fingerprint() !== target.fingerprint) return null
    const workspace = await realpath(target.workspace)
    if (workspace !== target.workspace) return null
    const info = await getSessionInfo(target.nativeSessionKey,{dir:workspace})
    if (!info || info.sessionId !== target.nativeSessionKey || !info.cwd || await realpath(info.cwd) !== workspace) return null
    const entries: SessionStoreEntry[] = []
    let projectKey: string | null = null
    const memory: SessionStore = {
        append: async (key, batch) => {
            if (key.sessionId !== target.nativeSessionKey || key.subpath !== undefined
                || (projectKey !== null && key.projectKey !== projectKey)) throw new Error('Native history import changed identity')
            projectKey = key.projectKey
            entries.push(...batch)
        },
        load: async key => key.sessionId === target.nativeSessionKey && key.subpath === undefined
            && key.projectKey === projectKey ? entries : null
    }
    // The official importer reads the local transcript; our append destination
    // exists only in RAM. No native history write, provider request or replay.
    await importSessionToStore(target.nativeSessionKey,memory,{dir:workspace,includeSubagents:false})
    const history = await getSessionMessages(target.nativeSessionKey,{dir:workspace,sessionStore:memory})
    return await fingerprint() === target.fingerprint && await hasLocalRunnerRegistration(target.machineId,options)
        ? withClaudeInputReceiptTimes(history,entries,target.nativeSessionKey) : null
}

export class ClaudeInputReceiptReconciler {
    private running = false
    private attempts = new Map<string, { signature: string; retryAt: number; count: number }>()
    constructor(private readonly store: ClaudeInputReceiptStore,
        private readonly changed: (change: ClaudeReceiptChange) => void,
        private readonly readHistory: HistoryReader,
        private readonly now: () => number = Date.now) {}
    async sweep(): Promise<void> {
        if (this.running) return
        this.running = true
        try {
            const targets = this.store.targets(), active = new Set<string>()
            for (const target of targets) {
                const key = [target.sessionId,target.nativeSessionKey,target.fingerprint].join(':'); active.add(key)
                const signature = hash(target.candidates.map(c => c.id + ':' + c.contentHash).sort().join('\n'))
                const previous = this.attempts.get(key)
                if (previous?.signature === signature && previous.retryAt > this.now()) continue
                const count = previous?.signature === signature ? previous.count + 1 : 0
                this.attempts.set(key,{signature,count,retryAt:this.now()+Math.min(60_000,5_000*2**Math.min(count,4))})
                try {
                    const history = await this.readHistory(target)
                    if (history) for (const change of this.store.confirm(target,history,this.now())) this.changed(change)
                } catch (error) {
                    // Disk/privacy/SDK failures retain the unknown receipt and
                    // retry later. No model request, restart or queue mutation.
                    console.error('[native-input-receipt]',target.sessionId,error instanceof Error ? error.message : 'Native history unavailable')
                }
            }
            for (const key of this.attempts.keys()) if (!active.has(key)) this.attempts.delete(key)
        } finally { this.running = false }
    }
}
