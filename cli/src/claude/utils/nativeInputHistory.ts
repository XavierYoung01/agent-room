import { getSessionMessages } from '@anthropic-ai/claude-agent-sdk'
import { matchClaudeInputReceipts, type ClaudeInputReceiptCandidate } from '@hapi/protocol/claudeInputReceipts'

type ReadHistory = (nativeSessionKey: string, options: { dir: string }) => Promise<readonly unknown[]>

/** A started command schedules an evidence check, not a receipt. The official
 * SDK history reader exposes a folded input only after its native commit. Read
 * only for known UUIDs, with bounded flush retries rather than continuous polls. */
export class ClaudeInputHistoryObserver {
    private requested = new Set<string>()
    private running: Promise<void> | null = null
    private closed = false
    private delay: { timer: ReturnType<typeof setTimeout>; resolve: () => void } | null = null

    constructor(
        private readonly identity: () => string | null,
        private readonly workspace: string,
        private readonly candidates: () => ClaudeInputReceiptCandidate[],
        private readonly confirmed: (nativeUuid: string) => void,
        private readonly readHistory: ReadHistory = getSessionMessages
    ) {}

    observe(value: { type: string; [key: string]: unknown }): void {
        if (this.closed || value.type !== 'command_lifecycle' || value.state !== 'started'
            || value.session_id !== this.identity() || value.parent_tool_use_id != null
            || typeof value.command_uuid !== 'string') return
        const uuid = value.command_uuid
        if (!this.candidates().some(candidate => candidate.nativeUuid === uuid)) return
        this.requested.add(uuid)
        if (this.running) return
        const running = this.check().catch(() => {}).finally(() => {
            if (this.running === running) this.running = null
        })
        this.running = running
    }

    async flush(): Promise<void> { await this.running }

    close(): void {
        this.closed = true
        this.requested.clear()
        if (this.delay) {
            clearTimeout(this.delay.timer)
            this.delay.resolve()
            this.delay = null
        }
    }

    private async check(): Promise<void> {
        // Coalesce synchronous started frames for a batch into one history read.
        await Promise.resolve()
        const nativeSessionKey = this.identity()
        if (!nativeSessionKey) return
        for (const wait of [0, 250, 1000]) {
            if (wait) await new Promise<void>(resolve => {
                this.delay = { timer: setTimeout(() => { this.delay = null; resolve() }, wait), resolve }
            })
            if (this.closed || this.identity() !== nativeSessionKey) return
            const candidates = this.candidates().filter(candidate => candidate.nativeUuid && this.requested.has(candidate.nativeUuid))
            if (!candidates.length) { this.requested.clear(); return }
            let history: readonly unknown[]
            try { history = await this.readHistory(nativeSessionKey, { dir: this.workspace }) }
            catch { continue }
            if (this.closed || this.identity() !== nativeSessionKey) return
            const current = this.candidates()
            for (const receipt of matchClaudeInputReceipts(history, nativeSessionKey, candidates)) {
                // A cancellation/control change can occur while the disk read is
                // pending. Only the still-identical in-flight batch may settle.
                const before = candidates.find(candidate => candidate.id === receipt.id)!
                if (!current.some(candidate => candidate.id === before.id && candidate.text === before.text
                    && candidate.nativeUuid === receipt.nativeUuid)) continue
                this.requested.delete(receipt.nativeUuid)
                this.confirmed(receipt.nativeUuid)
            }
            if (!this.requested.size) return
        }
        this.requested.clear()
    }
}
