import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import type { ApiSessionClient } from '@/api/apiSession';
import type { AgentState, Metadata } from '@/api/types';
import type { SessionBootstrapResult } from '@/agent/sessionFactory';
import { SharedCodexRoot, type RootHost } from './root';
import { codexPlanProposalId } from './plan';
import { RPC_METHODS } from '@hapi/protocol/rpcMethods';

type NativeTurn = { id: string; status: string; items: unknown[] };

vi.mock('../codexAppServerClient', () => ({
    CodexAppServerClient: class {
        initialized = false;
        thread = { id: 'thread', model: 'mock', turns: [] as NativeTurn[] };
        settings: Record<string, unknown> = { model: 'mock', collaborationMode: { mode: 'default' } };
        queue: Array<{ id: string; clientUserMessageId: unknown; input: unknown }> = [];
        notify?: (method: string, params: unknown) => void;
        abandoned?: () => void;
        setNotificationHandler(handler: typeof this.notify) { this.notify = handler; }
        setTransportAbandonedHandler(handler: (() => void) | null) { this.abandoned = handler ?? undefined; }
        setServerRequestHandler() {}
        async connect() {}
        async initialize() { this.initialized = true; }
        isInitialized() { return this.initialized; }
        async listSkills(params: { cwds: string[]; forceReload?: boolean }) { return { data: [{ cwd: params.cwds[0], skills: [
            { name: 'review', description: 'Review', enabled: true, path: '/private/review' },
            { name: 'disabled', description: 'Disabled', enabled: false, path: '/private/disabled' }
        ] }] }; }
        async disconnect() { this.initialized = false; }
        async request(method: string, params: Record<string, unknown> = {}) {
            if (method === 'thread/read' || method === 'thread/resume') return { ...this.settings, thread: structuredClone(this.thread) };
            if (method === 'thread/name/set' || method === 'thread/compact/start') return {};
            if (method === 'thread/list') return { data: [] };
            if (method === 'thread/queue/list') return { data: this.queue };
            if (method === 'thread/settings/update') {
                this.settings = { ...this.settings, ...params,
                    ...('serviceTier' in params ? { serviceTier: params.serviceTier ?? 'default' } : {}) };
                this.notify?.('thread/settings/updated', { threadId: 'thread', threadSettings: this.settings });
                return {};
            }
            if (method === 'thread/queue/add') {
                const entry = { id: `queued-${this.queue.length}`, clientUserMessageId: params.clientUserMessageId, input: params.input };
                this.queue.push(entry);
                return { queuedSubmission: entry };
            }
            if (method === 'turn/interrupt') {
                const turn = this.thread.turns.find(turn => turn.id === params.turnId);
                if (!turn || turn.status !== 'inProgress') throw new Error('Native turn is not active');
                turn.status = 'interrupted';
                this.notify?.('turn/completed', { threadId: params.threadId, turn: { id: turn.id, status: turn.status } });
                return {};
            }
            throw new Error(`Unexpected request: ${method}`);
        }
    },
    isIndeterminateError: () => false
}));
vi.mock('../utils/buildHapiMcpBridge', () => ({ buildHapiMcpBridge: async () => ({
    mcpServers: {}, server: { stop() {} }
}) }));

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
    try { for (const cleanup of cleanups.splice(0)) await cleanup(); }
    finally { vi.useRealTimers(); }
});

async function fixture(contextSetup?: import('@hapi/protocol/roomAgentPolicy').RoomCodexContextSetup) {
    const directory = await mkdtemp('/tmp/hapi-shared-root-');
    let state: AgentState = { steeringActive: true };
    let metadata: Metadata = { path: directory, host: 'test', flavor: 'codex' };
    let reconnect: (() => void) | null = null;
    const updateState = vi.fn((fn: (value: AgentState) => AgentState) => { state = fn(state); });
    const rpc = new Map<string, (raw: unknown) => Promise<unknown>>();
    const send = vi.fn();
    const session = {
        nativeRoomEnrollment: contextSetup ? {} : null,
        sessionId: 'sid', getMetadata: () => metadata,
        updateMetadata: (fn: (value: Metadata) => Metadata) => { metadata = fn(metadata); },
        updateAgentState: updateState, keepAlive() {},
        onUserMessage() {}, onCancelQueuedMessage() {}, onRetryQueuedMessage() {},
        onReconnect: (fn: (() => void) | null) => { reconnect = fn; },
        rpcHandlerManager: { registerHandler: (name: string, handler: (raw: unknown) => Promise<unknown>) => rpc.set(name, handler) },
        sendSessionEvent() {}, sendAgentMessage: send, emitSessionReady() {},
        sendUserMessage() {}, emitMessagesConsumed() {}, emitSteerIndeterminate() {}, syncNativeQueuedMessage() {},
        sendSessionDeath() {}, async flush() { return true; }, close() {}
    } as unknown as ApiSessionClient;
    const root = new SharedCodexRoot({ session, workingDirectory: directory,
        api: { getRoomContextSetup: async () => contextSetup } } as unknown as SessionBootstrapResult, {
        directory, generation: 'test', endpoint: 'mock', codexStoreFingerprint: 'a'.repeat(64), settingsFor: () => undefined,
        create: async () => { throw new Error('Unexpected root creation'); },
        end: async () => { throw new Error('Unexpected root archive'); }
    } satisfies RootHost);
    cleanups.push(async () => { await root.close(false); await rm(directory, { recursive: true, force: true }); });
    await root.prepare();
    if (contextSetup) root.config({ threadId: 'thread' });
    await root.bind('thread', { model: 'mock', thread: { turns: [] } }, false);
    const native = root.client as unknown as {
        initialized: boolean;
        thread: { id: string; turns: NativeTurn[] };
        queue: Array<{ id: string; clientUserMessageId: string; input: unknown }>;
        notify(method: string, params: unknown): void;
        abandoned(): void;
    };
    return { root, native, rpc, send, metadata: () => metadata, state: () => state, updateState, reconnect: () => reconnect?.() };
}

async function completePlan(f: Awaited<ReturnType<typeof fixture>>, status = 'completed') {
    await f.root.applySettings({ collaborationMode: 'plan' });
    const turn = { id: 'plan-turn', status: 'inProgress', items: [{ id: 'plan-item', type: 'plan', text: '# Implement me' }] };
    f.native.thread.turns.push(turn);
    f.native.notify('turn/started', { threadId: 'thread', turn: { id: turn.id } });
    f.native.notify('item/completed', { threadId: 'thread', turnId: turn.id, item: turn.items[0] });
    expect(f.state().codexPlanProposalId).toBeNull();
    turn.status = status;
    f.native.notify('turn/completed', { threadId: 'thread', turn: { id: turn.id, status } });
    await vi.waitFor(() => expect(f.send).toHaveBeenCalledWith(expect.objectContaining({ name: 'ExitPlanMode' }), expect.any(String)));
    return codexPlanProposalId('thread', turn.id, 'plan-item');
}

describe('shared plan actions', () => {
    it('confirms explicit Room defaults and clears a previously inherited Fast tier without starting a turn', async () => {
        const f = await fixture()
        await f.root.applySettings({ model: 'old-model', modelReasoningEffort: 'high', serviceTier: 'fast' })
        const result = await f.root.applySettings({ model: 'gpt-6-sol', modelReasoningEffort: 'medium', serviceTier: 'standard' })
        expect(result.applied).toMatchObject({ model: 'gpt-6-sol', modelReasoningEffort: 'medium', serviceTier: 'standard' })
        expect((f.native as unknown as { settings: unknown }).settings).toMatchObject({ model: 'gpt-6-sol', effort: 'medium', serviceTier: 'default' })
        expect(f.native.thread.turns).toEqual([])
        expect(f.native.queue).toEqual([])
    })

    it('reads the owner snapshot for cold setup and records the exact native configuration', async () => {
        const f = await fixture({nativeSessionId:'thread',revision:3,policy:{mode:'automatic',triggerPercent:80,reserveTokens:8000},model:'mock',windowTokens:258400})
        expect(f.root.config({threadId:'thread'})).toMatchObject({config:{model_auto_compact_token_limit:206720}})
        expect(f.metadata().nativeRoomCompactConfig).toEqual({nativeSessionId:'thread',model:'mock',policyRevision:3,tokenLimit:206720,source:'cold-resume'})
        expect(f.root.config({threadId:'unrelated'}).config).not.toHaveProperty('model_auto_compact_token_limit')
    })
    it('confirms maintenance only on the bound thread and matching completed turn', async () => {
        const f = await fixture({nativeSessionId:'thread',revision:1,policy:{mode:'off'},model:'mock',windowTokens:100000})
        const root = f.root as unknown as {command(text:string, localId:string):Promise<null>}
        await root.command('/compact', 'request')
        expect(f.metadata().nativeRoomCompaction).toMatchObject({localId:'request',state:'running'})
        f.native.notify('turn/started', {threadId:'thread',turn:{id:'compact-turn'}})
        f.native.notify('thread/compacted', {threadId:'sibling',turnId:'compact-turn'})
        f.native.notify('item/completed', {threadId:'thread',turnId:'compact-turn',item:{id:'boundary',type:'contextCompaction'}})
        await vi.waitFor(() => expect(f.send).toHaveBeenCalledWith(expect.objectContaining({type:'context_compacted'}), expect.any(String)))
        expect(f.metadata().nativeRoomCompaction?.state).toBe('running')
        f.native.notify('turn/completed', {threadId:'thread',turn:{id:'compact-turn',status:'completed'}})
        await vi.waitFor(() => expect(f.metadata().nativeRoomCompaction).toMatchObject({localId:'request',nativeSessionId:'thread',state:'completed'}))
    })

    it('reports Yolo only when native sandbox AND approval policy confirm it', async () => {
        const f = await fixture()
        f.root.acceptSettings({model:'mock',sandboxPolicy:{type:'dangerFullAccess'},approvalPolicy:'on-request'})
        const request=vi.spyOn(f.root.client,'request')
        await expect(f.root.applySettings({permissionMode:'yolo'})).resolves.toMatchObject({applied:{permissionMode:'yolo'}})
        expect(request).toHaveBeenCalledWith('thread/settings/update',expect.objectContaining({approvalPolicy:'never',sandboxPolicy:{type:'dangerFullAccess'}}))
        f.root.acceptSettings({model:'mock',sandboxPolicy:{type:'dangerFullAccess'},approvalPolicy:'on-request'})
        await expect(f.root.applySettings({model:'mock'})).resolves.toMatchObject({applied:{permissionMode:'default'}})
    })

    it('does not wait for a native notification when settings already match', async () => {
        const f = await fixture();
        f.native.notify('thread/settings/updated', { threadId: 'thread', threadSettings: {
            model: 'mock',
            collaborationMode: {
                mode: 'default',
                settings: { model: 'mock', reasoning_effort: null, developer_instructions: null }
            }
        } });
        const request = vi.spyOn(f.root.client, 'request');

        await expect(f.root.applySettings({ collaborationMode: 'default' })).resolves.toMatchObject({
            applied: { collaborationMode: 'default' }
        });
        expect(request.mock.calls.some(([method]) => method === 'thread/settings/update')).toBe(false);
    });

    it('applies remote change_title as metadata.name then lets native terminal rename win', async () => {
        const f = await fixture();
        const item = { id: 'title', type: 'mcpToolCall', server: 'hapi', tool: 'change_title',
            arguments: { title: 'Remote title' }, status: 'completed', result: { content: [], isError: false } };
        f.native.notify('item/completed', { threadId: 'thread', turnId: 'turn', item });
        await vi.waitFor(() => expect(f.metadata().name).toBe('Remote title'));
        f.native.notify('thread/name/updated', { threadId: 'thread', threadName: 'Terminal title' });
        await vi.waitFor(() => expect(f.metadata().name).toBe('Terminal title'));
        await f.root.refresh();
        expect(f.metadata().name).toBe('Terminal title');
    });

    it('preserves content while native turns, mode changes and disconnects withdraw controls', async () => {
        const f = await fixture();
        const id = await completePlan(f);
        expect(f.state().codexPlanProposalId).toBe(id);
        expect(f.state().requests).toEqual({});
        await f.root.applySettings({ collaborationMode: 'default' });
        expect(f.state().codexPlanProposalId).toBeNull();
        await f.root.applySettings({ collaborationMode: 'plan' });
        expect(f.state().codexPlanProposalId).toBe(id);
        f.native.initialized = false; f.native.abandoned();
        expect(f.state().codexPlanProposalId).toBeNull();
        await vi.waitFor(() => expect(f.state().codexPlanProposalId).toBe(id));
        f.native.notify('turn/started', { threadId: 'thread', turn: { id: 'new' } });
        f.native.notify('turn/completed', { threadId: 'thread', turn: { id: 'plan-turn', status: 'completed' } });
        expect(f.state().codexPlanProposalId).toBeNull();
        expect(f.send.mock.calls.some(([message]) => message.input?.plan === '# Implement me')).toBe(true);
    });

    it.each(['failed', 'interrupted'])('does not offer a proposal from a %s turn', async status => {
        const f = await fixture();
        await completePlan(f, status);
        await f.root.refresh();
        expect(f.state().codexPlanProposalId).toBeNull();
    });

    it('uses only the latest root turn when replaying history', async () => {
        const f = await fixture();
        const id = await completePlan(f);
        f.reconnect();
        await f.root.refresh();
        await vi.waitFor(() => expect(f.state().codexPlanProposalId).toBe(id));
        f.native.thread.turns.push({ id: 'new', status: 'completed', items: [] });
        await f.root.refresh();
        expect(f.state().codexPlanProposalId).toBeNull();
        f.native.notify('item/completed', { threadId: 'child', turnId: 'child-turn', item: { id: 'p', type: 'plan', text: 'child' } });
        expect(f.state().codexPlanProposalId).toBeNull();
    });

    it('switches mode and submits once across repeated Web actions and lost replies', async () => {
        const f = await fixture();
        await f.root.activate();
        const id = await completePlan(f);
        const action = () => f.rpc.get(RPC_METHODS.ImplementCodexPlan)!({ planId: id });
        const request = vi.spyOn(f.root.client, 'request');
        expect(await Promise.all([action(), action()])).toEqual([{ ok: true }, { ok: true }]);
        f.reconnect();
        expect(await action()).toEqual({ ok: true });
        expect(request.mock.calls.filter(([method]) => method === 'thread/queue/add')).toHaveLength(1);
        const settingsIndex = request.mock.calls.findIndex(([method]) => method === 'thread/settings/update');
        const queueIndex = request.mock.calls.findIndex(([method]) => method === 'thread/queue/add');
        expect(settingsIndex).toBeLessThan(queueIndex);
        expect(request.mock.calls[settingsIndex][1]).toMatchObject({ collaborationMode: { mode: 'default' } });
        expect(f.native.queue[0]).toMatchObject({ input: [{ type: 'text', text: 'Implement the plan.' }] });
        expect(f.state().codexPlanProposalId).toBeNull();
    });

    it('does not let a slow history snapshot resurrect a plan after native continuation', async () => {
        const f = await fixture();
        await completePlan(f);
        const request = f.root.client.request.bind(f.root.client);
        let release!: () => void;
        const blocked = new Promise<void>(resolve => { release = resolve; });
        let reading!: () => void;
        const started = new Promise<void>(resolve => { reading = resolve; });
        vi.spyOn(f.root.client, 'request').mockImplementation(async (method, params) => {
            const result = await request(method, params);
            if (method === 'thread/read' && (params as { includeTurns?: boolean }).includeTurns) {
                reading(); await blocked;
            }
            return result;
        });
        const refresh = f.root.refresh();
        await started;
        f.native.notify('turn/started', { threadId: 'thread', turn: { id: 'terminal-continued' } });
        release(); await refresh;
        expect(f.state().codexPlanProposalId).toBeNull();
    });

    it('does not change mode when native input appears during the action preflight', async () => {
        const f = await fixture();
        await f.root.activate();
        const id = await completePlan(f);
        const request = f.root.client.request.bind(f.root.client);
        const spy = vi.spyOn(f.root.client, 'request').mockImplementation(async (method, params) => {
            const result = await request(method, params);
            if (method === 'thread/queue/list') f.native.notify('turn/started', { threadId: 'thread', turn: { id: 'terminal' } });
            return result;
        });
        expect(await f.rpc.get(RPC_METHODS.ImplementCodexPlan)!({ planId: id })).toMatchObject({ ok: false, code: 'stale_plan' });
        expect(spy.mock.calls.some(([method]) => method === 'thread/settings/update')).toBe(false);
        expect(f.native.queue).toHaveLength(0);
    });

    it('rejects stale proposals and native activity arriving during the mode switch', async () => {
        const f = await fixture();
        await f.root.activate();
        const id = await completePlan(f);
        const action = (planId = id) => f.rpc.get(RPC_METHODS.ImplementCodexPlan)!({ planId });
        expect(await action('old')).toMatchObject({ ok: false, code: 'stale_plan' });
        const request = f.root.client.request.bind(f.root.client);
        vi.spyOn(f.root.client, 'request').mockImplementation(async (method, params) => {
            const result = await request(method, params);
            if (method === 'thread/settings/update') f.native.notify('turn/started', { threadId: 'thread', turn: { id: 'terminal' } });
            return result;
        });
        expect(await action()).toMatchObject({ ok: false, code: 'stale_plan' });
        expect(f.native.queue).toHaveLength(0);
    });

    it('does not resend an implementation with an unknown queue outcome', async () => {
        const f = await fixture();
        await f.root.activate();
        const id = await completePlan(f);
        const request = f.root.client.request.bind(f.root.client);
        const spy = vi.spyOn(f.root.client, 'request').mockImplementation(async (method, params) => {
            const result = await request(method, params);
            // An invalid response schema leaves delivery indeterminate even after acceptance.
            return method === 'thread/queue/add' ? {} : result;
        });
        const action = () => f.rpc.get(RPC_METHODS.ImplementCodexPlan)!({ planId: id });
        expect(await action()).toMatchObject({ ok: false, code: 'indeterminate' });
        f.native.queue = []; // Absence is not proof of cancellation or delivery.
        expect(await action()).toMatchObject({ ok: false, code: 'indeterminate' });
        expect(spy.mock.calls.filter(([method]) => method === 'thread/queue/add')).toHaveLength(1);
    });
});

describe('shared steering availability', () => {
    it('reconciles the exact native turn before abort when its start notification was missed', async () => {
        const f = await fixture();
        await f.root.activate();
        f.native.thread.turns = [{ id: 'native-active', status: 'inProgress', items: [] }];
        const request = vi.spyOn(f.root.client, 'request');
        await expect(f.rpc.get(RPC_METHODS.Abort)!({})).resolves.toBeUndefined();
        expect(request).toHaveBeenCalledWith('turn/interrupt', { threadId: 'thread', turnId: 'native-active' });
        expect(f.native.thread.turns[0].status).toBe('interrupted');
    });

    it('waits for a native turn starting just after HAPI reports thinking', async () => {
        const f = await fixture();
        await f.root.activate();
        setTimeout(() => {
            f.native.thread.turns = [{ id: 'slightly-late', status: 'inProgress', items: [] }];
            f.native.notify('turn/started', { threadId: 'thread', turn: { id: 'slightly-late' } });
        }, 50);
        const request = vi.spyOn(f.root.client, 'request');
        await expect(f.rpc.get(RPC_METHODS.Abort)!({})).resolves.toBeUndefined();
        expect(request).toHaveBeenCalledWith('turn/interrupt', { threadId: 'thread', turnId: 'slightly-late' });
    });

    it('rejects abort when no authoritative native turn exists', async () => {
        const f = await fixture();
        await f.root.activate();
        const request = vi.spyOn(f.root.client, 'request');
        await expect(f.rpc.get(RPC_METHODS.Abort)!({})).rejects.toThrow('No active native Codex turn');
        expect(request.mock.calls.some(([method]) => method === 'turn/interrupt')).toBe(false);
    });

    it('keeps idle sessions online without polling usage or publishing agent-state updates', async () => {
        const f = await fixture();
        const requests = vi.spyOn(f.root.client, 'request');
        const heartbeat = vi.spyOn(f.root.session, 'keepAlive');
        const updates = f.updateState.mock.calls.length;
        vi.useFakeTimers();

        await f.root.activate();
        await vi.advanceTimersByTimeAsync(5 * 60_000);

        expect(heartbeat).toHaveBeenCalled();
        expect(requests).not.toHaveBeenCalled();
        expect(f.updateState).toHaveBeenCalledTimes(updates);
    });

    it('publishes root turn transitions, ignores child turns, and clears on shutdown', async () => {
        const f = await fixture();
        expect(f.state().steeringActive).toBe(false);
        f.native.notify('turn/started', { threadId: 'thread', turn: { id: 'turn' } });
        expect(f.state().steeringActive).toBe(true);
        f.native.notify('turn/completed', { threadId: 'thread', turn: { id: 'old-turn' } });
        expect(f.state().steeringActive).toBe(true);
        f.native.notify('turn/completed', { threadId: 'thread', turn: { id: 'turn', status: 'completed' } });
        expect(f.state().steeringActive).toBe(false);
        f.native.notify('turn/started', { threadId: 'child', turn: { id: 'child-turn' } });
        expect(f.state().steeringActive).toBe(false);
        f.native.notify('turn/started', { threadId: 'thread', turn: { id: 'next' } });
        f.root.stopAccepting();
        expect(f.state().steeringActive).toBe(false);
    });

    it('reconciles native and Hub reconnects without publishing on every refresh', async () => {
        const f = await fixture();
        const updates = f.updateState.mock.calls.length;
        await f.root.refresh(); await f.root.refresh();
        expect(f.updateState).toHaveBeenCalledTimes(updates);
        f.native.thread.turns = [{ id: 'busy', status: 'inProgress', items: [] }];
        f.reconnect();
        await vi.waitFor(() => expect(f.state().steeringActive).toBe(true));
        f.native.initialized = false; f.native.abandoned();
        expect(f.state().steeringActive).toBe(false);
        await vi.waitFor(() => expect(f.state().steeringActive).toBe(true));
        f.native.thread.turns = [{ id: 'busy', status: 'completed', items: [] }];
        f.reconnect();
        await vi.waitFor(() => expect(f.state().steeringActive).toBe(false));
    });
});

it('reports only enabled skills for the bound root without paths or input', async () => {
    const f = await fixture(); await f.root.activate()
    const list = vi.spyOn(f.root.client, 'listSkills')
    expect(await f.rpc.get(RPC_METHODS.ListSkills)!({})).toEqual({ success: true, source: 'provider-api', skills: [{ name: 'review', description: 'Review' }] })
    await f.rpc.get(RPC_METHODS.ListSkills)!({})
    expect(list).toHaveBeenCalledTimes(2)
    expect(list.mock.calls.every(([input]) => input.forceReload === true)).toBe(true)
    list.mockResolvedValueOnce({data:[{cwd:'/other-workspace',skills:[]}]})
    expect(await f.rpc.get(RPC_METHODS.ListSkills)!({})).toEqual({success:false,error:'Native skill catalog unavailable'})
    expect(f.native.queue).toHaveLength(0)
})

describe('native session rename',()=>{it('targets its fixed Codex thread without a new turn',async()=>{const f=await fixture();const request=vi.spyOn(f.root.client,'request');await f.rpc.get(RPC_METHODS.RenameNativeSession)!({nativeSessionId:'thread',title:'Room - Alex'});expect(request).toHaveBeenCalledExactlyOnceWith('thread/name/set',{threadId:'thread',name:'Room - Alex'});expect(f.metadata()).toMatchObject({codexSessionId:'thread',nativeSessionTitle:'Room - Alex'});expect(f.native.queue).toHaveLength(0)})});
