import { createHash } from 'node:crypto'

type Identity = { token: string; nativeSessionKey: string; provider: 'claude' | 'codex' | 'pi' | 'agy' }
type Evidence = { nativeSessionKey: string; proof?: string; responseHash?: string; deliveryIds?: string[] }
const hash = (text: string) => createHash('sha256').update(text).digest('hex')
const record = (value: unknown): Record<string, any> | null => value && typeof value === 'object' ? value as Record<string, any> : null
const strings = (value: unknown): string[] => typeof value === 'string' ? [value] : Array.isArray(value)
    ? value.flatMap(strings) : record(value)?.type === 'text' && typeof record(value)?.text === 'string'
        ? [record(value)!.text] : record(value)?.content ? strings(record(value)!.content) : []

/** A fetched HTTP response and queue acceptance are never read receipts.
 * Only the provider's bound input/tool-result stream may release evidence. */
export class RoomMessageReadTracker {
    private responses = new Map<string, { proof: string; token: string; expires: number }>()
    private prompts: { text: string; ids: string[]; uuid?: string; token: string; expires: number }[] = []
    private tools = new Set<string>()
    private jobs = new Set<Promise<void>>()
    constructor(private identity: () => Identity | null, private send: (credential: string, evidence: Evidence) => Promise<void>) {}

    cacheMcpResponse(text: string, proof: string): void {
        const identity = this.identity()
        if (!identity || !proof) return
        this.responses.set(hash(text), { proof, token: identity.token, expires: Date.now() + 300_000 })
        while (this.responses.size > 200) this.responses.delete(this.responses.keys().next().value!)
    }
    notePrompt(text: string, ids: readonly string[], uuid?: string): void {
        const identity = this.identity()
        if (!identity || !ids.length) return
        this.prompts = this.prompts.filter(p => !p.ids.some(id => ids.includes(id)))
        this.prompts.push({ text: text.trim(), ids: [...ids], uuid, token: identity.token, expires: Date.now() + 300_000 })
        this.prompts = this.prompts.slice(-32)
    }
    discardPrompt(idOrText: string): void {
        this.prompts = this.prompts.filter(p => !p.ids.includes(idOrText) && p.text !== idOrText.trim() && p.uuid !== idOrText)
    }
    private report(evidence: Omit<Evidence, 'nativeSessionKey'>): void {
        const identity = this.identity()
        if (!identity) return
        const job = this.send(identity.token, { ...evidence, nativeSessionKey: identity.nativeSessionKey }).catch(() => {})
        this.jobs.add(job); void job.finally(() => this.jobs.delete(job))
    }
    /** Caller has observed the bound provider's input/history or a model
     * response after a synchronous native context hook. Queue ACK is insufficient. */
    confirmNativeInput(deliveryIds: string[]): void {
        if (deliveryIds.length) this.report({ deliveryIds });
    }
    async flush(): Promise<void> { await Promise.all([...this.jobs]) }
    private result(value: unknown): void {
        const identity = this.identity()
        for (const text of strings(value)) {
            const responseHash = hash(text), response = this.responses.get(responseHash)
            if (!response) continue
            this.responses.delete(responseHash)
            if (identity && response.token === identity.token && response.expires >= Date.now())
                this.report({ proof: response.proof, responseHash })
        }
    }
    observePi(value: unknown): void {
        const m = record(value), identity = this.identity()
        if (!identity || identity.provider !== 'pi' || !m) return
        if (m.role === 'user') {
            const text = strings(m.content).join('').trim()
            const index = this.prompts.findIndex(p => p.text === text && p.token === identity.token && p.expires >= Date.now())
            if (index >= 0) { const [p] = this.prompts.splice(index, 1); this.report({ deliveryIds: p.ids }) }
        }
        if (m.role === 'toolResult' && /^(?:mcp__hapi__)?room_(read|message)$/.test(m.toolName ?? '') && !m.isError) this.result(m.content)
    }
    observeClaude(value: unknown): void {
        const m = record(value), identity = this.identity()
        if (!identity || identity.provider !== 'claude' || !m || m.session_id !== identity.nativeSessionKey || m.parent_tool_use_id) return
        const content = m.message?.content
        if (m.type === 'assistant' && !m.error) {
            const uuids = Array.isArray(m.user_message_uuids) ? m.user_message_uuids : [m.user_message_uuid]
            for (const prompt of [...this.prompts]) if (prompt.uuid && uuids.includes(prompt.uuid) && prompt.token === identity.token && prompt.expires >= Date.now()) {
                this.prompts = this.prompts.filter(p => p !== prompt)
                this.report({ deliveryIds: prompt.ids })
            }
        }
        if (m.type === 'assistant' && Array.isArray(content)) for (const block of content) {
            if (block.type === 'tool_use' && /^mcp__[^_]+__(room_read|room_message)$/.test(block.name ?? '')) this.tools.add(block.id)
        }
        if (m.type !== 'user') return
        const text = strings(content).join('').trim()
        const index = this.prompts.findIndex(p => p.text === text && p.token === identity.token && p.expires >= Date.now())
        if (index >= 0) { const [p] = this.prompts.splice(index, 1); this.report({ deliveryIds: p.ids }) }
        if (Array.isArray(content)) for (const block of content) {
            if (block.type === 'tool_result' && this.tools.delete(block.tool_use_id) && !block.is_error) this.result(block.content)
        }
    }
    observeCodex(method: string, value: unknown): void {
        const p = record(value), identity = this.identity()
        if (!identity || identity.provider !== 'codex' || !p || p.threadId !== identity.nativeSessionKey) return
        const item = record(p.item)
        if (!item) return
        if (['item/started', 'item/completed'].includes(method) && item.type === 'userMessage' && typeof item.clientId === 'string')
            this.report({ deliveryIds: [item.clientId] })
        if (method === 'item/completed' && item.type === 'mcpToolCall' && ['room_read', 'room_message'].includes(item.tool)
            && !item.error && item.status === 'completed' && !item.result?.isError) this.result(item.result)
    }
    observeAgy(
        sessionId: string,
        event:
            | { type: 'prompt'; text: string }
            | { type: 'toolResult'; toolName?: string; title?: string; content: unknown; isError?: boolean },
    ): void {
        const identity = this.identity()
        if (!identity || identity.provider !== 'agy' || sessionId !== identity.nativeSessionKey) return
        if (event.type === 'prompt') {
            const text = event.text.trim()
            const index = this.prompts.findIndex(p => p.text === text && p.token === identity.token && p.expires >= Date.now())
            if (index >= 0) { const [p] = this.prompts.splice(index, 1); this.report({ deliveryIds: p.ids }) }
            return
        }
        const candidates = [event.toolName ?? '', event.title ?? '']
        if (!event.isError && candidates.some(name => /(?:^|[_:/\s])room_(read|message)(?:$|[^a-z0-9_])/i.test(name))) {
            this.result(event.content)
        }
    }
}
