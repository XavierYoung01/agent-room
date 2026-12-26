/** Only native per-context measurements. Cumulative billing totals are not context occupancy. */
export type NativeContext={nativeSessionId:string;usedTokens:number;windowTokens:number;observedAt:number;source:'codex-app-server'|'claude-sdk';measurementId:string;model?:string}
const record=(x:unknown):Record<string,unknown>=>x&&typeof x==='object'?x as Record<string,unknown>:{}
const finite=(x:unknown):x is number=>typeof x==='number'&&Number.isFinite(x)&&x>=0
export function codexContext(threadId:string,method:string,raw:unknown):NativeContext|null {
    const p=record(raw),usage=record(p.tokenUsage),last=record(usage.last)
    if(method!=='thread/tokenUsage/updated'||p.threadId!==threadId||!finite(last.totalTokens)||!finite(usage.modelContextWindow)||!usage.modelContextWindow)return null
    return {nativeSessionId:threadId,usedTokens:last.totalTokens,windowTokens:usage.modelContextWindow,observedAt:Date.now(),source:'codex-app-server',measurementId:String(p.turnId??'')+':'+JSON.stringify(last)}
}
export class ClaudeNativeContext {
    private sessionId: string | null = null
    private usage: number | null = null
    private window: number | null = null
    private model: string | undefined
    private measurementId = ''
    private compact: { tokens: number; id: string } | null = null
    private lastContext: NativeContext | null = null

    private measurement(sessionId: string, tokens: number, id: string): NativeContext | null {
        if (!this.window || !id) return null
        return this.lastContext = { nativeSessionId: sessionId, usedTokens: tokens, windowTokens: this.window,
            observedAt: Date.now(), source: 'claude-sdk', measurementId: id, ...(this.model ? { model: this.model } : {}) }
    }

    observe(sessionId: string, raw: unknown): NativeContext | null {
        const m = record(raw)
        if ((m.session_id ?? m.sessionId) !== sessionId || m.parent_tool_use_id || m.isSidechain === true
            || (m.session_id != null && m.sessionId != null && m.session_id !== m.sessionId)) return null
        if (this.sessionId !== sessionId) {
            this.sessionId = sessionId
            this.usage = this.window = null
            this.model = undefined
            this.measurementId = ''
            this.compact = this.lastContext = null
        }
        if (m.type === 'system' && m.subtype === 'init' && typeof m.model === 'string') {
            if (this.model && this.model !== m.model) {
                this.window = this.usage = null
                this.compact = this.lastContext = null
            }
            this.model = m.model
        }
        if (m.type === 'system' && m.subtype === 'room_context_usage') {
            const u = record(m.context_usage)
            if (!finite(u.totalTokens) || !finite(u.rawMaxTokens) || !u.rawMaxTokens ||
                typeof m.uuid !== 'string' || !m.uuid) return null
            this.window = u.rawMaxTokens
            if (typeof u.model === 'string') this.model = u.model
            // The summary control can reset its last-response accounting to zero
            // after compact. It cannot erase a positive committed compact count.
            if (u.totalTokens === 0 && this.compact && this.compact.tokens > 0) {
                if (this.lastContext && this.lastContext.usedTokens > 0) return null
                return this.measurement(sessionId, this.compact.tokens, this.compact.id)
            }
            return this.measurement(sessionId, u.totalTokens, m.uuid)
        }
        if (m.type === 'system' && m.subtype === 'compact_boundary') {
            this.usage = null
            this.measurementId = ''
            this.lastContext = null
            const boundary = record(m.compact_metadata ?? m.compactMetadata)
            const postTokens = boundary.post_tokens ?? boundary.postTokens
            this.compact = finite(postTokens) && typeof m.uuid === 'string' && !!m.uuid
                ? { tokens: postTokens, id: m.uuid } : null
            return this.compact ? this.measurement(sessionId, this.compact.tokens, this.compact.id) : null
        }
        if (m.type === 'assistant') {
            const msg = record(m.message), u = record(msg.usage)
            const synthetic = msg.model === '<synthetic>' || m.isApiErrorMessage === true || m.error != null || msg.error != null
            if (!synthetic && finite(u.input_tokens) && finite(u.output_tokens) && finite(u.cache_read_input_tokens ?? 0) && finite(u.cache_creation_input_tokens ?? 0)) {
                const usage = u.input_tokens + u.output_tokens + Number(u.cache_read_input_tokens ?? 0) + Number(u.cache_creation_input_tokens ?? 0)
                if (usage > 0 || !this.compact || this.compact.tokens === 0) {
                    this.usage = usage
                    this.measurementId = String(m.uuid ?? msg.id ?? '')
                }
            }
        }
        if (m.type !== 'result') return null
        const models = Object.entries(record(m.modelUsage))
        const window = record(models[0]?.[1]).contextWindow
        if (models.length === 1 && finite(window) && window > 0) {
            this.window = window
            this.model = models[0][0]
        }
        if (m.is_error !== true && this.usage !== null && this.measurementId)
            return this.measurement(sessionId, this.usage, this.measurementId)
        if (this.compact && !this.lastContext)
            return this.measurement(sessionId, this.compact.tokens, this.compact.id)
        return null
    }
}
