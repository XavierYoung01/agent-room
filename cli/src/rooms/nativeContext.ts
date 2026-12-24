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
    private usage:number|null=null
    private measurementId=''
    observe(sessionId:string,raw:unknown):NativeContext|null {
        const m=record(raw)
        if(m.session_id!==sessionId||m.parent_tool_use_id)return null
        if (m.type === 'system' && m.subtype === 'room_context_usage') {
            const u = record(m.context_usage)
            if (!finite(u.totalTokens) || !finite(u.rawMaxTokens) || !u.rawMaxTokens ||
                typeof m.uuid !== 'string' || !m.uuid) return null
            return { nativeSessionId: sessionId, usedTokens: u.totalTokens, windowTokens: u.rawMaxTokens,
                observedAt: Date.now(), source: 'claude-sdk', measurementId: m.uuid }
        }
        if(m.type==='system'&&m.subtype==='compact_boundary'){this.usage=null;return null}
        if(m.type==='assistant') {
            const msg=record(m.message),u=record(msg.usage)
            if(finite(u.input_tokens)&&finite(u.output_tokens)&&finite(u.cache_read_input_tokens??0)&&finite(u.cache_creation_input_tokens??0)){
                this.usage=u.input_tokens+u.output_tokens+Number(u.cache_read_input_tokens??0)+Number(u.cache_creation_input_tokens??0)
                this.measurementId=String(m.uuid??msg.id??'')
            }
        }
        const models=Object.values(record(m.modelUsage)),window=record(models[0]).contextWindow
        if(m.type!=='result'||models.length!==1||this.usage===null||!this.measurementId||!finite(window)||!window)return null
        return {nativeSessionId:sessionId,usedTokens:this.usage,windowTokens:window,observedAt:Date.now(),source:'claude-sdk',measurementId:this.measurementId}
    }
}
