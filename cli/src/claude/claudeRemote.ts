import { nativeRoomQuery } from './sdk/nativeRoomQuery';
import { RoomNativeTaskProcessBindingSchema } from '@hapi/protocol/roomAgentPolicy';
import { EnhancedMode, PermissionMode } from "./loop";
import { query, type QueryOptions as Options, type SDKMessage, type SDKSystemMessage, AbortError, SDKUserMessage } from '@/claude/sdk'
import { claudeCheckSession } from "./utils/claudeCheckSession";
import { join } from 'node:path';
import { parseSpecialCommand } from "@/parsers/specialCommands";
import { logger } from "@/lib";
import { PushableAsyncIterable } from "@/utils/PushableAsyncIterable";
import { getProjectPath } from "./utils/path";
import { awaitFileExist } from "@/modules/watcher/awaitFileExist";
import { getSystemPrompt } from "./utils/systemPrompt";
import { PermissionResult } from "./sdk/types";
import { getHapiBlobsDir } from "@/constants/uploadPaths";
import { getDefaultClaudeCodePath } from "./sdk/utils";
import { filterCatalogAffectingClaudeArgs } from "./sdk/metadataExtractor";
import { deepEqual } from '@/utils/deterministicJson';

type NativeInput = { message: string; mode: EnhancedMode; uuid?: string; isolate?: boolean };

export async function claudeRemote(opts: {

    // Fixed parameters
    sessionId: string | null,
    nativeIdentity?: Promise<string>,
    path: string,
    mcpServers?: Record<string, any>,
    claudeEnvVars?: Record<string, string>,
    claudeArgs?: string[],
    allowedTools: string[],
    hookSettingsPath: string,
    signal?: AbortSignal,
    canCallTool: (toolName: string, input: unknown, mode: EnhancedMode, options: { signal: AbortSignal }) => Promise<PermissionResult>,
    /** Session modes used to spawn Claude before the first fork child prompt. */
    bootstrapMode?: EnhancedMode,

    // Dynamic parameters
    roomNoticeContext?: () => Promise<string | undefined>,
    continuousInput?: boolean,
    nextMessage: (request?: {
        signal: AbortSignal;
        waitForIdle?: () => Promise<void>;
        applyModelSettings?: (next: EnhancedMode) => Promise<boolean>;
    }) => Promise<NativeInput | null>,
    onReady: (completionEvent?: string) => void | Promise<void>,
    isAborted: (toolCallId: string) => boolean,

    // Callbacks
    onSessionFound: (id: string, extras?: { forkedFrom?: string }) => void | Promise<void>,
    onThinkingChange?: (thinking: boolean) => void,
    onMessage: (message: SDKMessage) => void,
    onFirstResult?: (initialMessage: string) => void,
    onCompletionEvent?: (message: string) => void,
    onSessionReset?: () => void
}) {
    const debugPrefix = '[claudeRemote][async-debug]';

    // Check if session is valid
    const nativeBinding = process.env.HAPI_NATIVE_ROOM_BINDING
        ? RoomNativeTaskProcessBindingSchema.parse(JSON.parse(process.env.HAPI_NATIVE_ROOM_BINDING)) : null;
    let startFrom = opts.sessionId;
    if (opts.sessionId && !claudeCheckSession(opts.sessionId, opts.path)) {
        throw new Error('Exact Claude session is unavailable; refusing to create a replacement conversation');
    }
    
    // Extract --resume from claudeArgs if present (for first spawn)
    if (!startFrom && opts.claudeArgs) {
        for (let i = 0; i < opts.claudeArgs.length; i++) {
            if (opts.claudeArgs[i] === '--resume') {
                // Check if next arg exists and looks like a session ID
                if (i + 1 < opts.claudeArgs.length) {
                    const nextArg = opts.claudeArgs[i + 1];
                    // If next arg doesn't start with dash and contains dashes, it's likely a UUID
                    if (!nextArg.startsWith('-') && nextArg.includes('-')) {
                        startFrom = nextArg;
                        logger.debug(`[claudeRemote] Found --resume with session ID: ${startFrom}`);
                        break;
                    } else {
                        // Just --resume without UUID - SDK doesn't support this
                        logger.debug('[claudeRemote] Found --resume without session ID - not supported in remote mode');
                        break;
                    }
                } else {
                    // --resume at end of args - SDK doesn't support this
                    logger.debug('[claudeRemote] Found --resume without session ID - not supported in remote mode');
                    break;
                }
            }
        }
    }

    // Set environment variables for Claude Code SDK
    if (opts.claudeEnvVars) {
        Object.entries(opts.claudeEnvVars).forEach(([key, value]) => {
            process.env[key] = value;
        });
    }
    process.env.DISABLE_AUTOUPDATER = '1';

    // Message-level Fork current passes `--fork-session` via claudeArgs from the runner.
    const forkSession = Boolean(opts.claudeArgs?.includes('--fork-session'));
    if (forkSession) {
        logger.debug(`[claudeRemote] --fork-session requested via claudeArgs`);
    }
    const forkedFrom = forkSession ? startFrom : null;

    // Mode starts from the persisted session for fork bootstrap; updated when
    // the first child prompt arrives. plan/auto must be present at process start.
    const bootstrapMode: EnhancedMode = opts.bootstrapMode ?? { permissionMode: 'default' };
    let mode: EnhancedMode = bootstrapMode;
    let initial: NativeInput | null = null;
    let specialCommand: ReturnType<typeof parseSpecialCommand> = { type: null };
    // Preserve an explicit status failure reason. Completion additionally
    // requires a matching native compact boundary and a successful result.
    let isCompactCommand = false;
    let inputIsolated = false;
    let compactFailure: string | null = null;
    let compactBoundaryObserved = false;
    let awaitingForkInit = forkSession;
    let awaitingNativeInit = !!nativeBinding;
    const expectedNativeId = startFrom ?? nativeBinding?.launchNonce;
    let observedSessionId = expectedNativeId ?? null;

    const messages = new PushableAsyncIterable<SDKUserMessage>();
    const inputController = new AbortController();
    const abortInput = () => inputController.abort();
    opts.signal?.addEventListener('abort', abortInput, { once: true });
    if (opts.signal?.aborted) abortInput();
    let thinking = false;
    let backgroundTaskSnapshot = false;
    let backgroundTasks = new Set<string>();
    // Starting a command permits a later live settings update. It does not
    // settle the command, acknowledge its text, or permit closing the stream.
    const pendingNativeResults = new Map<string, 'queued' | 'started'>();
    const stateWaiters = new Set<() => void>();
    const isIdle = (includeBackground: boolean) => !thinking && pendingNativeResults.size === 0
        && (!includeBackground || backgroundTasks.size === 0);
    const waitUntil = (ready: () => boolean): Promise<void> => {
        if (inputController.signal.aborted) return Promise.reject(new AbortError('Input stream closed'));
        if (ready()) return Promise.resolve();
        return new Promise((resolve, reject) => {
            const finish = () => { if (ready()) { cleanup(); resolve(); } };
            const abort = () => { cleanup(); reject(new AbortError('Input stream closed')); };
            const cleanup = () => { stateWaiters.delete(finish); inputController.signal.removeEventListener('abort', abort); };
            stateWaiters.add(finish);
            inputController.signal.addEventListener('abort', abort, { once: true });
        });
    };

    const waitForIdle = (includeBackground = false) => waitUntil(() => isIdle(includeBackground));

    const sendInput = (next: NativeInput) => {
        if (nativeBinding && next.uuid) pendingNativeResults.set(next.uuid, 'queued');
        messages.push({ type: 'user', uuid: next.uuid, message: { role: 'user', content: next.message } });
    };

    const beginCompact = () => {
        logger.debug('[claudeRemote] /compact command detected');
        isCompactCommand = true;
        inputIsolated = true;
        opts.onCompletionEvent?.('Compaction started');
    };

    const applyInitialTurn = async (): Promise<NativeInput | null> => {
        let next: NativeInput | null;
        try {
            next = await opts.nextMessage({ signal: inputController.signal });
        } catch (e) {
            if (e instanceof AbortError) {
                logger.debug(`[claudeRemote] Aborted during initial message`);
                messages.end();
                return null;
            }
            throw e;
        }
        if (!next) {
            logger.debug(`${debugPrefix} initial nextMessage returned null; exiting`);
            messages.end();
            return null;
        }
        logger.debug(`${debugPrefix} initial message acquired`);

        specialCommand = parseSpecialCommand(next.message);
        inputIsolated = next.isolate === true || specialCommand.type !== null;
        if (specialCommand.type === 'clear') {
            if (opts.onCompletionEvent) {
                opts.onCompletionEvent('Context was reset');
            }
            if (opts.onSessionReset) {
                opts.onSessionReset();
            }
            messages.end();
            return null;
        }
        if (specialCommand.type === 'compact') beginCompact();

        mode = next.mode;
        sendInput(next);
        return next;
    };

    // Prepare SDK options. For --fork-session, start query() before waiting for the
    // first child prompt so the native fork materializes at the clicked source state.
    const hapiSystemPrompt = getSystemPrompt();
    const sdkOptions: Options = {
        additionalArgs: filterCatalogAffectingClaudeArgs(opts.claudeArgs),
        cwd: opts.path,
        resume: startFrom ?? undefined,
        forkSession,
        mcpServers: opts.mcpServers,
        permissionMode: bootstrapMode.permissionMode,
        model: bootstrapMode.model,
        effort: bootstrapMode.effort,
        fallbackModel: bootstrapMode.fallbackModel,
        customSystemPrompt: bootstrapMode.customSystemPrompt
            ? bootstrapMode.customSystemPrompt + '\n\n' + hapiSystemPrompt
            : undefined,
        appendSystemPrompt: bootstrapMode.appendSystemPrompt
            ? bootstrapMode.appendSystemPrompt + '\n\n' + hapiSystemPrompt
            : hapiSystemPrompt,
        allowedTools: bootstrapMode.allowedTools
            ? bootstrapMode.allowedTools.concat(opts.allowedTools)
            : opts.allowedTools,
        disallowedTools: bootstrapMode.disallowedTools,
        roomNoticeContext: opts.roomNoticeContext,
        canCallTool: (toolName: string, input: unknown, options: { signal: AbortSignal }) => opts.canCallTool(toolName, input, mode, options),
        abort: opts.signal,
        pathToClaudeCodeExecutable: getDefaultClaudeCodePath(),
        settingsPath: opts.hookSettingsPath,
        additionalDirectories: [getHapiBlobsDir()],
    }

    if (!awaitingForkInit && !awaitingNativeInit) {
        const first = await applyInitialTurn();
        if (!first) {
            inputController.abort();
            opts.signal?.removeEventListener('abort', abortInput);
            return;
        }
        initial = first;
        sdkOptions.permissionMode = first.mode.permissionMode;
        sdkOptions.model = first.mode.model;
        sdkOptions.effort = first.mode.effort;
        sdkOptions.fallbackModel = first.mode.fallbackModel;
        sdkOptions.customSystemPrompt = first.mode.customSystemPrompt
            ? first.mode.customSystemPrompt + '\n\n' + hapiSystemPrompt
            : undefined;
        sdkOptions.appendSystemPrompt = first.mode.appendSystemPrompt
            ? first.mode.appendSystemPrompt + '\n\n' + hapiSystemPrompt
            : hapiSystemPrompt;
        sdkOptions.allowedTools = first.mode.allowedTools
            ? first.mode.allowedTools.concat(opts.allowedTools)
            : opts.allowedTools;
        sdkOptions.disallowedTools = first.mode.disallowedTools;
    }

    // Track thinking state
    const updateThinking = (newThinking: boolean) => {
        if (thinking !== newThinking) {
            thinking = newThinking;
            logger.debug(`[claudeRemote] Thinking state changed to: ${thinking}`);
            if (opts.onThinkingChange) {
                opts.onThinkingChange(thinking);
            }
        }
    };

    // Start the loop
    const nativeResponse = nativeBinding && expectedNativeId
        ? nativeRoomQuery({ prompt: messages, options: sdkOptions }, expectedNativeId, opts.nativeIdentity, opts.onMessage)
        : null;
    const response = nativeResponse ?? query({ prompt: messages, options: sdkOptions });
    const applyModelSettings = nativeResponse ? async (next: EnhancedMode): Promise<boolean> => {
        const { model: oldModel, effort: oldEffort, ...oldStartup } = mode;
        const { model, effort, ...startup } = next;
        if (!deepEqual(oldStartup, startup)) return false;
        // A fresh query with no flag may resolve a saved default. The SDK's
        // live reset has different precedence, so retain the fresh-query path.
        if ((model !== oldModel && model === undefined) || (effort !== oldEffort && effort === undefined)) return false;
        // Don't hold steering behind a long tool loop. Wait until every
        // earlier input has left Claude's queue, then require the SDK ack
        // before the launcher fences and sends the new batch. Without a
        // matching start event the original result boundary still works.
        await waitUntil(() => isIdle(false) || (opts.continuousInput === true
            && pendingNativeResults.size > 0
            && [...pendingNativeResults.values()].every(state => state === 'started')));
        if (inputController.signal.aborted) return false;
        return nativeResponse.applyModelSettings({
            ...(model !== oldModel ? { model } : {}),
            ...(effort !== oldEffort ? { effort } : {}),
        });
    } : undefined;

    let nextMessageFetchInFlight = false;
    let inputEnded = false;
    let nextMessageFetchSeq = 0;
    let streamMessageSeq = 0;
    let resultSeq = 0;

    const scheduleNextMessage = () => {
        if (nextMessageFetchInFlight || inputEnded) {
            logger.debug(
                `${debugPrefix} scheduleNextMessage skipped ` +
                `(inFlight=${nextMessageFetchInFlight}, inputEnded=${inputEnded})`
            );
            return;
        }

        const fetchId = ++nextMessageFetchSeq;
        const startedAt = Date.now();
        nextMessageFetchInFlight = true;
        logger.debug(`${debugPrefix} scheduleNextMessage start fetchId=${fetchId}`);
        void (async () => {
            try {
                const next = await opts.nextMessage({ signal: inputController.signal, waitForIdle, applyModelSettings });
                if (inputEnded || inputController.signal.aborted) return;
                if (!next) {
                    // EOF alone can leave the official SDK output open forever.
                    // Retire the idle query so the launcher can use its parked input.
                    if (nativeResponse) {
                        while (!isIdle(true)) await waitForIdle(true);
                        if (inputController.signal.aborted) return;
                    }
                    inputEnded = true;
                    messages.end();
                    if (nativeResponse) {
                        await nativeResponse.return();
                        logger.debug(`${debugPrefix} closed idle native query before resuming input`);
                    }
                    logger.debug(
                        `${debugPrefix} nextMessage resolved null fetchId=${fetchId} elapsedMs=${Date.now() - startedAt}; input ended`
                    );
                    return;
                }
                if (next.isolate && parseSpecialCommand(next.message).type === 'compact') beginCompact();
                mode = next.mode;
                updateThinking(true);
                sendInput(next);
                logger.debug(
                    `${debugPrefix} nextMessage resolved fetchId=${fetchId} elapsedMs=${Date.now() - startedAt} ` +
                    `messageLength=${next.message.length} permissionMode=${next.mode.permissionMode}`
                );
            } catch (e) {
                inputEnded = true;
                if (e instanceof AbortError) {
                    messages.end();
                    logger.debug(`${debugPrefix} nextMessage aborted fetchId=${fetchId}`);
                    return;
                }
                if (opts.continuousInput) {
                    // Throwing from the SDK prompt iterator aborts the provider.
                    // Hold this input and end only the producer; existing work
                    // must retain its response stream until native completion.
                    messages.end();
                    opts.onCompletionEvent?.('New input needs checking. Current work can continue.');
                } else messages.setError(e instanceof Error ? e : new Error(String(e)));
                logger.debug(`${debugPrefix} nextMessage error fetchId=${fetchId}`, e);
            } finally {
                nextMessageFetchInFlight = false;
                logger.debug(`${debugPrefix} scheduleNextMessage done fetchId=${fetchId}`);
                if (opts.continuousInput && !inputEnded && !inputIsolated && !inputController.signal.aborted)
                    queueMicrotask(scheduleNextMessage);
            }
        })();
    };

    updateThinking(!awaitingNativeInit);
    if (opts.continuousInput && !inputIsolated && !awaitingNativeInit && !awaitingForkInit) scheduleNextMessage();
    try {
        logger.debug(`[claudeRemote] Starting to iterate over response`);

        for await (const message of response) {
            streamMessageSeq += 1;
            logger.debug(
                `${debugPrefix} stream message #${streamMessageSeq} type=${message.type} ` +
                `subtype=${'subtype' in message ? String((message as any).subtype) : 'n/a'}`
            );
            logger.debugLargeJson(`[claudeRemote] Message ${message.type}`, message);

            if (message.type === 'system' && message.subtype === 'room_session_ready' && awaitingNativeInit) {
                if (message.session_id !== expectedNativeId) throw new Error('Native Claude session identity changed');
                awaitingNativeInit = false;
                await opts.onSessionFound(expectedNativeId!);
                const first = await applyInitialTurn();
                if (!first) return;
                initial = first;
                updateThinking(true);
                if (opts.continuousInput && !inputIsolated) scheduleNextMessage();
                continue;
            }
            // Provider activity can follow a result for input already streamed.
            if (opts.continuousInput && message.type === 'assistant') updateThinking(true);
            // Handle messages
            opts.onMessage(message);

            if (nativeResponse && message.session_id === expectedNativeId && message.type === 'command_lifecycle' &&
                typeof message.command_uuid === 'string' && pendingNativeResults.has(message.command_uuid)) {
                if (message.state === 'started') pendingNativeResults.set(message.command_uuid, 'started');
                if (message.state === 'completed' || message.state === 'cancelled') pendingNativeResults.delete(message.command_uuid);
                for (const ready of stateWaiters) ready();
            }

            if (nativeResponse && message.type === 'system' && message.session_id === expectedNativeId) {
                if (message.subtype === 'background_tasks_changed' && Array.isArray(message.tasks)) {
                    backgroundTaskSnapshot = true;
                    backgroundTasks = new Set(message.tasks.flatMap(task =>
                        typeof task?.task_id === 'string' && task.ambient !== true ? [task.task_id] : []));
                } else if (!backgroundTaskSnapshot && typeof message.task_id === 'string') {
                    if (message.subtype === 'task_started' && message.is_backgrounded !== false) backgroundTasks.add(message.task_id);
                    if (message.subtype === 'task_updated' && (message.patch as { is_backgrounded?: boolean } | undefined)?.is_backgrounded) {
                        backgroundTasks.add(message.task_id);
                    }
                    if (message.subtype === 'task_notification') backgroundTasks.delete(message.task_id);
                }
                for (const ready of stateWaiters) ready();
            }

            // Handle special system messages
            if (
                message.type === 'system'
                && message.subtype === 'hook_response'
                && (message as { hook_name?: string }).hook_name === 'SessionStart:fork'
                && awaitingForkInit
            ) {
                // A forked child starts query() before any prompt exists, and the
                // SDK only emits `init` after the first prompt is sent. The fork
                // itself materializes on the SessionStart:fork hook, so accept the
                // first child prompt from that signal instead of deadlocking on
                // an `init` that will not arrive until the prompt below is sent.
                awaitingForkInit = false;
                const first = await applyInitialTurn();
                if (!first) {
                    return;
                }
                initial = first;
            }

            if (message.type === 'system' && message.subtype === 'init') {
                // Start thinking when session initializes
                updateThinking(true);

                const systemInit = message as SDKSystemMessage;

                // Session id is still in memory, wait until session file is written to disk
                // Start a watcher for to detect the session id
                if (systemInit.session_id) {
                    observedSessionId ??= systemInit.session_id;
                    logger.debug(`[claudeRemote] Waiting for session file to be written to disk: ${systemInit.session_id}`);
                    const projectDir = getProjectPath(opts.path);
                    const found = await awaitFileExist(join(projectDir, `${systemInit.session_id}.jsonl`));
                    logger.debug(`[claudeRemote] Session file found: ${systemInit.session_id} ${found}`);
                    const extras = forkedFrom && forkedFrom !== systemInit.session_id
                        ? { forkedFrom }
                        : undefined;
                    await opts.onSessionFound(systemInit.session_id, extras);
                }

                // Fork: only accept the first child prompt after the native branch exists.
                if (awaitingForkInit) {
                    awaitingForkInit = false;
                    const first = await applyInitialTurn();
                    if (!first) {
                        return;
                    }
                    initial = first;
                    if (opts.continuousInput && !inputIsolated) scheduleNextMessage();
                }
            }

            // Preserve an explicit /compact failure; an unrecognized status
            // cannot prove success or invent a failure reason.
            if (message.type === 'system' && message.subtype === 'status' && isCompactCommand) {
                const systemStatus = message as SDKSystemMessage;
                if (systemStatus.compact_result === 'failed') {
                    const reason = typeof systemStatus.compact_error === 'string'
                        ? systemStatus.compact_error.trim()
                        : '';
                    compactFailure = reason.length > 0 ? reason : 'Compaction failed';
                    logger.debug(`[claudeRemote] Compaction reported as failed: ${compactFailure}`);
                }
            }

            if (isCompactCommand && message.type === 'system' && message.subtype === 'compact_boundary'
                && message.session_id === observedSessionId && typeof message.uuid === 'string' && !!message.uuid
                && !(message as { parent_tool_use_id?: unknown }).parent_tool_use_id
                && (message as { isSidechain?: boolean }).isSidechain !== true) {
                compactBoundaryObserved = true;
            }

            // Handle result messages
            if (message.type === 'result') {
                resultSeq += 1;
                // A result for an earlier streamed prompt does not finish the
                // later prompts already in Claude's own queue.
                if (nativeResponse && message.session_id === expectedNativeId) {
                    const ids = Array.isArray(message.user_message_uuids) ? message.user_message_uuids : [message.user_message_uuid];
                    for (const id of ids) if (typeof id === 'string') pendingNativeResults.delete(id);
                }
                updateThinking(false);
                logger.debug(
                    `${debugPrefix} result #${resultSeq} received; scheduling next user message ` +
                    `(nextInFlight=${nextMessageFetchInFlight}, inputEnded=${inputEnded})`
                );

                if (resultSeq === 1 && specialCommand.type === null && initial) {
                    opts.onFirstResult?.(initial.message);
                }

                let completionEvent: string | undefined;
                if (isCompactCommand) {
                    const resultError = (message as { is_error?: boolean }).is_error === true
                        || (typeof message.subtype === 'string' && message.subtype !== 'success');
                    completionEvent = compactFailure
                        ? `Compaction failed: ${compactFailure}`
                        : resultError ? 'Compaction failed: Claude reported an error'
                        : compactBoundaryObserved && message.session_id === observedSessionId ? 'Compaction completed'
                        : 'Compaction receipt unconfirmed: no native compact boundary was reported';
                    logger.debug(`[claudeRemote] ${completionEvent}`);
                    isCompactCommand = false;
                    compactFailure = null;
                    compactBoundaryObserved = false;
                }

                inputIsolated = false;
                // Flush the result carrier before completion, then announce ready.
                await opts.onReady(completionEvent);
                for (const ready of [...stateWaiters]) ready();
                logger.debug(`${debugPrefix} onReady emitted for result #${resultSeq}`);

                // Pull next user message without blocking response stream processing.
                // Claude may emit autonomous async messages (e.g. scheduled tasks) after a result,
                // and we must keep consuming those messages immediately.
                scheduleNextMessage();
            }

            // Handle tool result
            if (message.type === 'user') {
                const msg = message as SDKUserMessage;
                if (msg.message.role === 'user' && Array.isArray(msg.message.content)) {
                    for (let c of msg.message.content) {
                        if (c.type === 'tool_result' && c.tool_use_id && opts.isAborted(c.tool_use_id)) {
                            logger.debug('[claudeRemote] Tool aborted, exiting claudeRemote');
                            logger.debug(`${debugPrefix} tool aborted via tool_result; exiting stream loop`);
                            return;
                        }
                    }
                }
            }
        }
        logger.debug(`${debugPrefix} response stream exhausted`);
    } catch (e) {
        if (e instanceof AbortError) {
            logger.debug(`[claudeRemote] Aborted`);
            // Ignore
        } else {
            logger.debug(`${debugPrefix} response stream error`, e);
            throw e;
        }
    } finally {
        inputEnded = true;
        inputController.abort();
        opts.signal?.removeEventListener('abort', abortInput);
        messages.end();
        logger.debug(
            `${debugPrefix} finally ` +
            `(streamMessages=${streamMessageSeq}, results=${resultSeq}, nextFetches=${nextMessageFetchSeq}, inputEnded=${inputEnded})`
        );
        updateThinking(false);
    }
}
