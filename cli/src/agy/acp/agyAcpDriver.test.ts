import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { realpathSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { buildAgyAcpArgs, buildAgyAcpEnv } from './agyAcpBackend'
import { agyAcpDriver, type AcpBackendLike } from './agyAcpDriver'
import { agyConversationDbPath, agyStoreFingerprint } from '../roomStartup'
import type { AgentMessage, AgentSessionConfig, PromptContent } from '@/agent/types'

function createFakeAcpBackend(options: {
    createdSessionId?: string
    loadedSessionId?: string
    loadError?: Error
    onPrompt?: (sessionId: string, content: PromptContent[], onUpdate: (msg: AgentMessage) => void) => Promise<void>
} = {}) {
    const newSession = vi.fn(async (_config: AgentSessionConfig) =>
        options.createdSessionId ?? '00000000-0000-4000-8000-000000000010'
    )
    const loadSession = vi.fn(async (config: AgentSessionConfig & { sessionId: string }) => {
        if (options.loadError) throw options.loadError
        return options.loadedSessionId ?? config.sessionId
    })
    const setMode = vi.fn(async (_sessionId: string, _modeId: string) => {})
    const setModel = vi.fn(async (_sessionId: string, _modelId: string) => {})
    const setConfigOption = vi.fn(async (_sessionId: string, _configId: string, _value: string) => {})
    const cancelPrompt = vi.fn(async (_sessionId: string) => {})
    const disconnect = vi.fn(async () => {})
    const prompt = vi.fn(async (sessionId: string, content: PromptContent[], onUpdate: (msg: AgentMessage) => void) => {
        if (options.onPrompt) {
            await options.onPrompt(sessionId, content, onUpdate)
        } else {
            onUpdate({ type: 'text', text: 'OK.' } as unknown as AgentMessage)
        }
    })

    const backend: AcpBackendLike = {
        initialize: vi.fn(async () => {}),
        supportsLoadSession: () => true,
        newSession,
        loadSession,
        setMode,
        setModel,
        setConfigOption,
        prompt,
        cancelPrompt,
        respondToPermission: vi.fn(async () => {}),
        onPermissionRequest: vi.fn(),
        disconnect,
    }

    return {
        backend,
        newSession,
        loadSession,
        prompt,
        setMode,
        setModel,
        setConfigOption,
        cancelPrompt,
        disconnect,
    }
}

describe('agyAcpBackend & agyAcpDriver', () => {
    let storeDir = ''

    afterEach(async () => {
        vi.unstubAllEnvs()
        if (storeDir) {
            await rm(storeDir, { recursive: true, force: true })
            storeDir = ''
        }
    })

    it('builds ACP env with file storage forced, workspace trust disabled, and SSH_* stripped', () => {
        const env = buildAgyAcpEnv({
            PATH: '/usr/bin',
            SSH_CONNECTION: '1.2.3.4 22',
            SSH_CLIENT: '1.2.3.4',
            SSH_TTY: '/dev/pts/0',
            HOME: '/Users/tester',
        })
        expect(env.GEMINI_FORCE_FILE_STORAGE).toBe('true')
        expect(env.AGY_ACP_DISABLE_WORKSPACE_TRUST).toBe('1')
        expect(env.SSH_CONNECTION).toBeUndefined()
        expect(env.SSH_CLIENT).toBeUndefined()
        expect(env.SSH_TTY).toBeUndefined()
    })

    it('builds ACP args with --stdio and --add-dir', () => {
        expect(buildAgyAcpArgs('/tmp/work')).toEqual(['acp', '--stdio', '--add-dir', '/tmp/work'])
    })

    it('eagerly creates an ACP session before prompts, injects Room instructions in _meta, and records roomMessageReads', async () => {
        storeDir = realpathSync(await mkdtemp(join(tmpdir(), 'agy-acp-driver-')))
        vi.stubEnv('HAPI_AGY_STORE_DIR', storeDir)
        const convId = '00000000-0000-4000-8000-000000000010'
        await mkdir(join(storeDir, 'conversations'), { recursive: true })
        await writeFile(agyConversationDbPath(convId, storeDir)!, 'db')

        const fake = createFakeAcpBackend({ createdSessionId: convId })
        type Batch = {
            message: string
            mode: { permissionMode?: 'always-proceed' | 'request-review'; model?: string; effort?: string }
            items?: Array<{ localId?: string | null }>
        }
        const pendingBatches: Array<Batch | null> = []
        let resolveNextBatch: ((batch: Batch | null) => void) | null = null
        const pushBatch = (batch: Batch | null) => {
            if (resolveNextBatch) {
                const r = resolveNextBatch
                resolveNextBatch = null
                r(batch)
            } else {
                pendingBatches.push(batch)
            }
        }

        const notePrompt = vi.fn()
        const observeAgy = vi.fn()
        const flushReads = vi.fn(async () => {})
        const emitMessagesConsumed = vi.fn()
        const sendAgentMessage = vi.fn()
        const sendSessionEvent = vi.fn()
        const onSessionFound = vi.fn()
        const onRoomStartupConfirmed = vi.fn(async () => {})
        const killState: { handler: (() => Promise<void>) | null } = { handler: null }

        const session = {
            path: '/tmp/work',
            sessionId: null,
            nativeRoomBinding: {
                namespace: 'default',
                roomId: 'room-1',
                commandId: 'cmd-1',
                memberId: 'mem-1',
                launchNonce: 'nonce-1',
                provider: 'agy' as const,
                workspace: '/tmp/work',
                machineId: 'mach-1',
                runnerGeneration: 'gen-1',
            },
            client: {
                rpcHandlerManager: { registerHandler: vi.fn() },
                getMetadata: () => ({ flavor: 'agy', agySessionId: convId }),
                updateMetadata: vi.fn(),
                updateAgentState: vi.fn(),
                sendAgentMessage,
                emitMessagesConsumed,
                roomMessageReads: {
                    notePrompt,
                    observeAgy,
                    discardPrompt: vi.fn(),
                    flush: flushReads,
                },
            },
            queue: {
                size: () => pendingBatches.length,
                waitForMessagesAndGetAsString: async () => {
                    if (pendingBatches.length > 0) {
                        return pendingBatches.shift() ?? null
                    }
                    return await new Promise<Batch | null>(resolve => {
                        resolveNextBatch = resolve
                    })
                },
            },
            getPermissionMode: () => 'always-proceed' as const,
            getModel: () => 'gemini-3.5-flash-low',
            getEffort: () => 'low',
            setKillHandler: (fn: () => Promise<void>) => {
                killState.handler = fn
            },
            onSessionFound,
            onRoomStartupConfirmed,
            onThinkingChange: vi.fn(),
            sendAgentMessage,
            sendSessionEvent,
            onRuntimeConfigChange: null,
        } as any

        const driverPromise = agyAcpDriver(session, {
            storeDir,
            createBackend: () => fake.backend,
            buildMcpBridge: async () => ({
                server: { url: 'http://127.0.0.1:0', toolNames: [], stop: () => {} },
                mcpServers: {
                    hapi: { command: 'node', args: ['bridge.mjs'], env: {} },
                },
            }),
            readNativeTitle: async () => null,
        })

        await vi.waitFor(() => expect(onRoomStartupConfirmed).toHaveBeenCalledWith(convId, agyStoreFingerprint(storeDir)))
        expect(fake.newSession).toHaveBeenCalledTimes(1)
        const sessionConfig = fake.newSession.mock.calls[0]?.[0]
        expect(sessionConfig?.cwd).toBe('/tmp/work')
        expect((sessionConfig?._meta as any)?.antigravity?.systemPrompt?.append).toContain('<agent_room_protocol')
        expect(fake.setMode).toHaveBeenCalledWith(convId, 'always-proceed')
        expect(fake.setModel).toHaveBeenCalledWith(convId, 'gemini-3.5-flash-low', { flavor: 'agy' })
        expect(fake.setConfigOption).toHaveBeenCalledWith(convId, 'thought_level', 'low')

        pushBatch({
            message: 'Hello Room Agent',
            mode: { permissionMode: 'always-proceed', model: 'gemini-3.5-flash-low', effort: 'low' },
            items: [{ localId: 'local-msg-1' }],
        })

        await vi.waitFor(() => expect(flushReads).toHaveBeenCalled())
        expect(observeAgy).toHaveBeenCalledWith(convId, { type: 'prompt', text: 'Hello Room Agent' })
        expect(emitMessagesConsumed).toHaveBeenCalledWith(['local-msg-1'])
        expect(notePrompt).toHaveBeenCalledWith('Hello Room Agent', ['local-msg-1'])
        expect(fake.prompt).toHaveBeenCalledWith(
            convId,
            [{ type: 'text', text: 'Hello Room Agent' }],
            expect.any(Function),
        )

        await killState.handler?.()
        pushBatch(null)
        await driverPromise
        expect(fake.disconnect).toHaveBeenCalled()
    })

    it('fails closed on Room resume when loadSession fails instead of creating a new session', async () => {
        storeDir = realpathSync(await mkdtemp(join(tmpdir(), 'agy-acp-driver-')))
        vi.stubEnv('HAPI_AGY_STORE_DIR', storeDir)
        const resumeId = '00000000-0000-4000-8000-000000000099'
        await mkdir(join(storeDir, 'conversations'), { recursive: true })
        await writeFile(agyConversationDbPath(resumeId, storeDir)!, 'db')
        const fp = agyStoreFingerprint(storeDir)

        const fake = createFakeAcpBackend({ loadError: new Error('Session not found') })
        const onRoomStartupConfirmed = vi.fn(async () => {})

        const session = {
            path: '/tmp/work',
            sessionId: resumeId,
            nativeRoomBinding: {
                namespace: 'default',
                roomId: 'room-1',
                commandId: 'cmd-2',
                memberId: 'mem-2',
                launchNonce: 'nonce-2',
                provider: 'agy' as const,
                workspace: '/tmp/work',
                machineId: 'mach-1',
                runnerGeneration: 'gen-1',
                resume: { nativeSessionId: resumeId, providerStoreFingerprint: fp },
            },
            client: {
                rpcHandlerManager: { registerHandler: vi.fn() },
                getMetadata: () => ({ flavor: 'agy' }),
                updateMetadata: vi.fn(),
                updateAgentState: vi.fn(),
                sendAgentMessage: vi.fn(),
                emitMessagesConsumed: vi.fn(),
                roomMessageReads: { notePrompt: vi.fn(), observeAgy: vi.fn() },
            },
            queue: {
                waitForMessagesAndGetAsString: async () => null,
            },
            getPermissionMode: () => 'always-proceed' as const,
            getModel: () => null,
            getEffort: () => null,
            setKillHandler: vi.fn(),
            onSessionFound: vi.fn(),
            onRoomStartupConfirmed,
            onThinkingChange: vi.fn(),
            onRuntimeConfigChange: null,
        } as any

        await expect(
            agyAcpDriver(session, {
                storeDir,
                createBackend: () => fake.backend,
                buildMcpBridge: async () => ({
                    server: { url: 'http://127.0.0.1:0', toolNames: [], stop: () => {} },
                    mcpServers: {},
                }),
                readNativeTitle: async () => null,
            })
        ).rejects.toThrow('Session not found')

        expect(fake.newSession).not.toHaveBeenCalled()
        expect(onRoomStartupConfirmed).not.toHaveBeenCalled()
    })
})
