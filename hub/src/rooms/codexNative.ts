import { resolve } from 'node:path'
import type { RoomDelivery } from '@hapi/protocol/rooms'
import type { RoomStore } from './store'
import type { NativeDeliveryResult } from './dispatcher'
import { CodexAppServerClient, CodexAppServerNotSentError, CodexAppServerRejectedError, type CodexNotification } from './codexAppServer'
import { webTerminalHasRemoteCodex } from './webTerminalInventory'

type ThreadItem = { type: string; clientId?: string | null; content?: Array<{ type: string; text?: string }> }
type ThreadTurn = { id: string; status: string; items: ThreadItem[] }
type Thread = { id: string; cwd: string; cliVersion?: string; status?: { type: string; activeFlags?: string[] }; turns?: ThreadTurn[] }
type ReadResult = { thread: Thread }

export function codexThreadMatchesEnrollment(thread: Thread, code: string, cwd: string): boolean {
    if (resolve(thread.cwd) !== resolve(cwd)) return false
    const first = thread.turns?.[0]?.items.find(item => item.type === 'userMessage')
    return first?.content?.length === 1 && first.content[0]?.type === 'text' && first.content[0]?.text?.trim() === code
}

export function codexSubmissionProof(thread: Thread, clientMessageId: string, text: string): { turnId: string } | null {
    const matches = (thread.turns ?? []).flatMap(turn => turn.items
        .filter(item => item.type === 'userMessage' && item.clientId === clientMessageId &&
            item.content?.length === 1 && item.content[0]?.type === 'text' && item.content[0]?.text === text)
        .map(() => turn.id))
    return matches.length === 1 ? { turnId: matches[0]! } : null
}

function nativeState(status: Thread['status']): 'running' | 'idle' | 'waiting_user' | 'waiting_approval' | 'offline' {
    if (!status || status.type === 'notLoaded' || status.type === 'systemError') return 'offline'
    if (status.type === 'idle') return 'idle'
    if (status.activeFlags?.includes('waitingOnApproval')) return 'waiting_approval'
    if (status.activeFlags?.includes('waitingOnUserInput')) return 'waiting_user'
    return 'running'
}

export class CodexNativeRoomChannel {
    readonly client: CodexAppServerClient
    availabilityError: string | null = null
    private everConnected = false
    private sweeping = false
    constructor(private readonly store: RoomStore, socketPath: string,
        private readonly notify: (roomId: string, namespace: string) => void = () => {},
        private readonly wakeDeliveries: () => void = () => {}, client?: CodexAppServerClient,
        private readonly hasRemote: typeof webTerminalHasRemoteCodex = webTerminalHasRemoteCodex,
        readonly codexBinaryPath?: string) {
        this.client = client ?? new CodexAppServerClient(socketPath)
        this.client.onNotification(event => this.observe(event))
    }

    async start(): Promise<void> {
        if (this.everConnected || this.client.connected) return
        try {
            await this.client.connect()
            this.everConnected = true
            this.availabilityError = null
            for (const binding of this.store.codexBindings().filter(item => item.socketPath === this.client.socketPath)) {
                try {
                    if (!binding.machineId?.startsWith('web-terminal:') ||
                        !(await this.hasRemote(binding.machineId.slice('web-terminal:'.length), binding.socketPath))) {
                        throw new Error('Bound Codex remote TUI is not running in Web Terminal')
                    }
                    const result = await this.client.request<ReadResult>('thread/resume', { threadId: binding.threadId })
                    const state = nativeState(result.thread.status)
                    if (state === 'offline') {
                        const changed = this.store.markCodexThreadOffline(binding.threadId)
                        for (const row of changed) this.notify(row.roomId, row.namespace)
                        if (changed.length) this.wakeDeliveries()
                    } else if (this.store.setCodexNativeState(binding.threadId, this.client.generation, state)) {
                        this.notify(binding.roomId, this.namespaceFor(binding.roomId))
                    }
                } catch {
                    const changed = this.store.markCodexThreadOffline(binding.threadId)
                    for (const row of changed) this.notify(row.roomId, row.namespace)
                    if (changed.length) this.wakeDeliveries()
                }
            }
            await this.reconcileUnknown()
        } catch {
            this.availabilityError = await this.versionDiagnostic() ?? 'Codex App Server is unavailable; inspect its independent launchd job.'
            const changed = this.store.markCodexServerOffline(this.client.socketPath)
            for (const row of changed) this.notify(row.roomId, row.namespace)
            if (changed.length) this.wakeDeliveries()
        }
    }

    private namespaceFor(roomId: string): string {
        return this.store.codexRoomNamespace(roomId)
    }

    private async versionDiagnostic(): Promise<string | null> {
        if (!this.codexBinaryPath) return null
        try {
            const child = Bun.spawn([this.codexBinaryPath, '--version'], { stdout: 'pipe', stderr: 'ignore' })
            const timer = setTimeout(() => child.kill(), 2_000)
            try {
                const [output, exitCode] = await Promise.all([new Response(child.stdout).text(), child.exited])
                if (exitCode === 0 && output.trim() === 'codex-cli 0.157.0') return null
                return `App Server version mismatch: expected codex-cli 0.157.0 at ${this.codexBinaryPath}; found ${exitCode === 0 ? output.trim() : 'unavailable'}.`
            } finally { clearTimeout(timer) }
        } catch {
            return `App Server version mismatch: pinned codex-cli 0.157.0 binary is unavailable at ${this.codexBinaryPath}.`
        }
    }

    async sweepRemoteTerminals(): Promise<void> {
        if (this.sweeping || !this.client.connected) return
        this.sweeping = true
        try {
            for (const binding of this.store.codexBindings()) {
                if (binding.socketPath !== this.client.socketPath || binding.state === 'offline') continue
                let running = false
                if (binding.machineId?.startsWith('web-terminal:')) {
                    try { running = await this.hasRemote(binding.machineId.slice('web-terminal:'.length), binding.socketPath) }
                    catch { continue } // A failed probe is not proof that the TUI exited.
                }
                if (running) continue
                const changed = this.store.markCodexThreadOffline(binding.threadId)
                for (const row of changed) this.notify(row.roomId, row.namespace)
                if (changed.length) this.wakeDeliveries()
            }
        } finally { this.sweeping = false }
    }

    private observe(event: CodexNotification): void {
        if (event.method === 'agentroom/disconnected') {
            this.availabilityError = 'Codex App Server disconnected; inspect its independent launchd job.'
            void this.versionDiagnostic().then(diagnostic => { if (diagnostic) this.availabilityError = diagnostic })
            const changed = this.store.markCodexServerOffline(this.client.socketPath)
            for (const row of changed) this.notify(row.roomId, row.namespace)
            if (changed.length) this.wakeDeliveries()
            return
        }
        if (!event.generation || !this.client.connected || event.generation !== this.client.generation) return
        const threadId = typeof event.params.threadId === 'string' ? event.params.threadId : null
        if (threadId && (event.method === 'turn/started' || event.method === 'turn/completed')) {
            const turn = event.params.turn as Record<string, unknown> | undefined
            const turnId = turn && typeof turn.id === 'string' ? turn.id : null
            if (turn && turnId) {
                if (event.method === 'turn/started') this.store.beginCodexReachTurn(threadId, event.generation, turnId)
                else {
                    const error = turn.error as Record<string, unknown> | null | undefined
                    const code = error?.codexErrorInfo
                    const outcome = turn.status === 'completed' ? 'success'
                        : turn.status === 'failed' && (code === 'rateLimitExceeded' || code === 'usageLimitExceeded')
                            ? 'rate_limit' : 'other_failure'
                    if (this.store.finishCodexReachTurn(threadId, event.generation, turnId, outcome)) {
                        const binding = this.store.codexBindings().find(item => item.threadId === threadId && item.socketPath === this.client.socketPath)
                        if (binding) { this.notify(binding.roomId, this.namespaceFor(binding.roomId)); this.wakeDeliveries() }
                    }
                }
            }
        }
        if (event.method === 'thread/status/changed' && threadId) {
            const binding = this.store.codexBindings().find(item => item.threadId === threadId && item.socketPath === this.client.socketPath)
            if (binding) {
                const state = nativeState(event.params.status as Thread['status'])
                if (state === 'offline') {
                    const changed = this.store.markCodexThreadOffline(threadId)
                    for (const row of changed) this.notify(row.roomId, row.namespace)
                    if (changed.length) this.wakeDeliveries()
                } else if (this.store.setCodexNativeState(threadId, event.generation, state)) {
                    this.notify(binding.roomId, this.namespaceFor(binding.roomId))
                }
            }
        }
        if (event.method === 'item/tool/requestUserInput' && threadId && event.requestId !== undefined) {
            const questions = Array.isArray(event.params.questions) ? event.params.questions as Array<Record<string, unknown>> : []
            const first = questions[0]
            if (!first || typeof first.id !== 'string' || typeof first.question !== 'string' ||
                typeof event.params.turnId !== 'string' || typeof event.params.itemId !== 'string') return
            const rawOptions = Array.isArray(first.options) ? first.options as Array<Record<string, unknown>> : []
            const optionDetails = rawOptions.map(option => ({ label: option.label, description: option.description }))
            if (optionDetails.some(option => typeof option.label !== 'string' || option.label.length > 500 ||
                (option.description !== undefined && typeof option.description !== 'string') ||
                (typeof option.description === 'string' && option.description.length > 2_000))) return
            const details = optionDetails.map(option => ({ label: option.label as string, description: typeof option.description === 'string' ? option.description : null }))
            const options = details.map(option => option.label)
            if (first.question.length > 4_000 || questions.length > 5) return
            const registered = this.store.registerCodexQuestion({ threadId, turnId: event.params.turnId, itemId: event.params.itemId,
                questionId: first.id, connectionRequestId: String(event.requestId), generation: event.generation,
                question: first.question, options, isBlocking: event.params.isBlocking === true,
                isSecret: first.isSecret === true, isOther: first.isOther === true || questions.length !== 1,
                optionDetails: details })
            if (registered?.inserted) { this.notify(registered.roomId, registered.namespace); this.wakeDeliveries() }
        }
        if (event.method === 'serverRequest/resolved' && threadId && event.params.requestId !== undefined) {
            const result = this.store.resolveCodexQuestion(event.generation, threadId, String(event.params.requestId))
            if (result) this.notify(result.roomId, result.namespace)
            this.store.resolveCodexApprovalFallback(event.generation, threadId, String(event.params.requestId))
        }
        const approvalKind = event.method === 'item/commandExecution/requestApproval' ? 'command_approval'
            : event.method === 'item/fileChange/requestApproval' ? 'file_approval'
                : event.method === 'item/permissions/requestApproval' ? 'permissions_approval' : null
        if (approvalKind && threadId && event.requestId !== undefined &&
            typeof event.params.turnId === 'string' && typeof event.params.itemId === 'string') {
            // 0.157 omits exact available decisions, and file changes omit the
            // full diff. Record a private detail, never fabricate an approval.
            const registered = this.store.registerCodexApprovalFallback({ threadId, turnId: event.params.turnId,
                itemId: event.params.itemId, connectionRequestId: String(event.requestId), generation: event.generation,
                kind: approvalKind, detail: { method: event.method, params: event.params } })
            if (registered?.inserted) this.notify(registered.roomId, registered.namespace)
        }
        // Standalone TUI, payment and model-switch dialogs remain terminal-only.
        // A typed turn outcome is scoped to an enrolled App Server thread, never an account.
    }

    async findEnrollmentThread(code: string, cwd: string): Promise<string> {
        await this.client.connect()
        const matches: string[] = []
        const wrongVersions = new Set<string>()
        let cursor: string | null = null
        let examined = 0
        do {
            const page: { data: string[]; nextCursor?: string | null } = await this.client.request('thread/loaded/list', { cursor, limit: 100 })
            for (const threadId of page.data) {
                if (++examined > 200) throw new Error('Too many loaded Codex threads; enrollment is ambiguous')
                // Codex also lists ephemeral helper threads, whose history
                // cannot be read with includeTurns. They cannot prove enrollment.
                const read = await this.client.request<ReadResult>('thread/read', { threadId, includeTurns: true }).catch(() => null)
                if (!read) continue
                if (codexThreadMatchesEnrollment(read.thread, code, cwd)) {
                    if (read.thread.cliVersion === '0.157.0') matches.push(threadId)
                    else wrongVersions.add(read.thread.cliVersion ?? 'unknown')
                }
            }
            cursor = page.nextCursor ?? null
        } while (cursor)
        if (matches.length !== 1) throw new Error(matches.length ? 'Enrollment code matched multiple Codex threads' : wrongVersions.size
            ? `App Server version mismatch: remote TUI uses ${[...wrongVersions].join(', ')}; start codex --remote with the pinned 0.157.0 binary shown in Room.`
            : 'No completed first turn with this enrollment code and cwd was found')
        return matches[0]!
    }

    async verifyResumeTurn(threadId: string, code: string, cwd: string): Promise<void> {
        const read = await this.client.request<ReadResult>('thread/read', { threadId, includeTurns: true })
        if (read.thread.id !== threadId || read.thread.cliVersion !== '0.157.0' || resolve(read.thread.cwd) !== resolve(cwd)) {
            throw new Error('Codex resume thread, version, or directory changed')
        }
        const matches = (read.thread.turns ?? []).flatMap(turn => turn.items
            .filter(item => item.type === 'userMessage' && item.content?.length === 1 && item.content[0]?.type === 'text' && item.content[0]?.text?.trim() === code))
        if (matches.length !== 1) throw new Error('The resumed TUI has not submitted the one-time code exactly once')
    }

    async subscribe(threadId: string, roomId: string): Promise<void> {
        try {
            const result = await this.client.request<ReadResult>('thread/resume', { threadId })
            if (result.thread.id !== threadId) throw new Error('Codex thread identity changed during subscription')
            const state = nativeState(result.thread.status)
            if (state === 'offline') throw new Error('Codex thread is not loaded; resume the remote TUI before subscribing')
            if (!this.store.setCodexNativeState(threadId, this.client.generation, state)) throw new Error('Codex binding changed during subscription')
            this.notify(roomId, this.namespaceFor(roomId))
        } catch (error) {
            const changed = this.store.markCodexThreadOffline(threadId)
            for (const row of changed) this.notify(row.roomId, row.namespace)
            if (changed.length) this.wakeDeliveries()
            throw error
        }
    }

    submitAnswer(claim: { requestId: string | number; generation: string; threadId: string; answer: string; questionId: string }): void {
        if (!this.client.connected || this.client.generation !== claim.generation) throw new Error('Codex question connection changed; no answer was sent')
        if (!this.store.codexAnswerStillSubmittable(claim.threadId, claim.generation, claim.requestId))
            throw new Error('Codex question or Room lifecycle changed; no answer was sent')
        this.client.respond(claim.requestId, { answers: { [claim.questionId]: { answers: [claim.answer] } } })
    }

    async send(delivery: RoomDelivery, text: string, rosterVersion: number): Promise<NativeDeliveryResult> {
        const binding = this.store.codexBindingFor(delivery)
        if (!binding) return { status: 'known-failure', error: 'Codex native binding changed' }
        if (binding.socketPath !== this.client.socketPath || !this.client.connected || binding.serverGeneration !== this.client.generation || binding.state === 'offline') {
            return { status: 'deferred', reason: 'Codex App Server or remote TUI is offline; waiting for a human to resume it. No tmux fallback is allowed.', retryAfterMs: 5_000 }
        }
        if (!delivery.sessionId.startsWith('web-terminal:') ||
            !(await this.hasRemote(delivery.sessionId.slice('web-terminal:'.length), binding.socketPath).catch(() => false))) {
            const changed = this.store.markCodexThreadOffline(binding.threadId)
            for (const row of changed) this.notify(row.roomId, row.namespace)
            if (changed.length) this.wakeDeliveries()
            return { status: 'deferred', reason: 'Bound Codex remote TUI is no longer running; waiting for human resume without terminal fallback', retryAfterMs: 5_000 }
        }
        const reserved = this.store.reserveCodexSubmission(delivery, binding.threadId, text)
        if (reserved.existing && reserved.state !== 'retryable') {
            const proof = await this.readProof(binding.threadId, reserved.clientMessageId, text).catch(() => null)
            return proof ? { status: 'accepted', receipt: `codex-app-server:${proof.turnId}`, rosterVersion }
                : { status: 'unknown', reason: 'Prior Codex submission cannot be proven; automatic replay refused' }
        }
        let submissionAttempted = false
        try {
            const read = await this.client.request<ReadResult>('thread/read', { threadId: binding.threadId, includeTurns: true })
            if (reserved.existing) {
                const proof = codexSubmissionProof(read.thread, reserved.clientMessageId, text)
                if (proof) {
                    this.store.recordCodexSubmission(delivery.id, 'accepted', proof.turnId)
                    return { status: 'accepted', receipt: `codex-app-server:${proof.turnId}`, rosterVersion }
                }
            }
            const active = [...(read.thread.turns ?? [])].reverse().find(turn => turn.status === 'inProgress')
            if (!active && (read.thread.status?.type === 'active' || ['running', 'waiting_user', 'waiting_approval'].includes(binding.state))) {
                throw new Error('Active Codex turn has no exact turn ID; steer was withheld')
            }
            this.store.recordCodexSubmission(delivery.id, 'attempting', null)
            submissionAttempted = true
            const result: { turn?: { id: string }; turnId?: string } = active
                ? await this.client.request('turn/steer', { threadId: binding.threadId, expectedTurnId: active.id, input: [{ type: 'text', text }], clientUserMessageId: reserved.clientMessageId })
                : await this.client.request('turn/start', { threadId: binding.threadId, input: [{ type: 'text', text }], clientUserMessageId: reserved.clientMessageId })
            const turnId = result.turn?.id ?? result.turnId
            if (!turnId) throw new Error('Codex App Server returned no turn ID after submission')
            this.store.recordCodexSubmission(delivery.id, 'accepted', turnId)
            return { status: 'accepted', receipt: `codex-app-server:${turnId}`, rosterVersion }
        } catch (error) {
            const proof = submissionAttempted ? await this.readProof(binding.threadId, reserved.clientMessageId, text).catch(() => null) : null
            if (proof) {
                this.store.recordCodexSubmission(delivery.id, 'accepted', proof.turnId)
                return { status: 'accepted', receipt: `codex-app-server:${proof.turnId}`, rosterVersion }
            }
            if (!submissionAttempted || error instanceof CodexAppServerRejectedError || error instanceof CodexAppServerNotSentError) {
                this.store.recordCodexSubmission(delivery.id, 'retryable', null)
                return { status: 'known-failure', error: error instanceof Error ? error.message : String(error) }
            }
            this.store.recordCodexSubmission(delivery.id, 'uncertain', null)
            return { status: 'unknown', reason: `Codex native submission could not be confirmed; no replay: ${error instanceof Error ? error.message : String(error)}` }
        }
    }

    private async readProof(threadId: string, clientMessageId: string, text: string): Promise<{ turnId: string } | null> {
        const result = await this.client.request<ReadResult>('thread/read', { threadId, includeTurns: true })
        return codexSubmissionProof(result.thread, clientMessageId, text)
    }

    async reconcileUnknown(): Promise<number> {
        let recovered = 0
        for (const submission of this.store.codexUncertainSubmissions()) {
            const proof = await this.readProof(submission.threadId, submission.clientMessageId, submission.text).catch(() => null)
            if (proof && this.store.acceptRecoveredCodexSubmission(submission.deliveryId, proof.turnId)) recovered++
        }
        return recovered
    }
}
