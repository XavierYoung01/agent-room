import { bindNativeModelCatalog } from './nativeModelCatalog'
import { withNativeRoomInstructions } from '@/rooms/nativeInstructions'
import { query, type EffortLevel, type Options, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import { PushableAsyncIterable } from '@/utils/PushableAsyncIterable'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import type { QueryOptions, QueryPrompt, SDKMessage } from './types'
import { AbortError } from './types'

const MODEL_SETTINGS_TIMEOUT_MS = 10_000
const CHILD_EXIT_TIMEOUT_MS = 5_000

/** Native Room uses the official SDK. SessionStart is an execution-side
 * identity proof before accepting a prompt; an allocated UUID is not proof. */
export function nativeRoomQuery(config: { prompt: QueryPrompt; options: QueryOptions },
    expectedSessionId: string, identity?: Promise<string>, onContext?: (message: SDKMessage) => void) {
    const input = config.options
    const output = new PushableAsyncIterable<SDKMessage>()
    const abortController = new AbortController()
    let releaseCatalog = () => {}
    const abort = () => { abortController.abort(); releaseCatalog() }
    input.abort?.addEventListener('abort', abort, { once: true })
    if (input.abort?.aborted) abort()
    let observed = false
    let refreshContext = () => {}
    let childExited: Promise<void> | undefined
    let stderrTail = ''
    const options: Options = {
        abortController, cwd: input.cwd, resume: input.resume,
        sessionId: input.resume ? undefined : expectedSessionId,
        pathToClaudeCodeExecutable: input.pathToClaudeCodeExecutable,
        model: input.model, fallbackModel: input.fallbackModel,
        permissionMode: input.permissionMode,
        // Permit native mode changes to Bypass; the selected mode still controls
        // tool approvals. Genuine questions remain in canUseTool.
        allowDangerouslySkipPermissions: true,
        allowedTools: input.allowedTools, disallowedTools: input.disallowedTools,
        additionalDirectories: input.additionalDirectories, maxTurns: input.maxTurns,
        mcpServers: input.mcpServers as Options['mcpServers'],
        strictMcpConfig: input.strictMcpConfig,
        systemPrompt: input.customSystemPrompt ? {type:'custom',prompt:withNativeRoomInstructions(input.customSystemPrompt),snapshot:false} : { type: 'preset', preset: 'claude_code', append: withNativeRoomInstructions(input.appendSystemPrompt ?? ''), snapshot:false },
        canUseTool: input.canCallTool,
        spawnClaudeCodeProcess: ({ command, args, cwd, env, signal }) => {
            const child = spawn(command, args, { cwd, env, signal, windowsHide: true, stdio: 'pipe' })
            child.stderr.setEncoding('utf8')
            child.stderr.on('data', (text: string) => { stderrTail = (stderrTail + text).slice(-2_048) })
            child.stderr.on('error', () => {})
            childExited = new Promise(resolve => {
                child.once('exit', () => resolve())
                child.once('close', () => resolve())
            })
            return child
        },
    }
    if (input.settingsPath) options.settings = input.settingsPath
    if (input.effort) options.effort = input.effort as Options['effort']
    const attest = (sessionId: string) => {
        if (sessionId !== expectedSessionId) {
            abort()
            throw new Error('Claude opened a different native session; no Room input was sent')
        }
        if (!observed) {
            observed = true
            output.push({ type: 'system', subtype: 'room_session_ready', session_id: sessionId })
            queueMicrotask(() => {
                if (!finished && !abortController.signal.aborted) releaseCatalog = bindNativeModelCatalog(expectedSessionId, stream)
                refreshContext()
            })
        }
    }
    if (identity) void identity.then(attest).catch(error => {
        abort(); output.setError(error instanceof Error ? error : new Error(String(error)))
    })
    else options.hooks = { SessionStart: [{ hooks: [async event => {
        if (event.hook_event_name === 'SessionStart') attest(event.session_id)
        return {}
    }] }] }
    if (input.roomNoticeContext) options.hooks = { ...options.hooks, PostToolUse: [{ hooks: [async (event, _id, hook) => {
        if (event.hook_event_name !== 'PostToolUse' || event.session_id !== expectedSessionId || event.agent_id || hook.signal.aborted || abortController.signal.aborted) return {};
        const additionalContext = await input.roomNoticeContext!();
        // The callback durably fences the batch before returning. If the
        // provider kills this hook the outcome stays unknown, never replayed.
        if (!additionalContext || hook.signal.aborted || abortController.signal.aborted) return {};
        return { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext } };
    }] }] };
    const stream = query({ prompt: config.prompt as AsyncIterable<SDKUserMessage>, options })
    let contextInFlight: number | null = null
    let contextRequestGeneration = 0
    let revision = 0
    let finished = false
    let closing: Promise<IteratorResult<SDKMessage>> | undefined
    // summary is a control request using local estimates/last usage, not a prompt
    // or a full token-count API call. Failure must never hold up the native stream.
    refreshContext = () => {
        if (!observed || contextInFlight !== null || finished) return
        const requestGeneration = ++contextRequestGeneration
        contextInFlight = requestGeneration
        const requestedRevision = revision
        let expired = false
        const timer = setTimeout(() => {
            expired = true
            if (contextInFlight === requestGeneration) contextInFlight = null
        }, 4_000)
        void Promise.resolve().then(() => stream.getContextUsage({ detail: 'summary' })).then(context => {
            if (!expired && !finished && !abortController.signal.aborted && requestedRevision === revision
                && contextRequestGeneration === requestGeneration) {
                const message = { type: 'system', subtype: 'room_context_usage', session_id: expectedSessionId,
                    uuid: randomUUID(), context_usage: context }
                // The launcher may be awaiting its first prompt after SessionStart.
                // Metadata control replies must not wait behind that input queue.
                if (onContext) onContext(message)
                else output.push(message)
            }
        }).catch(() => { /* Older provider versions can leave context unreported. */ })
            .finally(() => {
                clearTimeout(timer)
                if (contextInFlight === requestGeneration) contextInFlight = null
            })
    }
    void (async () => {
        try {
            for await (const message of stream) {
                if (closing) break
                if (message.type === 'assistant' || message.type === 'user' ||
                    (message.type === 'system' && message.subtype === 'compact_boundary')) revision++
                output.push(message as unknown as SDKMessage)
                if (message.type === 'result' || (message.type === 'system' && message.subtype === 'init')) refreshContext()
            }
            if (!observed) throw new Error('Claude exited without proving its native session identity')
            if (!closing) output.end()
        } catch (error) {
            // The official SDK has its own AbortError class. Only a proven owner
            // interrupt maps to the launcher's cancellation path (same native ID,
            // no replay); an unrelated provider/transport failure remains fatal.
            if (!closing) {
                const failure = error instanceof Error ? error : new Error(String(error))
                if (input.abort?.aborted) output.setError(new AbortError('Native turn stopped by user'))
                else if (stderrTail.trim()) output.setError(new Error(`${failure.message}. Claude stderr: ${stderrTail.trim()}`, { cause: failure }))
                else output.setError(failure)
            }
        }
        finally { finished = true; releaseCatalog(); input.abort?.removeEventListener('abort', abort) }
    })()
    const finish = output.return.bind(output)
    output.return = value => closing ??= (async () => {
        finished = true
        try {
            abort()
            stream.close()
            // The SDK awaits subprocess cleanup on iterator return. Finish it
            // before allowing the launcher to resume the same session again.
            await stream.return(undefined)
            // SDK teardown is bounded and can return before the OS exit event.
            if (childExited) {
                let timer: ReturnType<typeof setTimeout> | undefined
                try {
                    await Promise.race([childExited, new Promise<never>((_, reject) => {
                        timer = setTimeout(() => reject(new Error('Claude did not exit after closing the query; queued input preserved')), CHILD_EXIT_TIMEOUT_MS)
                    })])
                } finally {
                    clearTimeout(timer)
                }
            }
        } catch (error) {
            output.setError(error instanceof Error ? error : new Error(String(error)))
        }
        return await finish(value)
    })()
    return Object.assign(output, {
        async applyModelSettings(settings: { model?: string; effort?: string }): Promise<boolean> {
            const { model, effort } = settings
            if (finished || !observed || abortController.signal.aborted) return false
            if (effort !== undefined && !['low', 'medium', 'high', 'xhigh', 'max'].includes(effort)) return false
            let timer: ReturnType<typeof setTimeout> | undefined
            try {
                const applied = await Promise.race([stream.applyFlagSettings({
                    ...(model !== undefined ? { model } : {}),
                    ...(effort !== undefined ? { effortLevel: effort as EffortLevel } : {}),
                }).then(() => true), new Promise<false>(resolve => {
                    timer = setTimeout(() => resolve(false), MODEL_SETTINGS_TIMEOUT_MS)
                })])
                return applied && !finished && !abortController.signal.aborted
            } catch {
                return false
            } finally {
                clearTimeout(timer)
            }
        }
    })
}
