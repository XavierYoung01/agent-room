import { convertAgentMessage } from '@/agent/messageConverter'
import { registerNativeSessionRename } from '@/agent/nativeSessionRename'
import { PermissionAdapter } from '@/agent/permissionAdapter'
import type {
    AgentMessage,
    AgentSessionConfig,
    AgentSessionConfigOptionDescriptor,
    AgentSessionModelsMetadata,
    McpServerStdio,
    PermissionRequest,
    PermissionResponse,
    PromptContent,
} from '@/agent/types'
import {
    CANONICAL_AGY_UUID_RE,
    agyStoreFingerprint,
    hasAgyConversationDb,
} from '@/agy/roomStartup'
import type { AgySession } from '@/agy/session'
import type { PermissionMode } from '@/agy/types'
import {
    readAgyConversationTitle,
    writeAgyConversationTitle,
    type ReadAgyConversationTitle,
} from '@/agy/utils/agySessionTitle'
import type { SessionEffort, SessionModel } from '@/api/types'
import { buildHapiMcpBridge } from '@/codex/utils/buildHapiMcpBridge'
import { NATIVE_ROOM_INSTRUCTIONS } from '@/rooms/nativeInstructions'
import { NATIVE_ROOM_MCP_TOOL_NAMES } from '@/rooms/roomMcp'
import { logger } from '@/ui/logger'
import { createAgyAcpBackend } from './agyAcpBackend'

const NATIVE_TITLE_RETRY_DELAYS_MS = [0, 750, 2_500] as const

export interface AcpBackendLike {
    initialize(): Promise<void>
    supportsLoadSession(): boolean
    newSession(config: AgentSessionConfig): Promise<string>
    loadSession(config: AgentSessionConfig & { sessionId: string }): Promise<string>
    setMode(sessionId: string, modeId: string): Promise<void>
    setModel(sessionId: string, modelId: string, opts?: { flavor?: 'agy' }): Promise<void>
    setConfigOption(sessionId: string, configId: string, value: string): Promise<void>
    getSessionModelsMetadata?(sessionId: string): AgentSessionModelsMetadata | undefined
    getThoughtLevelConfigOption?(sessionId: string): AgentSessionConfigOptionDescriptor | undefined
    prompt(sessionId: string, content: PromptContent[], onUpdate: (msg: AgentMessage) => void): Promise<void>
    cancelPrompt(sessionId: string): Promise<void>
    respondToPermission(sessionId: string, request: PermissionRequest, response: PermissionResponse): Promise<void>
    onPermissionRequest(handler: (request: PermissionRequest) => void): void
    disconnect(): Promise<void>
}

export type AgyAcpDriverDeps = {
    createBackend?: (opts: { cwd: string }) => AcpBackendLike
    buildMcpBridge?: typeof buildHapiMcpBridge
    readNativeTitle?: ReadAgyConversationTitle
    writeNativeTitle?: typeof writeAgyConversationTitle
    storeDir?: string
    requireConversationDbOnCreate?: boolean
}

export function isRoomMcpToolName(toolName: string): boolean {
    const trimmed = toolName.trim()
    if (!trimmed) return false
    const normalized = trimmed.replace(/^(?:mcp__|mcp[:/])?hapi(?:__|[:/])/i, '')
    return (NATIVE_ROOM_MCP_TOOL_NAMES as readonly string[]).includes(normalized)
}

export function resolveAgyAcpModelWireId(
    model: string,
    availableModels?: ReadonlyArray<{ modelId: string }>,
): string {
    const trimmed = model.trim()
    if (!trimmed) return trimmed
    const prefixed = trimmed.startsWith('models/') ? trimmed : `models/${trimmed}`
    const bare = trimmed.startsWith('models/') ? trimmed.slice('models/'.length) : trimmed
    if (availableModels && availableModels.length > 0) {
        if (availableModels.some((entry) => entry.modelId === trimmed)) return trimmed
        if (availableModels.some((entry) => entry.modelId === bare)) return bare
        if (availableModels.some((entry) => entry.modelId === prefixed)) return prefixed
    }
    return bare
}

export class AgyAcpDriver {
    private readonly session: AgySession
    private readonly deps: AgyAcpDriverDeps
    private readonly readNativeTitle: ReadAgyConversationTitle
    private readonly writeNativeTitle: typeof writeAgyConversationTitle
    private backend: AcpBackendLike | null = null
    private permissionAdapter: PermissionAdapter | null = null
    private happyServer: { stop: () => void } | null = null
    private acpSessionId: string | null = null
    private abortController = new AbortController()
    private shouldExit = false
    private turnInFlight = false
    private currentPermissionMode: PermissionMode = 'request-review'
    private appliedPermissionMode: PermissionMode | null = null
    private appliedModel: string | null = null
    private appliedEffort: string | null = null
    private syncChain: Promise<void> = Promise.resolve()
    private nativeTitleTimers = new Set<ReturnType<typeof setTimeout>>()
    private syncedNativeTitle: string | null = null

    constructor(session: AgySession, deps: AgyAcpDriverDeps = {}) {
        this.session = session
        this.deps = deps
        this.readNativeTitle = deps.readNativeTitle ?? readAgyConversationTitle
        this.writeNativeTitle = deps.writeNativeTitle ?? writeAgyConversationTitle
    }

    public async launch(): Promise<'exit'> {
        this.shouldExit = false
        this.abortController = new AbortController()

        this.session.client.rpcHandlerManager.registerHandler('abort', async () => {
            await this.handleAbort()
        })
        this.session.setKillHandler(() => this.handleKill())

        try {
            const buildBridge = this.deps.buildMcpBridge ?? buildHapiMcpBridge
            const { server, mcpServers } = await buildBridge(this.session.client, {
                enableChangeTitle: !this.session.nativeRoomBinding,
                skillLookup: {
                    workingDirectory: this.session.path,
                    flavor: 'agy',
                },
            })
            this.happyServer = server

            const acpMcpServers: McpServerStdio[] = Object.entries(mcpServers).map(([name, entry]) => ({
                name,
                command: entry.command,
                args: entry.args ?? [],
                env: Object.entries(entry.env ?? {}).map(([envName, value]) => ({
                    name: envName,
                    value,
                })),
            }))

            const initialPermissionMode: PermissionMode =
                this.session.getPermissionMode() ??
                (this.session.nativeRoomBinding ? 'always-proceed' : 'request-review')
            this.currentPermissionMode = initialPermissionMode

            const createBackend = this.deps.createBackend ?? ((opts: { cwd: string }) => createAgyAcpBackend(opts))
            this.backend = createBackend({ cwd: this.session.path })
            this.permissionAdapter = new PermissionAdapter(
                this.session.client,
                this.backend,
                () => this.currentPermissionMode,
            )

            await this.backend.initialize()

            const storeFingerprint = agyStoreFingerprint(this.deps.storeDir)
            const sessionId = await this.establishAcpSession(acpMcpServers, storeFingerprint)
            this.acpSessionId = sessionId

            this.session.onSessionFound(sessionId, {
                agyStoreFingerprint: storeFingerprint,
                agyNativeIdentitySource: 'acp-session',
            })

            registerNativeSessionRename(this.session.client, 'agy', async (nativeId, title) => {
                await this.writeNativeTitle(nativeId, title, this.deps.storeDir)
                this.syncedNativeTitle = title
            })

            await this.syncRuntimeConfig(sessionId, {
                permissionMode: initialPermissionMode,
                model: this.session.getModel(),
                effort: this.session.getEffort(),
            })

            this.session.onRuntimeConfigChange = (cfg) => {
                if (!this.acpSessionId || this.turnInFlight) return
                void this.enqueueSyncRuntimeConfig(this.acpSessionId, cfg)
            }

            if (this.session.onRoomStartupConfirmed) {
                await this.session.onRoomStartupConfirmed(sessionId, storeFingerprint)
            }

            this.scheduleNativeTitleRefresh(sessionId)

            await this.runTurnLoop(sessionId)
            return 'exit'
        } finally {
            await this.cleanup()
        }
    }

    private async establishAcpSession(
        mcpServers: McpServerStdio[],
        storeFingerprint: string,
    ): Promise<string> {
        if (!this.backend) {
            throw new Error('Antigravity ACP backend is not initialized')
        }

        const sessionMeta = this.session.nativeRoomBinding
            ? { antigravity: { systemPrompt: { append: NATIVE_ROOM_INSTRUCTIONS } } }
            : undefined
        const bindingResume = this.session.nativeRoomBinding?.resume
        const resumeTarget = bindingResume?.nativeSessionId ?? this.session.sessionId

        if (bindingResume) {
            if (bindingResume.providerStoreFingerprint !== storeFingerprint) {
                throw new Error('Antigravity store fingerprint does not match requested Room resume binding')
            }
            if (!hasAgyConversationDb(bindingResume.nativeSessionId, this.deps.storeDir)) {
                throw new Error(`Antigravity conversation ${bindingResume.nativeSessionId} does not exist in store`)
            }
            if (!this.backend.supportsLoadSession()) {
                throw new Error('Antigravity ACP agent does not support session/load for Room resume')
            }
            const loaded = await this.backend.loadSession({
                sessionId: bindingResume.nativeSessionId,
                cwd: this.session.path,
                mcpServers,
                _meta: sessionMeta,
            })
            if (
                loaded !== bindingResume.nativeSessionId ||
                !hasAgyConversationDb(loaded, this.deps.storeDir)
            ) {
                throw new Error('Antigravity did not load the requested Room conversation')
            }
            return loaded
        }

        if (resumeTarget) {
            if (this.session.nativeRoomBinding) {
                if (!hasAgyConversationDb(resumeTarget, this.deps.storeDir)) {
                    throw new Error(`Antigravity conversation ${resumeTarget} does not exist in store`)
                }
                const loaded = await this.backend.loadSession({
                    sessionId: resumeTarget,
                    cwd: this.session.path,
                    mcpServers,
                    _meta: sessionMeta,
                })
                if (loaded !== resumeTarget || !hasAgyConversationDb(loaded, this.deps.storeDir)) {
                    throw new Error('Antigravity did not load the requested Room conversation')
                }
                return loaded
            }

            if (hasAgyConversationDb(resumeTarget, this.deps.storeDir) && this.backend.supportsLoadSession()) {
                try {
                    return await this.backend.loadSession({
                        sessionId: resumeTarget,
                        cwd: this.session.path,
                        mcpServers,
                        _meta: sessionMeta,
                    })
                } catch (error) {
                    logger.debug('[AgyAcpDriver] session/load failed on non-Room resume; falling back to session/new', error)
                }
            }
        }

        const created = await this.backend.newSession({
            cwd: this.session.path,
            mcpServers,
            _meta: sessionMeta,
        })
        if (!CANONICAL_AGY_UUID_RE.test(created)) {
            throw new Error(`Antigravity returned a non-UUID session ID: ${created}`)
        }
        const requireDb =
            this.deps.requireConversationDbOnCreate ??
            Boolean(this.session.nativeRoomBinding || this.deps.storeDir || !this.deps.createBackend)
        if (requireDb && !hasAgyConversationDb(created, this.deps.storeDir)) {
            throw new Error(`Antigravity conversation DB for ${created} was not created in store`)
        }
        return created
    }

    private enqueueSyncRuntimeConfig(
        sessionId: string,
        cfg: {
            permissionMode?: PermissionMode
            model?: SessionModel
            effort?: SessionEffort
        },
    ): Promise<void> {
        this.syncChain = this.syncChain
            .then(() => this.syncRuntimeConfig(sessionId, cfg))
            .catch((error) => {
                logger.debug('[AgyAcpDriver] Runtime config sync failed', error)
            })
        return this.syncChain
    }

    private async syncRuntimeConfig(
        sessionId: string,
        cfg: {
            permissionMode?: PermissionMode
            model?: SessionModel
            effort?: SessionEffort
        },
    ): Promise<void> {
        if (!this.backend) return

        const desiredMode: PermissionMode | undefined =
            cfg.permissionMode === 'always-proceed' || cfg.permissionMode === 'request-review'
                ? cfg.permissionMode
                : undefined
        if (desiredMode) {
            this.currentPermissionMode = desiredMode
            if (desiredMode !== this.appliedPermissionMode) {
                try {
                    await this.backend.setMode(sessionId, desiredMode)
                    this.appliedPermissionMode = desiredMode
                } catch (error) {
                    logger.debug(`[AgyAcpDriver] session/set_mode(${desiredMode}) failed`, error)
                }
            }
        }

        const desiredModel =
            typeof cfg.model === 'string' && cfg.model.trim() && cfg.model !== 'auto'
                ? cfg.model.trim()
                : null
        if (desiredModel && desiredModel !== this.appliedModel) {
            const modelsMeta = this.backend.getSessionModelsMetadata?.(sessionId)
            const wireModelId = resolveAgyAcpModelWireId(desiredModel, modelsMeta?.availableModels)
            try {
                await this.backend.setModel(sessionId, wireModelId, { flavor: 'agy' })
                this.appliedModel = desiredModel
            } catch (error) {
                logger.debug(`[AgyAcpDriver] session/set_model(${wireModelId}) failed`, error)
            }
        }

        const desiredEffort =
            typeof cfg.effort === 'string' && cfg.effort.trim() && cfg.effort !== 'auto'
                ? cfg.effort.trim()
                : null
        if (desiredEffort && desiredEffort !== this.appliedEffort) {
            const thoughtOption = this.backend.getThoughtLevelConfigOption?.(sessionId)
            const configId = thoughtOption?.id ?? 'thought_level'
            const supportedValues = thoughtOption?.options.map((opt) => opt.value) ?? []
            const resolvedEffort =
                desiredEffort === 'max' && supportedValues.includes('high') && !supportedValues.includes('max')
                    ? 'high'
                    : desiredEffort
            if (supportedValues.length === 0 || supportedValues.includes(resolvedEffort)) {
                try {
                    await this.backend.setConfigOption(sessionId, configId, resolvedEffort)
                    this.appliedEffort = desiredEffort
                } catch (error) {
                    logger.debug(`[AgyAcpDriver] session/set_config_option(${configId}=${resolvedEffort}) failed`, error)
                }
            }
        }
    }

    private async runTurnLoop(sessionId: string): Promise<void> {
        while (!this.shouldExit) {
            const batch = await this.session.queue.waitForMessagesAndGetAsString(this.abortController.signal)
            if (!batch) {
                if (this.shouldExit) break
                if (this.abortController.signal.aborted) {
                    this.abortController = new AbortController()
                }
                continue
            }

            if (!this.backend) break

            await this.enqueueSyncRuntimeConfig(sessionId, {
                permissionMode: batch.mode.permissionMode,
                model: batch.mode.model,
                effort: batch.mode.effort,
            })

            const localIds = (batch.items ?? [])
                .map((item) => item.localId)
                .filter((localId): localId is string => Boolean(localId))
            if (localIds.length > 0) {
                this.session.client.emitMessagesConsumed(localIds)
                this.session.client.roomMessageReads.notePrompt(batch.message, localIds)
            }

            const toolMetaById = new Map<string, { name?: string; title?: string }>()
            let promptAccepted = false

            this.turnInFlight = true
            this.session.onThinkingChange(true)

            try {
                await this.backend.prompt(
                    sessionId,
                    [{ type: 'text', text: batch.message }],
                    (msg) => {
                        if (!promptAccepted) {
                            promptAccepted = true
                            this.session.client.roomMessageReads.observeAgy(sessionId, {
                                type: 'prompt',
                                text: batch.message,
                            })
                        }
                        if (msg.type === 'tool_call') {
                            toolMetaById.set(msg.id, {
                                name: msg.name,
                                title: msg.title,
                            })
                        } else if (msg.type === 'tool_result') {
                            const meta = toolMetaById.get(msg.id)
                            this.session.client.roomMessageReads.observeAgy(sessionId, {
                                type: 'toolResult',
                                toolName: meta?.name,
                                title: meta?.title,
                                content: msg.output,
                                isError: msg.status === 'failed',
                            })
                        }
                        const converted = convertAgentMessage(msg, this.appliedModel ?? this.session.getModel() ?? null)
                        if (converted) {
                            this.session.sendAgentMessage(converted)
                        }
                    },
                )
                if (!promptAccepted) {
                    this.session.client.roomMessageReads.observeAgy(sessionId, {
                        type: 'prompt',
                        text: batch.message,
                    })
                }
            } catch (error) {
                this.session.client.roomMessageReads.discardPrompt(batch.message)
                if (!this.abortController.signal.aborted) {
                    const message = error instanceof Error ? error.message : String(error)
                    logger.debug('[AgyAcpDriver] ACP prompt failed:', error)
                    this.session.sendSessionEvent({
                        type: 'message',
                        message: `Antigravity ACP error: ${message}`,
                    })
                }
            } finally {
                this.turnInFlight = false
                await this.permissionAdapter?.cancelAll('Prompt finished')
                await this.session.client.roomMessageReads.flush()
                this.session.onThinkingChange(false)
                if (this.session.queue.size() === 0 && !this.shouldExit) {
                    this.session.sendSessionEvent({ type: 'ready' })
                }
                this.scheduleNativeTitleRefresh(sessionId)
            }
        }
    }

    private scheduleNativeTitleRefresh(conversationId: string): void {
        if (!CANONICAL_AGY_UUID_RE.test(conversationId)) return

        for (const delayMs of NATIVE_TITLE_RETRY_DELAYS_MS) {
            const timer = setTimeout(() => {
                this.nativeTitleTimers.delete(timer)
                void this.syncNativeTitleOnce(conversationId)
            }, delayMs)
            timer.unref?.()
            this.nativeTitleTimers.add(timer)
        }
    }

    private async syncNativeTitleOnce(conversationId: string): Promise<void> {
        if (this.shouldExit || this.acpSessionId !== conversationId) return
        const title = await this.readNativeTitle(conversationId)
        if (!title || title === this.syncedNativeTitle || this.shouldExit || this.acpSessionId !== conversationId) {
            return
        }
        this.syncedNativeTitle = title
        this.session.client.updateMetadata((metadata) => ({
            ...metadata,
            name: title,
            nativeSessionTitle: title,
        }))
    }

    private clearNativeTitleTimers(): void {
        for (const timer of this.nativeTitleTimers) {
            clearTimeout(timer)
        }
        this.nativeTitleTimers.clear()
    }

    private async handleAbort(): Promise<void> {
        logger.debug('[AgyAcpDriver] Abort requested')
        await this.permissionAdapter?.cancelAll('Turn aborted')
        if (this.backend && this.acpSessionId && this.turnInFlight) {
            try {
                await this.backend.cancelPrompt(this.acpSessionId)
            } catch (error) {
                logger.debug('[AgyAcpDriver] cancelPrompt failed', error)
            }
        }
        this.abortController.abort()
    }

    private async handleKill(): Promise<void> {
        logger.debug('[AgyAcpDriver] Kill requested')
        this.shouldExit = true
        await this.handleAbort()
        await this.cleanup()
    }

    private async cleanup(): Promise<void> {
        this.session.onRuntimeConfigChange = null
        this.clearNativeTitleTimers()
        await this.permissionAdapter?.cancelAll('Session ended')
        const backend = this.backend
        this.backend = null
        if (backend) {
            try {
                await backend.disconnect()
            } catch (error) {
                logger.debug('[AgyAcpDriver] backend disconnect failed', error)
            }
        }
        const happyServer = this.happyServer
        this.happyServer = null
        if (happyServer) {
            try {
                happyServer.stop()
            } catch (error) {
                logger.debug('[AgyAcpDriver] happyServer stop failed', error)
            }
        }
        this.session.onThinkingChange(false)
    }
}

export async function agyAcpDriver(
    session: AgySession,
    deps?: AgyAcpDriverDeps,
): Promise<'exit'> {
    const driver = new AgyAcpDriver(session, deps)
    return driver.launch()
}
