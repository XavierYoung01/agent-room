import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { RPC_METHODS } from '@hapi/protocol/rpcMethods';
import { MessageQueue2 } from '@/utils/MessageQueue2';
import { Session } from './session';
import { NATIVE_ROOM_PROTOCOL_VERSION } from '@/rooms/nativeInstructions';
import type { EnhancedMode } from './loop';

// claudeRemote() wraps the actual Claude Agent SDK subprocess spawn (the
// external-process boundary for this launcher) -- mock it the same way
// cursorLegacyRemoteLauncher.test.ts mocks `spawn`, rather than mocking any
// internal collaborator.
const claudeRemoteMock = vi.fn();
const runner = vi.hoisted(()=>({notify:vi.fn()}));
const nativeHistory = vi.hoisted(() => ({ read: vi.fn() }));
vi.mock('@anthropic-ai/claude-agent-sdk', async importOriginal => ({
    ...await importOriginal<typeof import('@anthropic-ai/claude-agent-sdk')>(),
    getSessionMessages: nativeHistory.read
}));
vi.mock('@/runner/controlClient',()=>({notifyRunnerSessionStarted:runner.notify}));

vi.mock('./claudeRemote', () => ({
    claudeRemote: (opts: unknown) => claudeRemoteMock(opts)
}));

vi.mock('@/ui/logger', () => ({
    logger: {
        debug: vi.fn(),
        debugLargeJson: vi.fn(),
        warn: vi.fn(),
        error: vi.fn()
    }
}));

type RpcHandler = (params: unknown) => Promise<unknown> | unknown;

function makeClient() {
    const handlers = new Map<string, RpcHandler>();
    let agentState: Record<string, unknown> = {};
    return {
        handlers,
        rpcHandlerManager: {
            registerHandler: vi.fn((method: string, handler: RpcHandler) => {
                handlers.set(method, handler);
            })
        },
        updateMetadata: vi.fn(),
        updateAgentState: vi.fn((handler: (state: any) => any) => {
            agentState = handler(agentState);
        }),
        sendSessionEvent: vi.fn(),
        sendClaudeSessionMessage: vi.fn(),
        notePendingHubPromptEcho: vi.fn(),
        discardPendingHubPromptEcho: vi.fn(),
        discardPendingHubPromptEchoText: vi.fn(),
        sendAgentMessage: vi.fn(),
        keepAlive: vi.fn(),
        emitMessagesConsumed: vi.fn()
    };
}

function makeSession(queue: MessageQueue2<EnhancedMode>, client: ReturnType<typeof makeClient>): Session {
    return new Session({
        api: {} as never,
        client: client as never,
        path: '/tmp/project',
        logPath: '/tmp/log',
        sessionId: null,
        mcpServers: {},
        messageQueue: queue,
        onModeChange: vi.fn(),
        mode: 'remote',
        startedBy: 'runner',
        startingMode: 'remote',
        hookSettingsPath: '/tmp/hooks.json'
    });
}

// Fires the RPC handler registered for `switch` (mirrors a UI-triggered
// switch-to-local request). ClaudeRemoteLauncher.requestExit() sets
// `exitReason` synchronously before awaiting the abort, so calling this
// without awaiting it lets a test deterministically terminate the launcher's
// respawn loop from inside a claudeRemote() mock implementation.
function triggerSwitch(client: ReturnType<typeof makeClient>): void {
    const handler = client.handlers.get(RPC_METHODS.Switch);
    void handler?.(undefined);
}

// True once the launcher has sent the "give up on this message, drop it"
// banner (i.e. the immediate-failure cap fired at least once). Used as an
// *outcome-based* stop condition below, instead of a hardcoded call number --
// if a mutation changes when/whether the cap fires, the number of mock
// invocations before this becomes true changes too, so tests asserting an
// exact call count actually fail under that mutation rather than happening to
// reach the same hardcoded checkpoint regardless of production behavior.
function hasDropBanner(client: ReturnType<typeof makeClient>): boolean {
    return client.sendSessionEvent.mock.calls.some(
        ([event]: any[]) => typeof event?.message === 'string' && event.message.includes('Dropping the queued message')
    );
}

describe('claudeRemoteLauncher launch-failure recovery', () => {
    beforeEach(() => {
        claudeRemoteMock.mockReset();
        nativeHistory.read.mockReset().mockResolvedValue([]);
        process.stdin.isTTY = false;
        process.stdout.isTTY = false;
        process.env.CLAUDE_REMOTE_RESPAWN_BACKOFF_MS = '0';
    });

    afterEach(() => {
        delete process.env.CLAUDE_REMOTE_RESPAWN_BACKOFF_MS;
        delete process.env.HAPI_NATIVE_ROOM_BINDING;
    });

    it('flushes protocol metadata before Runner enrollment and first Room prompt', async () => {
        process.env.HAPI_NATIVE_ROOM_BINDING = '{}';
        const queue = new MessageQueue2<EnhancedMode>((mode) => JSON.stringify(mode));
        const client=makeClient();let metadata:any={path:process.cwd(),host:'private'},ack!:()=>void;
        const flush=new Promise<boolean>(resolve=>{ack=()=>resolve(true)});
        client.updateMetadata.mockImplementation(fn=>{metadata=fn(metadata)});
        Object.assign(client,{sessionId:'private-hapi',getMetadata:()=>metadata,flush:()=>flush});
        const session=makeSession(queue,client);
        runner.notify.mockImplementation(async()=>{
            expect(metadata.nativeRoomProtocolVersion).toBe(NATIVE_ROOM_PROTOCOL_VERSION);
            return {};
        });
        const input=vi.fn();
        claudeRemoteMock.mockImplementation(async(opts:any)=>{
            await opts.onSessionFound('private-native');
            input();triggerSwitch(client);
        });
        const {claudeRemoteLauncher}=await import('./claudeRemoteLauncher');
        const run=claudeRemoteLauncher(session);
        try {
            await vi.waitFor(()=>expect(metadata.nativeRoomProtocolVersion).toBe(NATIVE_ROOM_PROTOCOL_VERSION));
            expect(runner.notify).not.toHaveBeenCalled();expect(input).not.toHaveBeenCalled();
            ack();await run;
            expect(runner.notify).toHaveBeenCalledOnce();expect(input).toHaveBeenCalledOnce();
        } finally {ack();session.stopKeepAlive();runner.notify.mockReset()}
    });

    it('does not replay or respawn a native Room prompt after provider uncertainty', async () => {
        process.env.HAPI_NATIVE_ROOM_BINDING = '{}';
        const queue = new MessageQueue2<EnhancedMode>((mode) => JSON.stringify(mode));
        queue.push('native task', { permissionMode: 'default' }, 'native-delivery');
        const client = makeClient();
        const session = makeSession(queue, client);
        claudeRemoteMock.mockImplementation(async (opts: any) => {
            expect((await opts.nextMessage())?.message).toBe('native task');
            throw new Error('connection lost after provider read');
        });
        const { claudeRemoteLauncher } = await import('./claudeRemoteLauncher');
        await claudeRemoteLauncher(session);
        expect(claudeRemoteMock).toHaveBeenCalledTimes(1);
        expect(queue.size()).toBe(0);
        expect(client.sendSessionEvent.mock.calls.some(([event]) => event.message?.includes('No input was replayed'))).toBe(true);
        expect(session.nativeLaunchFailure).toBe('connection lost after provider read');
    });

    it('restores the dequeued message into the queue when claudeRemote throws before onReady', async () => {
        const queue = new MessageQueue2<EnhancedMode>((mode) => JSON.stringify(mode));
        queue.push('hello', { permissionMode: 'default' });

        const client = makeClient();
        const session = makeSession(queue, client);

        let callCount = 0;
        let queueSizeOnSecondAttempt: number | undefined;
        let restoredMessageText: string | undefined;

        claudeRemoteMock.mockImplementation(async (opts: any) => {
            callCount += 1;
            if (callCount === 1) {
                const msg = await opts.nextMessage();
                expect(msg?.message).toBe('hello');
                throw new Error('spawn failed');
            }

            // Second attempt: inspect queue state directly rather than
            // dequeuing again -- calling nextMessage() here would hang
            // forever under the pre-fix behavior, where the message was
            // silently dropped and nothing will ever push a new one.
            queueSizeOnSecondAttempt = session.queue.size();
            restoredMessageText = session.queue.queue[0]?.message;
            triggerSwitch(client);
            throw new Error('spawn failed again');
        });

        const { claudeRemoteLauncher } = await import('./claudeRemoteLauncher');
        await claudeRemoteLauncher(session);

        expect(callCount).toBe(2);
        // The message that was already dequeued+acked on attempt 1 must be
        // restored to the queue before attempt 2, not silently dropped.
        expect(queueSizeOnSecondAttempt).toBe(1);
        expect(restoredMessageText).toBe('hello');
    });

    it('sends the result carrier before compact completion and ready', async () => {
        const queue = new MessageQueue2<EnhancedMode>((mode) => JSON.stringify(mode));
        queue.push('/compact', { permissionMode: 'default' });

        const client = makeClient();
        const session = makeSession(queue, client);
        const wireOrder: string[] = [];

        client.sendClaudeSessionMessage.mockImplementation((logMessage: any) => {
            if (logMessage.type === 'system' && logMessage.subtype === 'turn_duration') {
                wireOrder.push('result');
            }
        });
        client.sendSessionEvent.mockImplementation((event: any) => {
            if (event?.type === 'message' && event.message === 'Compaction completed') {
                wireOrder.push('completion');
            }
            if (event?.type === 'ready') {
                wireOrder.push('ready');
            }
        });

        claudeRemoteMock.mockImplementation(async (opts: any) => {
            const input = await opts.nextMessage();
            expect(input?.message).toBe('/compact');
            opts.onMessage({
                type: 'result',
                subtype: 'success',
                num_turns: 1,
                total_cost_usd: 0,
                duration_ms: 1,
                duration_api_ms: 1,
                is_error: false,
                session_id: 's-1'
            });
            await opts.onReady('Compaction completed');
            triggerSwitch(client);
        });

        const { claudeRemoteLauncher } = await import('./claudeRemoteLauncher');
        await claudeRemoteLauncher(session);

        expect(wireOrder).toEqual(['result', 'completion', 'ready']);
    });

    it('restores a joined batch as separate items with each original localId and order preserved', async () => {
        // MessageQueue2.collectBatch() joins same-mode messages into a single
        // `message` string for the SDK (`sameModeMessages.join('\n')`), but
        // still tracks each original item's localId for the ack it fires.
        // Restoring the joined string as one new queue item would silently
        // drop both original localIds, orphaning the retried prompt from its
        // hub row (and from cancel-by-localId). The restore must unshift each
        // original item individually, in reverse order, so the queue ends up
        // with the same two items in the same order with their own localIds
        // intact.
        const queue = new MessageQueue2<EnhancedMode>((mode) => JSON.stringify(mode));
        queue.push('first', { permissionMode: 'default' }, 'local-id-1');
        queue.push('second', { permissionMode: 'default' }, 'local-id-2');

        const client = makeClient();
        const session = makeSession(queue, client);

        let callCount = 0;
        let queueItemsOnSecondAttempt: Array<{ message: string; localId: string | undefined }> | undefined;

        claudeRemoteMock.mockImplementation(async (opts: any) => {
            callCount += 1;
            if (callCount === 1) {
                const msg = await opts.nextMessage();
                // Joined for the SDK, as before -- this part of the contract
                // does not change.
                expect(msg?.message).toBe('first\nsecond');
                throw new Error('spawn failed');
            }

            queueItemsOnSecondAttempt = session.queue.queue.map((item) => ({
                message: item.message,
                localId: item.localId
            }));
            triggerSwitch(client);
            throw new Error('spawn failed again');
        });

        const { claudeRemoteLauncher } = await import('./claudeRemoteLauncher');
        await claudeRemoteLauncher(session);

        expect(callCount).toBe(2);
        expect(queueItemsOnSecondAttempt).toEqual([
            { message: 'first', localId: 'local-id-1' },
            { message: 'second', localId: 'local-id-2' }
        ]);
    });

    it('applies backoff between immediate failures and drops the message after repeated immediate failures instead of spinning forever', async () => {
        const queue = new MessageQueue2<EnhancedMode>((mode) => JSON.stringify(mode));
        const client = makeClient();
        const session = makeSession(queue, client);

        const BACKOFF_MS = 50;
        process.env.CLAUDE_REMOTE_RESPAWN_BACKOFF_MS = String(BACKOFF_MS);

        let callCount = 0;
        const SAFETY_CUTOFF = 20;

        claudeRemoteMock.mockImplementation(async () => {
            callCount += 1;
            if (hasDropBanner(client) || callCount > SAFETY_CUTOFF) {
                // Outcome-based stop: the cap already fired on a previous
                // attempt (proven by the drop banner), or the safety valve
                // tripped because it never did.
                triggerSwitch(client);
            }
            throw new Error('deterministic launch failure');
        });

        const start = Date.now();
        const { claudeRemoteLauncher } = await import('./claudeRemoteLauncher');
        await claudeRemoteLauncher(session);
        const elapsed = Date.now() - start;

        // 3 consecutive immediate failures hit the cap and drop the message
        // on call 3 (2 backoff waits happen first, between calls 1->2 and
        // 2->3; the cap-triggered drop on call 3 does not itself back off).
        // Call 4 observes the drop banner and ends the test. This is an
        // exact count, not a loose upper bound -- if the cap value or the
        // reachedReadyThisAttempt gating regresses, this number changes.
        expect(callCount).toBe(4);
        expect(elapsed).toBeGreaterThanOrEqual(2 * BACKOFF_MS);
        expect(elapsed).toBeLessThan(5_000);

        const messages = client.sendSessionEvent.mock.calls.map(([event]: any[]) => event);
        const dropBanner = messages.find(
            (event: any) => typeof event.message === 'string' && event.message.includes('Dropping the queued message')
        );
        expect(dropBanner).toBeDefined();
        expect(dropBanner!.message).toContain('3 times in a row');
    });

    it('resets the immediate-failure streak once onReady fires even if that same attempt later throws', async () => {
        const queue = new MessageQueue2<EnhancedMode>((mode) => JSON.stringify(mode));
        const client = makeClient();
        const session = makeSession(queue, client);

        let callCount = 0;
        const SAFETY_CUTOFF = 20;

        claudeRemoteMock.mockImplementation(async (opts: any) => {
            callCount += 1;

            if (hasDropBanner(client) || callCount > SAFETY_CUTOFF) {
                triggerSwitch(client);
                throw new Error('ending test');
            }

            if (callCount === 1) {
                // Immediate failure, never reaches ready.
                throw new Error('first attempt failure');
            }
            if (callCount === 2) {
                // Reaches onReady this attempt (a real turn happened), then
                // still throws -- this must reset the immediate-failure
                // streak, because the failure is no longer "immediate".
                opts.onReady();
                throw new Error('second attempt failure post-ready');
            }

            // A brand new streak of deterministic immediate failures begins
            // here. If call 2's reset did not happen, the streak would
            // already be at 2 after call 2 and the cap would fire one call
            // sooner.
            throw new Error('post-reset streak failure');
        });

        const { claudeRemoteLauncher } = await import('./claudeRemoteLauncher');
        await claudeRemoteLauncher(session);

        // call 1 = 1 immediate failure (streak -> 1)
        // call 2 = reaches onReady, then throws -> streak resets to 0 (NOT
        //   counted as an immediate failure despite throwing)
        // calls 3-5 = a fresh streak of 3 immediate failures -> cap fires on
        //   call 5, drop banner sent
        // call 6 = observes the drop banner and ends the test
        // This is an exact count: if the reset in call 2 did not happen, the
        // cap would fire on call 4 instead (5 total calls, not 6).
        expect(callCount).toBe(6);
    });

    it('resets the immediate-failure streak on a successful attempt that delivers a message but never reaches onReady', async () => {
        // claudeRemote.ts's /clear handling delivers the queued message to
        // the SDK (a real nextMessage() call, not a no-op park), then calls
        // onSessionReset()/onCompletionEvent() and returns successfully --
        // WITHOUT ever calling onReady(). onReady alone can't tell that apart
        // from a trivial no-op completion (the park-then-return-null case the
        // livelock fix guards against), so the reset must also fire on
        // "a message was actually delivered this attempt", not only on
        // "onReady fired this attempt".
        const queue = new MessageQueue2<EnhancedMode>((mode) => JSON.stringify(mode));
        queue.push('/clear', { permissionMode: 'default' });

        const client = makeClient();
        const session = makeSession(queue, client);

        let callCount = 0;
        const SAFETY_CUTOFF = 20;

        claudeRemoteMock.mockImplementation(async (opts: any) => {
            callCount += 1;

            if (hasDropBanner(client) || callCount > SAFETY_CUTOFF) {
                triggerSwitch(client);
                throw new Error('ending test');
            }

            if (callCount === 1) {
                // Immediate failure, never reaches ready.
                throw new Error('first attempt failure');
            }
            if (callCount === 2) {
                // Immediate failure again -- streak is now 2, one away from
                // the cap.
                throw new Error('second attempt failure');
            }
            if (callCount === 3) {
                // Mirrors claudeRemote.ts's /clear handling: the message is
                // delivered (a real nextMessage() call), then the attempt
                // returns successfully without calling onReady.
                await opts.nextMessage();
                return;
            }

            // A brand new streak of deterministic immediate failures begins
            // here. If call 3's successful /clear did not reset the streak,
            // it would still be at 2 and this single failure would already
            // hit the cap.
            throw new Error('post-clear streak failure');
        });

        const { claudeRemoteLauncher } = await import('./claudeRemoteLauncher');
        await claudeRemoteLauncher(session);

        // call 1, 2 = 2 immediate failures (streak -> 2)
        // call 3 = delivers /clear, completes successfully without onReady ->
        //   streak resets to 0
        // calls 4-6 = a fresh streak of 3 immediate failures -> cap fires on
        //   call 6, drop banner sent
        // call 7 = observes the drop banner and ends the test
        // This is an exact count: if call 3 did not reset the streak, the cap
        // would fire on call 4 instead (5 total calls, not 7), and the drop
        // banner would falsely claim "3 times in a row" after just 1 failure
        // past the successful /clear.
        expect(callCount).toBe(7);
    });

    it('does not livelock when an isolated message repeatedly hits a deterministic launch failure', async () => {
        // Reproduces the hostile-review probe: an isolated message (e.g.
        // /compact, /clear) that keeps hitting a deterministic launch
        // failure oscillates between two nextMessage() shapes every other
        // attempt -- parked into `pending` (returns null, attempt ends
        // without throwing) vs. handed to the SDK from `pending` (attempt
        // throws). If the immediate-failure streak were reset on every
        // non-throwing attempt (rather than gated on reachedReadyThisAttempt),
        // this oscillation would reset the streak every other attempt and the
        // cap would never fire.
        const queue = new MessageQueue2<EnhancedMode>((mode) => JSON.stringify(mode));
        queue.pushIsolateAndClear('/compact', { permissionMode: 'default' });

        const client = makeClient();
        const session = makeSession(queue, client);

        let callCount = 0;
        const SAFETY_CUTOFF = 20;

        claudeRemoteMock.mockImplementation(async (opts: any) => {
            callCount += 1;

            if (hasDropBanner(client) || callCount > SAFETY_CUTOFF) {
                // Outcome-based stop: cap already fired (or the safety valve
                // tripped because it never did) -- stop here instead of
                // hanging on session.queue.waitForMessagesAndGetAsString()
                // blocking forever on the now-empty, non-closed queue.
                triggerSwitch(client);
                throw new Error('ending test');
            }

            // Mirror claudeRemote.ts's real "get initial message" step
            // (`initial = await opts.nextMessage(); if (!initial) return;`)
            // instead of a scripted per-call script, so the actual
            // pending/isolate parking logic in claudeRemoteLauncher.ts's
            // nextMessage() drives the oscillation, exactly as it does live.
            const initial = await opts.nextMessage();
            if (!initial) {
                return;
            }
            throw new Error('deterministic launch failure');
        });

        const { claudeRemoteLauncher } = await import('./claudeRemoteLauncher');
        await claudeRemoteLauncher(session);

        // Must terminate via the cap+drop path well under the safety cutoff
        // -- if the reset gating regresses, this livelocks the
        // immediate-failure counter at 1<->0 forever and hits the cutoff
        // instead (the probe that found this bug observed 25 attempts with
        // the cap never firing).
        expect(callCount).toBeLessThan(SAFETY_CUTOFF);
        expect(hasDropBanner(client)).toBe(true);
    });
    it('fences the first native Room input before any consumed acknowledgement', async () => {
        process.env.HAPI_NATIVE_ROOM_BINDING = '{}';
        const queue = new MessageQueue2<EnhancedMode>(mode => JSON.stringify(mode));
        let invoked = false;
        const client = Object.assign(makeClient(), { nativeRoomEnrollment: {},
            setSteerDeliveryState: vi.fn(async (_ids: string[], _state: string) => !invoked),
            emitSteerIndeterminate: vi.fn() });
        client.emitMessagesConsumed.mockImplementation(() => { invoked = true; });
        const session = makeSession(queue, client);
        queue.push('first native task', { permissionMode: 'bypassPermissions' }, 'delivery-first');
        const delivered: string[] = [];
        claudeRemoteMock.mockImplementation(async (opts: any) => {
            const first = await opts.nextMessage();
            delivered.push(first.message);
            opts.onMessage({ type: 'user', uuid: first.uuid, message: { role: 'user', content: first.message } });
            triggerSwitch(client);
        });
        const { claudeRemoteLauncher } = await import('./claudeRemoteLauncher');
        try { await claudeRemoteLauncher(session); } finally { session.stopKeepAlive(); }
        expect(delivered).toEqual(['first native task']);
        expect(client.setSteerDeliveryState).toHaveBeenCalledWith(['delivery-first'], 'dispatching');
        expect(session.nativeLaunchFailure).toBeNull();
        expect(client.emitMessagesConsumed).not.toHaveBeenCalled();
        expect(client.emitSteerIndeterminate).not.toHaveBeenCalled();
        expect(claudeRemoteMock).toHaveBeenCalledTimes(1);
    });

    it('keeps an acknowledged model change on the current Room stream and fences the queued input once', async () => {
        const queue = new MessageQueue2<EnhancedMode>(mode => JSON.stringify(mode));
        const client = Object.assign(makeClient(), { nativeRoomEnrollment: {},
            setSteerDeliveryState: vi.fn(async () => true), emitSteerIndeterminate: vi.fn() });
        const session = makeSession(queue, client);
        const mode = { permissionMode: 'bypassPermissions' } as const;
        const updated = { ...mode, model: 'opus', effort: 'high' };
        const applyModelSettings = vi.fn(async () => {
            expect(client.setSteerDeliveryState).toHaveBeenCalledTimes(1);
            return true;
        });
        queue.push('first', mode, 'first');
        claudeRemoteMock.mockImplementation(async opts => {
            await opts.nextMessage();
            queue.push('pending', updated, 'pending');
            const next = await opts.nextMessage({ applyModelSettings });
            triggerSwitch(client);
            expect(next).toMatchObject({ message: 'pending', mode: updated });
        });
        const { claudeRemoteLauncher } = await import('./claudeRemoteLauncher');
        try { await claudeRemoteLauncher(session); } finally { session.stopKeepAlive(); }
        expect(applyModelSettings).toHaveBeenCalledExactlyOnceWith(updated);
        expect(claudeRemoteMock).toHaveBeenCalledTimes(1);
        expect(client.setSteerDeliveryState.mock.calls).toEqual([
            [['first'], 'dispatching'], [['pending'], 'dispatching'],
        ]);
    });

    it('tracks multiple native streamed batches by UUID and holds only unconfirmed input after a result and disconnect', async () => {
        process.env.HAPI_NATIVE_ROOM_BINDING = '{}';
        const queue = new MessageQueue2<EnhancedMode>(mode => JSON.stringify(mode));
        const client = Object.assign(makeClient(), { nativeRoomEnrollment: {},
            setSteerDeliveryState: vi.fn(async (_ids: string[], _state: string) => true), emitSteerIndeterminate: vi.fn((_ids: string[]) => {}) });
        const session = makeSession(queue, client);
        queue.push('first', { permissionMode: 'default' }, 'a');
        claudeRemoteMock.mockImplementation(async (opts: any) => {
            expect(opts.continuousInput).toBe(true);
            const first = await opts.nextMessage();
            opts.onMessage({ type: 'user', uuid: first.uuid, message: { role: 'user', content: 'first' } });
            queue.push('second', { permissionMode: 'default' }, 'b');
            await opts.nextMessage();
            await opts.onReady(); // Must not clear the still-unconfirmed second input.
            queue.push('third', { permissionMode: 'default' }, 'c');
            const third = await opts.nextMessage();
            opts.onMessage({ type: 'user', uuid: third.uuid, message: { role: 'user', content: 'third' } });
            throw new Error('native transport lost');
        });
        const { claudeRemoteLauncher } = await import('./claudeRemoteLauncher');
        try { await claudeRemoteLauncher(session); }
        finally { session.stopKeepAlive(); }
        expect(claudeRemoteMock).toHaveBeenCalledTimes(1);
        expect(client.emitSteerIndeterminate.mock.calls).toEqual([[['b']]]);
        expect(client.setSteerDeliveryState.mock.calls.map(([ids]) => ids)).toEqual([['a'], ['b'], ['c']]);
        expect(queue.size()).toBe(0);
    });

    it.each([
        ['completed', true],
        ['cancelled', false]
    ] as const)('settles a streamed command only after Claude reports %s', async (state, consumed) => {
        process.env.HAPI_NATIVE_ROOM_BINDING = '{}';
        const queue = new MessageQueue2<EnhancedMode>(mode => JSON.stringify(mode));
        const client = Object.assign(makeClient(), { nativeRoomEnrollment: {}, sessionId: 'hapi-session',
            setSteerDeliveryState: vi.fn(async () => true), emitSteerIndeterminate: vi.fn() });
        const session = makeSession(queue, client);
        session.onSessionFound('native-session');
        queue.push('queued Room input', { permissionMode: 'default' }, 'delivery-id');
        claudeRemoteMock.mockImplementation(async (opts: any) => {
            const prompt = await opts.nextMessage();
            expect(client.emitMessagesConsumed).not.toHaveBeenCalled();
            opts.onMessage({ type: 'command_lifecycle', session_id: 'other-session', command_uuid: prompt.uuid, state });
            expect(client.emitMessagesConsumed).not.toHaveBeenCalled();
            expect(client.emitSteerIndeterminate).not.toHaveBeenCalled();
            opts.onMessage({ type: 'command_lifecycle', session_id: 'native-session', command_uuid: prompt.uuid, state });
            triggerSwitch(client);
        });
        const { claudeRemoteLauncher } = await import('./claudeRemoteLauncher');
        try { await claudeRemoteLauncher(session); } finally { session.stopKeepAlive(); }
        expect(client.emitMessagesConsumed).toHaveBeenCalledTimes(consumed ? 1 : 0);
        expect(client.emitSteerIndeterminate.mock.calls).toEqual(consumed ? [] : [[['delivery-id']]]);
    });

    it('acknowledges a committed streamed input before completion and does not hold it again on disconnect', async () => {
        process.env.HAPI_NATIVE_ROOM_BINDING = '{}';
        const queue = new MessageQueue2<EnhancedMode>(mode => JSON.stringify(mode));
        const client = Object.assign(makeClient(), { nativeRoomEnrollment: {}, sessionId: 'hapi-session',
            setSteerDeliveryState: vi.fn(async () => true), emitSteerIndeterminate: vi.fn() });
        const session = makeSession(queue, client);
        session.onSessionFound('native-session');
        queue.push('committed Room input', { permissionMode: 'default' }, 'delivery-id');
        claudeRemoteMock.mockImplementation(async (opts: any) => {
            const prompt = await opts.nextMessage();
            nativeHistory.read.mockResolvedValue([{ type: 'user', session_id: 'native-session',
                uuid: prompt.uuid, parent_tool_use_id: null,
                message: { role: 'user', content: prompt.message } }]);
            opts.onMessage({ type: 'command_lifecycle', session_id: 'native-session',
                command_uuid: prompt.uuid, state: 'started' });
            await vi.waitFor(() => expect(client.emitMessagesConsumed).toHaveBeenCalledWith(['delivery-id']));
            throw new Error('later native transport disconnect');
        });
        const { claudeRemoteLauncher } = await import('./claudeRemoteLauncher');
        try { await claudeRemoteLauncher(session); } finally { session.stopKeepAlive(); }
        expect(nativeHistory.read).toHaveBeenCalledWith('native-session', { dir: '/tmp/project' });
        expect(client.emitMessagesConsumed).toHaveBeenCalledTimes(1);
        expect(client.emitSteerIndeterminate).not.toHaveBeenCalled();
        expect(queue.size()).toBe(0);
        expect(claudeRemoteMock).toHaveBeenCalledTimes(1);
    });

    it('does not borrow a replacement enrollment credential for an older in-flight input', async () => {
        process.env.HAPI_NATIVE_ROOM_BINDING = '{}';
        let token = 'original-credential';
        const queue = new MessageQueue2<EnhancedMode>(mode => JSON.stringify(mode));
        const client = Object.assign(makeClient(), { nativeRoomEnrollment: {
            readIdentity: () => ({ token, nativeSessionKey: 'native-session', provider: 'claude' as const })
        }, sessionId: 'hapi-session', setSteerDeliveryState: vi.fn(async () => true), emitSteerIndeterminate: vi.fn() });
        const session = makeSession(queue, client);
        session.onSessionFound('native-session');
        queue.push('original input', { permissionMode: 'default' }, 'delivery-original');
        claudeRemoteMock.mockImplementation(async (opts: any) => {
            const prompt = await opts.nextMessage();
            token = 'replacement-credential';
            opts.onMessage({ type: 'command_lifecycle', session_id: 'native-session', command_uuid: prompt.uuid, state: 'completed' });
            triggerSwitch(client);
        });
        const { claudeRemoteLauncher } = await import('./claudeRemoteLauncher');
        try { await claudeRemoteLauncher(session); } finally { session.stopKeepAlive(); }
        expect(client.emitMessagesConsumed).not.toHaveBeenCalled();
        expect(client.emitSteerIndeterminate).toHaveBeenCalledExactlyOnceWith(['delivery-original']);
        expect(queue.size()).toBe(0);
    });

    it('holds a streamed command when Claude reports an API error without a lifecycle result', async () => {
        process.env.HAPI_NATIVE_ROOM_BINDING = '{}';
        const queue = new MessageQueue2<EnhancedMode>(mode => JSON.stringify(mode));
        const client = Object.assign(makeClient(), { nativeRoomEnrollment: {}, sessionId: 'hapi-session',
            setSteerDeliveryState: vi.fn(async () => true), emitSteerIndeterminate: vi.fn() });
        const session = makeSession(queue, client);
        session.onSessionFound('native-session');
        queue.push('queued Room input', { permissionMode: 'default' }, 'delivery-id');
        claudeRemoteMock.mockImplementation(async (opts: any) => {
            const prompt = await opts.nextMessage();
            opts.onMessage({ type: 'result', session_id: 'native-session', is_error: true,
                api_error_status: 429, user_message_uuids: [prompt.uuid] });
            triggerSwitch(client);
        });
        const { claudeRemoteLauncher } = await import('./claudeRemoteLauncher');
        try { await claudeRemoteLauncher(session); } finally { session.stopKeepAlive(); }
        expect(client.emitMessagesConsumed).not.toHaveBeenCalled();
        expect(client.emitSteerIndeterminate.mock.calls).toEqual([[['delivery-id']]]);
    });

    it('resumes the same native session with the parked settings and original input order', async () => {
        const queue = new MessageQueue2<EnhancedMode>(mode => JSON.stringify(mode));
        const client = Object.assign(makeClient(), { nativeRoomEnrollment: {},
            setSteerDeliveryState: vi.fn(async (_ids: string[], _state: string) => true), emitSteerIndeterminate: vi.fn((_ids: string[]) => {}) });
        const session = makeSession(queue, client);
        const initial = { permissionMode: 'default', model: 'opus', effort: 'high' } as const;
        const parked = { ...initial, effort: 'medium' } as const;
        queue.push('initial', initial, 'a');
        const applyModelSettings = vi.fn(async () => false);
        let attempts = 0;
        claudeRemoteMock.mockImplementation(async (opts: any) => {
            if (++attempts === 2) {
                expect(opts.bootstrapMode).toEqual(parked);
                expect(opts.sessionId).toBe(session.sessionId);
                expect(await opts.nextMessage()).toMatchObject({ message: 'new mode', mode: parked });
                expect(await opts.nextMessage()).toMatchObject({ message: 'later', mode: parked });
                triggerSwitch(client);
                return;
            }
            expect(await opts.nextMessage()).toMatchObject({ message: 'initial' });
            queue.push('new mode', parked, 'b');
            let release!: () => void;
            const boundary = new Promise<void>(resolve => { release = resolve; });
            let settled = false;
            const next = opts.nextMessage({ signal: new AbortController().signal, waitForIdle: () => boundary, applyModelSettings })
                .then((value: unknown) => { settled = true; return value; });
            await vi.waitFor(() => expect(applyModelSettings).toHaveBeenCalledExactlyOnceWith(parked));
            expect(settled).toBe(false);
            expect(client.setSteerDeliveryState.mock.calls.map(call => call[0])).toEqual([['a']]);
            queue.push('later', parked, 'c');
            release(); expect(await next).toBeNull();
        });
        const { claudeRemoteLauncher } = await import('./claudeRemoteLauncher');
        try { await claudeRemoteLauncher(session); } finally { session.stopKeepAlive(); }
        expect(claudeRemoteMock).toHaveBeenCalledTimes(2);
        expect(client.setSteerDeliveryState.mock.calls.map(call => call[0])).toEqual([['a'], ['b'], ['c']]);
    });

    it.each([false, true])('keeps compact and its settings behind the idle boundary (model change: %s)', async change => {
        const queue = new MessageQueue2<EnhancedMode>(mode => JSON.stringify(mode));
        const mode = { permissionMode: 'default' as const };
        const client = Object.assign(makeClient(), { nativeRoomEnrollment: {},
            setSteerDeliveryState: vi.fn(async () => true), emitSteerIndeterminate: vi.fn() });
        const session = makeSession(queue, client);
        queue.push('initial', mode, 'a');
        claudeRemoteMock.mockImplementation(async (opts: any) => {
            await opts.nextMessage();
            queue.push('follow-up', mode, 'b');
            queue.unshiftIsolated('/compact keep decisions', change ? { ...mode, model: 'opus' } : mode, 'compact');
            let release!: () => void;
            const boundary = new Promise<void>(resolve => { release = resolve; });
            const waitForIdle = vi.fn(() => boundary);
            const applyModelSettings = vi.fn(async () => true);
            const compact = opts.nextMessage({ signal: new AbortController().signal, waitForIdle, applyModelSettings });
            await vi.waitFor(() => expect(waitForIdle).toHaveBeenCalledOnce());
            expect(client.setSteerDeliveryState).toHaveBeenCalledTimes(1);
            expect(applyModelSettings).not.toHaveBeenCalled();
            release();
            expect(await compact).toMatchObject({ message: '/compact keep decisions', isolate: true });
            expect(applyModelSettings).toHaveBeenCalledTimes(change ? 1 : 0);
            expect(await opts.nextMessage({ applyModelSettings })).toMatchObject({ message: 'follow-up' });
            triggerSwitch(client);
        });
        const { claudeRemoteLauncher } = await import('./claudeRemoteLauncher');
        try { await claudeRemoteLauncher(session); } finally { session.stopKeepAlive(); }
        expect(claudeRemoteMock).toHaveBeenCalledOnce();
        expect(client.notePendingHubPromptEcho.mock.calls.map(call => call[1])).toEqual([['a'], ['compact'], ['b']]);
    });

});
