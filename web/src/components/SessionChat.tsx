import type { RoomContextPolicy } from '@hapi/protocol/roomAgentPolicy'
import { MessageNotSentError } from '@assistant-ui/react'
import { useRoomText } from '@/lib/room-ui'
import type { ApiClient, NativeAgentConfig } from '@/api/client'
import { normalizeDecryptedMessage } from '@/chat/normalize'
import { latestRoomCompactBoundary, roomCompactionStatus, roomContextDisplay } from '@/lib/roomContextDisplay'
import { buildConversationOutline } from '@/chat/outline'
import { reconcileChatBlocks } from '@/chat/reconcile'
import { reduceChatBlocks } from '@/chat/reducer'
import { buildSessionStatusData } from '@/chat/sessionStatus'
import { buildVisibleChatBlocks, isToolGroupBlock, type ToolGroupBlock } from '@/chat/toolGroups'
import type { ChatBlock, NormalizedMessage } from '@/chat/types'
import { codexModelAdvertisesFastTier, getEffectiveCodexServiceTier } from '@/components/AssistantChat/codexFastMode'
import { DragDropZone } from '@/components/AssistantChat/DragDropZone'
import { HappyComposer, type ComposerSendError } from '@/components/AssistantChat/HappyComposer'
import { HappyThread } from '@/components/AssistantChat/HappyThread'
import type { PendingSchedule } from '@/components/AssistantChat/ScheduleTimePicker'
import { CursorMigrationBanner } from '@/components/CursorMigrationBanner'
import { SessionStatusPanel } from '@/components/SessionStatusPanel'
import { TeamPanel } from '@/components/TeamPanel'
import type { SendMessageAcceptance, SendMessageSettlement } from '@/lib/messageDelivery'
import { useAgyModels } from '@/hooks/queries/useAgyModels'
import { useCodexModels } from '@/hooks/queries/useCodexModels'
import { useCopilotModels } from '@/hooks/queries/useCopilotModels'
import { useCursorModels } from '@/hooks/queries/useCursorModels'
import { useCursorModelsForMachine } from '@/hooks/queries/useCursorModelsForMachine'
import { useGrokModels } from '@/hooks/queries/useGrokModels'
import { useGrokReasoningEffortOptions } from '@/hooks/queries/useGrokReasoningEffortOptions'
import { useKimiModelsForSession } from '@/hooks/queries/useKimiModelsForSession'
import { useOpencodeModels } from '@/hooks/queries/useOpencodeModels'
import { useOpencodeReasoningEffortOptions } from '@/hooks/queries/useOpencodeReasoningEffortOptions'
import { usePiModels } from '@/hooks/queries/usePiModels'
import type { Suggestion } from '@/hooks/useActiveSuggestions'
import { useCodexExplorationCollapse } from '@/hooks/useCodexExplorationCollapse'
import { useUnseenBlockCount } from '@/hooks/useUnseenBlockCount'
import { createAttachmentAdapter } from '@/lib/attachmentAdapter'
import { findLatestCompletedBoundaryId, useHappyRuntime } from '@/lib/assistant-runtime'
import {
    getCodexModelReasoningEfforts,
    supportsCodexReasoningEffort
} from '@/lib/codexModelCapabilities'
import {
    type AttachmentDraftInput,
} from '@/lib/composer-attachment-drafts'
import {
    isDictateHotkeyBlockedTarget,
    isDictateToggleHotkey,
} from '@/lib/composerDictateShortcut'
import { buildCursorEffortPickerOptionsWithDefaultFirst } from '@/lib/cursorModelOptions'
import {
    mergeCursorCliModelSkus,
    resolveCursorBaseFromWire
} from '@/lib/cursorPickerState'
import { buildKimiSessionModelOptions } from '@/lib/grokModels'
import type { OlderLoadOutcome } from '@/lib/message-window-store'
import {
    getRestoredComposerSendIntent,
    resolveMessageDeliveryMode,
    type ComposerSendIntent,
} from '@/lib/messageDelivery'
import { queryKeys } from '@/lib/query-keys'
import {
    SESSION_CURSOR_CATALOG_SKU_TIMEOUT_MS,
    buildSessionCursorPickerState,
    isSessionCursorCatalogAwaitingSkus,
    isSessionCursorCatalogPendingWithTimeout,
    resolveSessionCursorBaseSelectValue,
    resolveSessionCursorVariantSelectValue
} from '@/lib/sessionChatCursorModel'
import { useTranslation } from '@/lib/use-translation'
import { useVoiceOptional } from '@/lib/voice-context'
import { registerSessionStore, registerVoiceHooksStore, voiceHooks } from '@/realtime'
import type {
    AgyModelSummary,
    AttachmentMetadata,
    CodexModelSummary,
    DecryptedMessage,
    PiModelSummary,
    Session,
    SlashCommand
} from '@/types/api'
import { AssistantRuntimeProvider } from '@assistant-ui/react'
import type { MessageDeliveryMode } from '@hapi/protocol'
import { useQueryClient } from '@tanstack/react-query'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

type SessionModelSelection = { provider: string; modelId: string } | string | null

/**
 * Query key to invalidate after a successful model switch on an opencode
 * session, or null for other flavors. The effort-options query caches per
 * session (not per model), so without invalidation a stale option list from
 * the previous model survives the switch.
 */
export function opencodeEffortOptionsInvalidationKey(
    agentFlavor: string | null | undefined,
    sessionId: string
): readonly unknown[] | null {
    if (agentFlavor !== 'opencode') {
        return null
    }
    return queryKeys.sessionOpencodeReasoningEffortOptions(sessionId)
}

export function resolvePiContextWindow(
    models: PiModelSummary[] | undefined,
    selectedModel: { provider: string; modelId: string } | null | undefined,
    legacyModelId: string
): number | undefined {
    const model = selectedModel
        ? models?.find((candidate) => (
            candidate.provider === selectedModel.provider
            && candidate.modelId === selectedModel.modelId
        ))
        : models?.find((candidate) => candidate.modelId === legacyModelId)

    return model?.contextWindow
}

/**
 * Composer options for an agy session, from the same machine catalog New Session
 * reads. `undefined` until the machine answers, so the picker falls back to the
 * built-in list rather than rendering empty.
 */
export function buildAgyComposerModelOptions(
    availableModels: AgyModelSummary[]
): Array<{ value: string; label: string }> | undefined {
    if (availableModels.length === 0) {
        return undefined
    }

    return availableModels.map((model) => ({
        value: model.modelId,
        label: model.name ?? model.modelId
    }))
}

export async function applyModelChangeWithReasoningRollback(args: {
    model: SessionModelSelection
    previousModelReasoningEffort: string | null
    shouldClearReasoningEffort: boolean
    setModel: (model: SessionModelSelection) => Promise<void>
    setModelReasoningEffort: (effort: string | null) => Promise<void>
}): Promise<void> {
    let clearedReasoningEffort = false

    try {
        if (args.shouldClearReasoningEffort) {
            await args.setModelReasoningEffort(null)
            clearedReasoningEffort = true
        }
        await args.setModel(args.model)
    } catch (error) {
        if (clearedReasoningEffort && args.previousModelReasoningEffort) {
            await args.setModelReasoningEffort(args.previousModelReasoningEffort).catch((restoreError) => {
                console.error('Failed to restore model reasoning effort:', restoreError)
            })
        }
        throw error
    }
}

export function shouldClearReasoningEffortForModelChange(args: {
    agentFlavor: string | null | undefined
    previousModelReasoningEffort: string | null
    codexModels: readonly CodexModelSummary[]
    model: SessionModelSelection
}): boolean {
    if (!args.previousModelReasoningEffort) {
        return false
    }
    if (args.agentFlavor === 'opencode') {
        return false
    }
    return args.agentFlavor === 'codex'
        && supportsCodexReasoningEffort(
            args.codexModels,
            args.model,
            args.previousModelReasoningEffort
        ) === false
}

/**
 * True when a global select-all shortcut (Ctrl/Cmd+A) should be left to
 * the browser default: focus is inside the rich composer
 * (contentEditable), a textarea (the fallback composer), a single-line
 * input/select, or a modal dialog. In every other case the app takes
 * over the shortcut because Chromium's SelectAll collapses to an empty
 * caret when the page contains a contenteditable (the rich composer)
 * but focus is outside it — plain Ctrl+A would select nothing and
 * Ctrl+C would copy nothing (see applyGlobalSelectAll).
 *
 * Pure / exported for unit tests.
 */
export function isSelectAllTargetBlocked(target: EventTarget | null): boolean {
    if (!(target instanceof HTMLElement)) return false
    if (target.closest('[role="dialog"]') !== null) return true
    if (target instanceof HTMLInputElement) return true
    if (target instanceof HTMLTextAreaElement) return true
    if (target instanceof HTMLSelectElement) return true
    // isContentEditable is the authoritative check in real browsers but
    // jsdom doesn't implement it; the attribute fallback also covers
    // `plaintext-only` composers, which is what the rich composer uses
    // on modern Chromium.
    if (target.isContentEditable === true) return true
    const contenteditable = target.getAttribute('contenteditable')
    return contenteditable !== null && contenteditable !== 'false'
}

/**
 * Chromium quirk: when a page contains a contenteditable element (the
 * rich composer), Ctrl/Cmd+A with focus OUTSIDE the editable collapses
 * to an empty caret instead of selecting the page — Ctrl+C then copies
 * nothing. Reproduced in headless and headed Chrome with both
 * `contenteditable="true"` and `"plaintext-only"`; the bare presence of
 * the editable root is what breaks SelectAll, while focus inside it
 * selects the composer text correctly.
 *
 * This takes over Ctrl/Cmd+A whenever focus is outside the composer
 * (see isSelectAllTargetBlocked) and selects the message thread
 * manually, so select-all + copy restores the expected
 * "select the conversation" behavior.
 *
 * Returns true when the keystroke was handled (preventDefault + range
 * selection). Pure / exported for unit tests and the Playwright fixture.
 */
export function applyGlobalSelectAll(e: KeyboardEvent): boolean {
    if (e.defaultPrevented || e.repeat) return false
    if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return false
    if (e.key !== 'a' && e.key !== 'A') return false
    if (isSelectAllTargetBlocked(e.target)) return false
    // The thread container is rendered by HappyThread; its class is the
    // stable handle between the page-level shortcut and the message DOM.
    const thread = document.querySelector<HTMLElement>('.happy-thread-messages')
    if (!thread || !thread.textContent) return false
    e.preventDefault()
    const range = document.createRange()
    range.selectNodeContents(thread)
    const selection = window.getSelection()
    selection?.removeAllRanges()
    selection?.addRange(range)
    return true
}

function isUninvokedScheduledMessage(message: DecryptedMessage): boolean {
    return message.invokedAt == null && message.scheduledAt != null
}

/**
 * Watches for incoming `abort-restore` events (emitted by the PTY launcher
 * when the user aborts a running turn) and surfaces the aborted prompt text —
 * carried on the event itself — via the existing sendError path
 * (onAbortRestore prop). Acts only when no user message has been sent after the
 * abort-restore event, so we never replay a prompt the user already resubmitted.
 */
function AbortRestoreConsumer(props: {
    messages: NormalizedMessage[]
    onAbortRestore: (text: string) => void
}) {
    const lastHandledIdRef = useRef<string | null>(null)

    useEffect(() => {
        // Walk backwards: find an abort-restore event with no user message after it.
        // If a user message comes after the abort-restore, the restore was already
        // acted on — treat it as consumed regardless of page reload.
        let abortRestore: { id: string; text: string } | null = null
        for (let i = props.messages.length - 1; i >= 0; i--) {
            const msg = props.messages[i]
            if (!msg) continue
            if (msg.role === 'user') break  // user message after abort-restore → stale
            if (msg.role !== 'event') continue
            if (msg.content.type === 'abort-restore') {
                // The exact in-flight prompt rides on the event; no need to guess
                // it by scanning historical user turns.
                const text = typeof msg.content.text === 'string' ? msg.content.text : ''
                abortRestore = { id: msg.id, text }
                break
            }
        }
        if (!abortRestore) return
        if (lastHandledIdRef.current === abortRestore.id) return
        lastHandledIdRef.current = abortRestore.id

        // Surface it via the sendError path so HappyComposer restores it the
        // same way it handles a failed send.
        if (abortRestore.text.length > 0) {
            props.onAbortRestore(abortRestore.text)
        }
    }, [props.messages, props.onAbortRestore])

    return null
}

export function buildGoalStateMessages(
    messages: DecryptedMessage[]
): DecryptedMessage[] {
    return messages.filter((message) => !isUninvokedScheduledMessage(message))
}

/**
 * Keep the latest completed fork boundary available while reading history.
 * The history window can no longer contain the tail after older pages are
 * loaded, so recomputing a boundary from that window would either hide the
 * current Fork action or incorrectly mark an older message as current.
 * A live tail revision invalidates the remembered boundary until tail view
 * observes the authoritative current boundary again.
 */
export function resolveLatestCompletedBoundaryIdForView(
    viewMode: 'tail' | 'history',
    currentTailBoundaryId: string | null,
    rememberedTailBoundary: { id: string | null; tailRevision: number } | null,
    currentTailRevision: number
): string | null {
    if (viewMode === 'tail') return currentTailBoundaryId
    if (!rememberedTailBoundary || rememberedTailBoundary.tailRevision !== currentTailRevision) {
        return null
    }
    return rememberedTailBoundary.id
}

function hasAbortableAgentRun(blocks: readonly ChatBlock[]): boolean {
    for (const block of blocks) {
        if (block.kind === 'tool-call') {
            if (
                block.tool.name === 'CodexAgent'
                && (block.tool.state === 'running' || block.tool.state === 'pending')
            ) {
                return true
            }
            if (hasAbortableAgentRun(block.children)) {
                return true
            }
        }
    }
    return false
}

type SessionChatProps = {
    roomHeader: React.ReactNode
    onOpenSettings?: () => void
    /** Room owns lifecycle and mutations for this native session. */
    roomMode: true
    api: ApiClient
    uploadApi?: ApiClient
    contextPolicy?: RoomContextPolicy
    titleSuggestionAvailable?: boolean
    session: Session
    cursorChatOnDisk?: boolean
    reopenDisabledReason?: string
    reopenHint?: string
    messages: DecryptedMessage[]
    messagesWarning: string | null
    hasMoreMessages: boolean
    isSyncingTail: boolean
    hasLoadedMessages?: boolean
    isLoadingMoreMessages: boolean
    isSending: boolean
    sendSettlement: SendMessageSettlement | null
    viewMode: 'tail' | 'history'
    messagesVersion: number
    historyVersion: number
    tailRevision: number
    onBack: () => void
    onRefresh: () => void | Promise<void>
    onLoadMore: (onBeforeApply?: (historyVersion: number) => boolean) => Promise<OlderLoadOutcome>
    onCancelLoadMore: () => void
    // Returns the accepted mutation's attempt id, or false when
    // pre-mutation guards (no-api / no-session / pending) rejected the call OR async
    // inactive-session resume failed. Composer state that should only be cleared on
    // actual send (pendingSchedule) must await this — see handleSend below.
    onSend: (
        text: string,
        attachments?: AttachmentMetadata[],
        scheduledAt?: number | null,
        deliveryMode?: MessageDeliveryMode,
    ) => Promise<SendMessageAcceptance | false>
    resolveSessionIdForUpload?: (sessionId: string) => Promise<string>
    onUploadSessionResolved?: (sessionId: string) => void
    onViewModeChange: (mode: 'tail' | 'history') => void
    onRetryMessage?: (localId: string) => void
    autocompleteSuggestions?: (query: string) => Promise<Suggestion[]>
    availableSlashCommands?: readonly SlashCommand[]
    // The latest send the hub rejected (4xx/5xx/network).  When set, the
    // composer is asked to restore the typed text and surface an inline
    // error -- see HappyComposer.  Cleared by `onClearSendError` once the
    // user dismisses or starts editing.
    sendError?: ComposerSendError | null
    onClearSendError?: () => void
    onSuppressSendErrorRestore?: (id: number) => void
    initialOutlineOpen?: boolean
    onInitialOutlineConsumed?: () => void
    // Called when an `abort-restore` event arrives and the composer is not empty,
    // so the caller can surface the aborted text via the existing sendError path.
    onAbortRestore?: (text: string) => void
}

/**
 * Public entry point. Thin wrapper around `SessionChatInner` keyed by
 * the session id so the assistant-ui runtime and composer reset atomically
 * when the operator switches between Room members.
 *
 * Without the key, React reuses the same component instance, and
 * effects run AFTER the first paint of the new session. That window
 * briefly renders the new member with the previous member's local
 * composer state. The key makes the Room boundary atomic.
 */
export function SessionChat(props: SessionChatProps) {
    return <SessionChatInner key={props.session.id} {...props} />
}

function SessionChatInner(props: SessionChatProps) {
    const { t } = useTranslation()
    const rt = useRoomText()
    const { codexExplorationCollapsed } = useCodexExplorationCollapse()
        const sessionInactive = !props.session.active
    const normalizedCacheRef = useRef<Map<string, { source: DecryptedMessage; normalized: NormalizedMessage | null }>>(new Map())
    const focusComposerRef = useRef<(() => void) | null>(null)
    const blocksByIdRef = useRef<Map<string, ChatBlock>>(new Map())
    const visibleGroupsRef = useRef<ToolGroupBlock[]>([])
    const [rememberedTailBoundary, setRememberedTailBoundary] = useState<{
        id: string | null
        tailRevision: number
    } | null>(null)
    const [forceScrollToken, setForceScrollToken] = useState(0)
    const uploadDraftSnapshotRef = useRef<{ text: string; attachments: AttachmentDraftInput[] }>({
        text: '',
        attachments: [],
    })
    const [outlineOpen, setOutlineOpen] = useState(props.initialOutlineOpen ?? false)
    useEffect(() => {
        if (!props.initialOutlineOpen) {
            return
        }
        setOutlineOpen(true)
        props.onInitialOutlineConsumed?.()
    }, [props.initialOutlineOpen, props.onInitialOutlineConsumed])
    const queryClient = useQueryClient()
    const dictateHotkeyRef = useRef<(() => void) | null>(null)
    const [cursorSelectedBase, setCursorSelectedBase] = useState('auto')
    // Serialize Cursor setModel RPCs so drill-down default apply cannot finish
    // after a later explicit variant click and overwrite it.
    
    const lastSyncedCursorModelRef = useRef<string | null | undefined>(undefined)
    /**
     * Global keyboard shortcut: Ctrl/Cmd + Shift + D toggles composer
     * dictation (Settings → Voice mode: dictation) or voice assistant,
     * using the same effective toggle as the mic / dictate buttons in
     * HappyComposer. Skipped for dialog / single-line input targets;
     * rich composer input is allowed (see isDictateHotkeyBlockedTarget).
     */
    useEffect(() => {
        const onKeyDown = (e: globalThis.KeyboardEvent) => {
            if (e.repeat) return
            if (!isDictateToggleHotkey(e)) return
            if (isDictateHotkeyBlockedTarget(e.target)) return
            const invoke = dictateHotkeyRef.current
            if (!invoke) return
            e.preventDefault()
            invoke()
        }
        window.addEventListener('keydown', onKeyDown)
        return () => window.removeEventListener('keydown', onKeyDown)
    }, [])
    /**
     * Global select-all takeover: see applyGlobalSelectAll. Bound at
     * window scope because the broken case is focus on the page body /
     * message thread, which never routes keydown through the composer or
     * the thread viewport.
     */
    useEffect(() => {
        window.addEventListener('keydown', applyGlobalSelectAll)
        return () => window.removeEventListener('keydown', applyGlobalSelectAll)
    }, [])
    const agentFlavor = props.session.metadata?.flavor ?? null
    // The effort-options query is keyed by session only, so a stale option
    // list from the previous model would survive a switch. Reset when the
    // session model changes. `session.model` is updated by the hub at REST-ack
    // time, ahead of the CLI's inline ACP switch — the invalidation alone
    // would refetch the old model's options, and the hook's pending-switch
    // polling (currentModelId mismatch) is what actually converges the picker.
    // The key is built inside the effect: computing it during render yields a
    // fresh array every render, and putting that in the deps would invalidate
    // on every streaming re-render.
    const sessionModel = props.session.model
    const sessionId = props.session.id
    useEffect(() => {
        const effortInvalidationKey = opencodeEffortOptionsInvalidationKey(agentFlavor, sessionId)
        if (!effortInvalidationKey || sessionModel === undefined) return
        void queryClient.resetQueries({ queryKey: effortInvalidationKey, exact: true })
    }, [agentFlavor, sessionId, sessionModel, queryClient])
    const controlledByUser = props.session.agentState?.controlledByUser === true && !props.session.metadata?.capabilities?.concurrentClients
    const codexCollaborationModeSupported = agentFlavor==='codex'&&props.session.metadata?.capabilities?.concurrentClients===true
    const codexModelsState = useCodexModels({
        api: props.api,
        sessionId: props.session.id,
        machineId: props.session.metadata?.machineId ?? null,
        enabled: agentFlavor === 'codex' && props.session.active
    })
    const effectiveCodexServiceTier = agentFlavor === 'codex'
        ? getEffectiveCodexServiceTier(
            props.session.serviceTier,
            props.session.model,
            codexModelsState.models
        )
        : undefined
    const codexModelOptions = useMemo(() => {
        if (agentFlavor !== 'codex') {
            return undefined
        }

        const options: Array<{ value: string | null; label: string }> = []
        for (const codexModel of codexModelsState.models) {
            options.push({
                value: codexModel.id,
                label: codexModel.displayName
            })
        }
        return options
    }, [agentFlavor, codexModelsState.models])
    const codexSupportedReasoningEfforts = useMemo(
        () => agentFlavor === 'codex'
            ? getCodexModelReasoningEfforts(codexModelsState.models, props.session.model)
            : undefined,
        [agentFlavor, codexModelsState.models, props.session.model]
    )
    const codexReasoningEffortOptions = useMemo(
        () => codexSupportedReasoningEfforts?.map((value) => ({ value })),
        [codexSupportedReasoningEfforts]
    )
    const opencodeModelsState = useOpencodeModels({
        api: props.api,
        sessionId: props.session.id,
        enabled: agentFlavor === 'opencode' && props.session.active
    })
    const opencodeReasoningEffortState = useOpencodeReasoningEffortOptions({
        api: props.api,
        sessionId: props.session.id,
        enabled: agentFlavor === 'opencode' && props.session.active,
        sessionModel: props.session.model
    })
    const opencodeModelOptions = useMemo(() => {
        if (agentFlavor !== 'opencode') {
            return undefined
        }

        return opencodeModelsState.availableModels.map((opencodeModel) => ({
            value: opencodeModel.modelId,
            label: opencodeModel.name ?? opencodeModel.modelId
        }))
    }, [agentFlavor, opencodeModelsState.availableModels])
    const grokModelsState = useGrokModels({
        api: props.api,
        sessionId: props.session.id,
        enabled: agentFlavor === 'grok' && props.session.active && !controlledByUser
    })
    const grokEffortState = useGrokReasoningEffortOptions({
        api: props.api,
        sessionId: props.session.id,
        enabled: agentFlavor === 'grok' && props.session.active && !controlledByUser
    })
    const grokModelOptions = useMemo(() => (
        agentFlavor === 'grok'
            ? [
                { value: null, label: 'Default' },
                ...grokModelsState.availableModels.map((model) => ({
                    value: model.modelId,
                    label: model.name ?? model.modelId
                }))
            ]
            : undefined
    ), [agentFlavor, grokModelsState.availableModels])
    const copilotModelsState = useCopilotModels({
        api: props.api,
        sessionId: props.session.id,
        enabled: agentFlavor === 'copilot' && props.session.active && !controlledByUser
    })
    const copilotModelOptions = useMemo(() => (
        agentFlavor === 'copilot'
            ? [
                { value: null, label: 'Auto' },
                ...copilotModelsState.availableModels
                    .filter((model) => model.modelId !== 'auto')
                    .map((model) => ({
                        value: model.modelId,
                        label: model.name ?? model.modelId
                    }))
            ]
            : undefined
    ), [agentFlavor, copilotModelsState.availableModels])
    const cursorModelsState = useCursorModels({
        api: props.api,
        sessionId: props.session.id,
        enabled: agentFlavor === 'cursor' && props.session.active
    })
    const sessionMachineId = props.session.metadata?.machineId ?? null
    // A running session discovers its models over its own connection (kimi
    // provider list --json), so this works without a background runner;
    // switching itself still goes through the existing ACP setModel path.
    const kimiModelsState = useKimiModelsForSession({
        api: props.api,
        sessionId: props.session.id,
        enabled: agentFlavor === 'kimi' && props.session.active
    })
    const kimiModelOptions = useMemo(() => (
        agentFlavor === 'kimi' && kimiModelsState.availableModels.length > 0
            ? buildKimiSessionModelOptions(kimiModelsState.availableModels)
            : undefined
    ), [agentFlavor, kimiModelsState.availableModels])
    const machineCursorModelsState = useCursorModelsForMachine({
        api: props.api,
        machineId: sessionMachineId,
        enabled: agentFlavor === 'cursor' && props.session.active && Boolean(sessionMachineId)
    })
    const sessionCliModelSkus = useMemo(() => (
        mergeCursorCliModelSkus(
            machineCursorModelsState.cliModelSkus,
            cursorModelsState.cliModelSkus
        )
    ), [cursorModelsState.cliModelSkus, machineCursorModelsState.cliModelSkus])
    const cursorPicker = useMemo(() => {
        if (agentFlavor !== 'cursor') {
            return null
        }

        return buildSessionCursorPickerState({
            sessionModels: cursorModelsState.availableModels,
            machineModels: machineCursorModelsState.availableModels,
            cliModelSkus: sessionCliModelSkus,
            sessionModel: props.session.model,
            sessionCurrentModelId: cursorModelsState.currentModelId,
            autoRestartLabel: t('session.modelChange.cursorAutoRestart')
        })
    }, [
        agentFlavor,
        cursorModelsState.availableModels,
        cursorModelsState.currentModelId,
        machineCursorModelsState.availableModels,
        sessionCliModelSkus,
        props.session.model,
        t
    ])
    const agyModelsState = useAgyModels({
        api: props.api,
        machineId: sessionMachineId,
        enabled: agentFlavor === 'agy' && props.session.active && Boolean(sessionMachineId)
    })
    // Options only: the composer has no surface for a catalog warning, so a
    // machine whose sign-in has lapsed shows its last known list here and New
    // Session is where that gets explained.
    const agyModelOptions = useMemo(() => (
        agentFlavor === 'agy'
            ? buildAgyComposerModelOptions(agyModelsState.availableModels)
            : undefined
    ), [agentFlavor, agyModelsState.availableModels])
    const piModelsState = usePiModels({
        api: props.api,
        sessionId: props.session.id,
        enabled: agentFlavor === 'pi' && props.session.active
    })
    // Fallback to cached models from metadata when session is inactive
    const piMetadata = props.session.metadata as Record<string, unknown> | null
    const piCachedModels = piMetadata?.piAvailableModels as PiModelSummary[] | undefined ?? []
    // Provider-qualified selected model — disambiguates when two providers
    // share a modelId (hub persists this alongside the legacy modelId string).
    const piSelectedModel = piMetadata?.piSelectedModel as { provider: string; modelId: string } | null | undefined
    const piModels = agentFlavor === 'pi' ? (piModelsState.availableModels.length > 0 ? piModelsState.availableModels : piCachedModels) : undefined
    const piContextWindow = useMemo(() => {
        if (agentFlavor !== 'pi' || !props.session.model) return undefined
        return resolvePiContextWindow(piModels, piSelectedModel, props.session.model)
    }, [agentFlavor, piModels, piSelectedModel, props.session.model])
    const cursorCatalogReadinessArgs = useMemo(() => ({
        sessionLoading: cursorModelsState.isLoading,
        machineLoading: machineCursorModelsState.isLoading,
        hasMachineId: Boolean(sessionMachineId),
        sessionError: cursorModelsState.error,
        machineError: machineCursorModelsState.error,
        mergedSkus: sessionCliModelSkus,
        picker: cursorPicker
    }), [
        cursorModelsState.isLoading,
        cursorModelsState.error,
        machineCursorModelsState.isLoading,
        machineCursorModelsState.error,
        sessionMachineId,
        sessionCliModelSkus,
        cursorPicker
    ])
    const cursorCatalogAwaitingSkus = useMemo(
        () => isSessionCursorCatalogAwaitingSkus(cursorCatalogReadinessArgs),
        [cursorCatalogReadinessArgs]
    )
    const [cursorSkuAwaitingSince, setCursorSkuAwaitingSince] = useState<number | null>(null)
    const [cursorCatalogNowMs, setCursorCatalogNowMs] = useState(() => Date.now())
    useEffect(() => {
        if (cursorCatalogAwaitingSkus) {
            setCursorSkuAwaitingSince((previous) => previous ?? Date.now())
            const timer = setTimeout(
                () => setCursorCatalogNowMs(Date.now()),
                SESSION_CURSOR_CATALOG_SKU_TIMEOUT_MS
            )
            return () => clearTimeout(timer)
        }
        setCursorSkuAwaitingSince(null)
        setCursorCatalogNowMs(Date.now())
        return undefined
    }, [cursorCatalogAwaitingSkus])
    const cursorCatalogPending = isSessionCursorCatalogPendingWithTimeout({
        ...cursorCatalogReadinessArgs,
        awaitingStartedAtMs: cursorSkuAwaitingSince,
        nowMs: cursorCatalogNowMs
    })

    useEffect(() => {
        if (agentFlavor !== 'cursor' || !cursorPicker) {
            lastSyncedCursorModelRef.current = undefined
            return
        }
        const sessionModel = props.session.model ?? null
        const baseFromSession = sessionModel
            ? resolveCursorBaseFromWire(sessionModel, cursorPicker.catalog)
            : 'auto'
        if (lastSyncedCursorModelRef.current === sessionModel) {
            if (!sessionModel) {
                return
            }
            setCursorSelectedBase((prev) => (prev === 'auto' ? baseFromSession : prev))
            return
        }
        lastSyncedCursorModelRef.current = sessionModel
        setCursorSelectedBase(baseFromSession)
    }, [agentFlavor, props.session.model, cursorPicker])

    const cursorSelectedBaseValue = useMemo(() => (
        agentFlavor === 'cursor' && cursorPicker
            ? resolveSessionCursorBaseSelectValue(cursorPicker, cursorSelectedBase)
            : undefined
    ), [agentFlavor, cursorPicker, cursorSelectedBase])

    const resolveCursorVariantsForBase = useCallback((baseKey: string) => {
        if (!cursorPicker) {
            return []
        }
        return buildCursorEffortPickerOptionsWithDefaultFirst(baseKey, cursorPicker.catalog)
    }, [cursorPicker])

    const cursorModelEffortOptions = useMemo(() => {
        if (agentFlavor !== 'cursor' || !cursorPicker) {
            return undefined
        }
        if (cursorPicker.mode !== 'dual') {
            return cursorPicker.effortOptions
        }
        const baseKey = cursorSelectedBaseValue && cursorSelectedBaseValue !== 'auto'
            ? cursorSelectedBaseValue
            : cursorPicker.baseKey
        if (!baseKey || baseKey === 'auto') {
            return undefined
        }
        return buildCursorEffortPickerOptionsWithDefaultFirst(baseKey, cursorPicker.catalog)
    }, [agentFlavor, cursorPicker, cursorSelectedBaseValue])

    const cursorVariantSelectValue = useMemo(() => (
        agentFlavor === 'cursor' && cursorModelEffortOptions
            ? resolveSessionCursorVariantSelectValue(props.session.model, cursorModelEffortOptions)
            : null
    ), [agentFlavor, cursorModelEffortOptions, props.session.model])

    // Voice assistant integration
    const voice = useVoiceOptional()

    // Register session store for voice client tools
    useEffect(() => {
        registerSessionStore({
            getSession: () => props.session as { agentState?: { requests?: Record<string, unknown> } } | null,
            sendMessage: (_sessionId: string, message: string) => props.onSend(message),
            approvePermission: async (_sessionId: string, requestId: string) => {
                await props.api.approvePermission(props.session.id, requestId)
                props.onRefresh()
            },
            denyPermission: async (_sessionId: string, requestId: string) => {
                await props.api.denyPermission(props.session.id, requestId)
                props.onRefresh()
            }
        })
    }, [props.session, props.api, props.onSend, props.onRefresh])

    useEffect(() => {
        registerVoiceHooksStore(
            (sessionId) => (sessionId === props.session.id ? props.session : null),
            (sessionId) => (sessionId === props.session.id ? props.messages : [])
        )
    }, [props.session, props.messages])

    // Track and report new messages to voice assistant
    // Note: voiceHooks internally checks isVoiceSessionStarted() so we don't need to check voice.status here
    const prevMessagesRef = useRef<DecryptedMessage[]>([])

    useEffect(() => {
        const prevIds = new Set(prevMessagesRef.current.map(m => m.id))
        const newMessages = props.messages.filter(m => !prevIds.has(m.id))

        if (newMessages.length > 0) {
            voiceHooks.onMessages(props.session.id, newMessages)
        }

        prevMessagesRef.current = props.messages
    }, [props.messages, props.session.id])

    // Report ready event when thinking stops
    // Note: voiceHooks internally checks isVoiceSessionStarted() so we don't need to check voice.status here
    const prevThinkingRef = useRef(props.session.thinking)

    useEffect(() => {
        // Detect transition: thinking → not thinking
        if (prevThinkingRef.current && !props.session.thinking) {
            voiceHooks.onReady(props.session.id)
        }

        prevThinkingRef.current = props.session.thinking
    }, [props.session.thinking, props.session.id])

    // Report permission requests to voice assistant
    // Note: voiceHooks internally checks isVoiceSessionStarted() so we don't need to check voice.status here
    const prevRequestIdsRef = useRef<Set<string>>(new Set())

    useEffect(() => {
        const requests = props.session.agentState?.requests ?? {}
        const currentIds = new Set(Object.keys(requests))

        for (const [requestId, request] of Object.entries(requests)) {
            if (!prevRequestIdsRef.current.has(requestId)) {
                voiceHooks.onPermissionRequested(
                    props.session.id,
                    requestId,
                    (request as { tool?: string }).tool ?? 'unknown',
                    (request as { arguments?: unknown }).arguments
                )
            }
        }

        prevRequestIdsRef.current = currentIds
    }, [props.session.agentState?.requests, props.session.id])

    

    

    // Track session id to clear caches when it changes
    const prevSessionIdRef = useRef<string | null>(null)

    useEffect(() => {
        normalizedCacheRef.current.clear()
        blocksByIdRef.current.clear()
        visibleGroupsRef.current = []
        setOutlineOpen(false)
    }, [props.session.id])

    // Queued input belongs in the timeline too. Its status remains queued until
    // the native invocation receipt arrives; persistence alone is not consumption.
    const visibleMessages = props.messages
    const compaction = roomCompactionStatus(props.session, props.contextPolicy, visibleMessages)

    const normalizedMessages: NormalizedMessage[] = useMemo(() => {
        // Clear caches immediately when session changes (before useEffect runs)
        if (prevSessionIdRef.current !== null && prevSessionIdRef.current !== props.session.id) {
            normalizedCacheRef.current.clear()
            blocksByIdRef.current.clear()
            visibleGroupsRef.current = []
        }
        prevSessionIdRef.current = props.session.id

        const cache = normalizedCacheRef.current
        const normalized: NormalizedMessage[] = []
        const seen = new Set<string>()
        for (const message of visibleMessages) {
            if (seen.has(message.id)) {
                continue
            }
            seen.add(message.id)
            const cached = cache.get(message.id)
            if (cached && cached.source === message) {
                if (cached.normalized) normalized.push(cached.normalized)
                continue
            }
            const next = normalizeDecryptedMessage(message)
            cache.set(message.id, { source: message, normalized: next })
            if (next) normalized.push(next)
        }
        for (const id of cache.keys()) {
            if (!seen.has(id)) {
                cache.delete(id)
            }
        }
        return normalized
    }, [visibleMessages])

    const goalStateSourceMessages = useMemo(
        () => buildGoalStateMessages(props.messages),
        [props.messages]
    )

    const normalizedGoalStateMessages: NormalizedMessage[] = useMemo(() => {
        const normalized: NormalizedMessage[] = []
        for (const message of goalStateSourceMessages) {
            const next = normalizeDecryptedMessage(message)
            if (next) normalized.push(next)
        }
        return normalized
    }, [goalStateSourceMessages])

    const reduced = useMemo(
        () => reduceChatBlocks(normalizedMessages, props.session.agentState, {
            goalStateMessages: normalizedGoalStateMessages
        }),
        [normalizedMessages, normalizedGoalStateMessages, props.session.agentState]
    )
    const contextBoundaryRef = useRef<NormalizedMessage | null>(null)
    // Paging through the bounded older window must not resurrect usage from
    // before a newer compaction. A fresh tail replaces the remembered fence.
    contextBoundaryRef.current = latestRoomCompactBoundary(props.session, normalizedMessages,
        props.viewMode === 'history' ? contextBoundaryRef.current : null)
    const contextDisplay = roomContextDisplay(props.session, normalizedMessages, reduced.latestUsage, contextBoundaryRef.current)
    const reconciled = useMemo(
        () => reconcileChatBlocks(reduced.blocks, blocksByIdRef.current),
        [reduced.blocks]
    )
    const sessionStatus = useMemo(
        () => buildSessionStatusData({
            goal: reduced.latestGoal,
            tasks: props.session.todos,
            blocks: reconciled.blocks,
            messages: normalizedMessages,
            backgroundTaskCount: props.session.backgroundTaskCount
        }),
        [
            reduced.latestGoal,
            props.session.todos,
            props.session.backgroundTaskCount,
            reconciled.blocks,
            normalizedMessages
        ]
    )
    const hasRunningChildAgent = useMemo(
        () => hasAbortableAgentRun(reduced.blocks),
        [reduced.blocks]
    )

    useEffect(() => {
        blocksByIdRef.current = reconciled.byId
    }, [reconciled.byId])

    const visibleBlocks = useMemo(
        () => buildVisibleChatBlocks(reconciled.blocks.filter(block => {
            if (block.kind === 'user-text') {
                const meta = block.meta as {nativeRoomMaintenance?: string} | undefined
                return block.text.trim() !== '/compact' && meta?.nativeRoomMaintenance !== 'continue'
            }
            if (block.kind !== 'agent-event') return true
            if (block.event.type === 'compact-summary') return false
            if (block.event.type === 'message' && typeof block.event.message === 'string' &&
                /^(?:(?:📦|⚠️) )?Compaction (?:started|completed|failed|canceled|receipt unconfirmed)\b/.test(block.event.message)) return false
            return block.event.type !== 'compact' || !compaction?.hideBoundarySince ||
                block.createdAt < compaction.hideBoundarySince
        }), {
            hasMoreMessages: props.hasMoreMessages,
            previousGroups: visibleGroupsRef.current,
            codexExplorationCollapsed
        }),
        [reconciled.blocks, props.hasMoreMessages, codexExplorationCollapsed, compaction?.hideBoundarySince]
    )

    // Fork-current must compare against assistant-ui message ids (`kind:id`),
    // not raw hub message ids — MessageActions receive the rendered card id,
    // and adjacent assistant blocks join under the first block's id.
    //
    // Calculate the boundary from the tail window, then remember it while the
    // operator reads history. Otherwise changing viewMode to `history` hides
    // a valid current Fork action, and loading older pages can make the last
    // visible historical message look like the current fork boundary.
    const currentTailBoundaryId = useMemo(() => {
        if (props.viewMode !== 'tail') return null
        return findLatestCompletedBoundaryId(
            visibleBlocks,
            props.session.thinking,
            props.session.activeTurnStartedAt ?? null
        )
    }, [props.viewMode, props.session.activeTurnStartedAt, props.session.thinking, visibleBlocks])

    useEffect(() => {
        if (props.viewMode !== 'tail') return
        setRememberedTailBoundary((previous) => (
            previous?.id === currentTailBoundaryId && previous.tailRevision === props.tailRevision
                ? previous
                : { id: currentTailBoundaryId, tailRevision: props.tailRevision }
        ))
    }, [currentTailBoundaryId, props.tailRevision, props.viewMode])

    const latestCompletedBoundaryId = resolveLatestCompletedBoundaryIdForView(
        props.viewMode,
        currentTailBoundaryId,
        rememberedTailBoundary,
        props.tailRevision
    )

    const isLatestCompletedBoundary = useCallback((messageId: string) => {
        return latestCompletedBoundaryId === messageId
    }, [latestCompletedBoundaryId])

    useEffect(() => {
        visibleGroupsRef.current = visibleBlocks.filter(isToolGroupBlock)
    }, [visibleBlocks])

    // "N new messages" counts rendered blocks, not raw messages: a subagent run
    // is dozens of sidechain messages but a single Task card, and a tool_use +
    // tool_result pair is one card.
    const unseenCount = useUnseenBlockCount(props.viewMode, visibleBlocks)

    const outlineItems = useMemo(
        () => buildConversationOutline(reconciled.blocks),
        [reconciled.blocks]
    )

    const [configurationError,setConfigurationError]=useState<string|null>(null)
    const [abortError,setAbortError]=useState<string|null>(null)
    const [configurationPending,setConfigurationPending]=useState(false)
    const configurationInFlight=useRef(false)
    const configure=useCallback((config:NativeAgentConfig)=>{
        if(configurationInFlight.current)return
        configurationInFlight.current=true;setConfigurationPending(true);setConfigurationError(null)
        void props.api.configureRoomAgent(props.session.id,config).then(()=>props.onRefresh())
            .catch(error=>setConfigurationError(error instanceof Error?error.message:String(error)))
            .finally(()=>{configurationInFlight.current=false;setConfigurationPending(false)})
    },[props.api,props.session.id,props.onRefresh])

    // Abort handler
    const handleAbort = useCallback(async () => {
        setAbortError(null)
        try {
            await props.api.abortSession(props.session.id)
        } catch (error) {
            setAbortError(error instanceof Error ? error.message : String(error))
            throw error
        } finally { props.onRefresh() }
    }, [props.api, props.session.id, props.onRefresh])

    // Switch to remote handler
    

    const [sendAcceptance, setSendAcceptance] = useState<{ attemptId: string | null } | null>(null)
    const pendingScheduleRef = useRef<PendingSchedule | null>(null)
    const pendingSendIntentRef = useRef<ComposerSendIntent>('default')
    const attachmentOrderRef = useRef<string[]>([])
    const restoredSendErrorIdRef = useRef<number | null>(null)

    useEffect(() => {
        const error = props.sendError
        if (!error) {
            restoredSendErrorIdRef.current = null
            return
        }
        if (restoredSendErrorIdRef.current === error.id) return
        // A retry cannot carry the original Pi streaming generation. Preserve
        // queue, but deliberately downgrade a failed turn-scoped steer to the
        // HAPI queue so a later active turn is never steered by stale text.
        pendingSendIntentRef.current = getRestoredComposerSendIntent(error.deliveryMode)
        restoredSendErrorIdRef.current = error.id
    }, [props.sendError])

    const handleClearSendError = useCallback(() => {
        pendingSendIntentRef.current = 'default'
        props.onClearSendError?.()
    }, [props.onClearSendError])

    const handleSend = useCallback(async (
        text: string,
        attachments?: AttachmentMetadata[],
        scheduledAt?: number | null,
        intent: ComposerSendIntent = 'default',
    ) => {
        // Room owns scheduling and attachments. Never route a Room message to
        // an independent HAPI scratchlist or create a native Session here.
        if (scheduledAt != null) return
        const deliveryMode = resolveMessageDeliveryMode({
            agentFlavor,
            isSessionThinking: props.session.thinking,
            intent,
            scheduledAt: null,
        })
        const accepted = await props.onSend(text, attachments, null, deliveryMode)
        if (!accepted) {
            if (attachments?.length) throw new MessageNotSentError()
            return
        }
        setSendAcceptance({ attemptId: accepted.attemptId })
        setForceScrollToken((token) => token + 1)
    }, [agentFlavor, props.onSend, props.session.thinking])
    const attachmentAdapter = useMemo(() => createAttachmentAdapter(
        props.uploadApi ?? props.api, props.session.id, undefined, undefined, 10 * 1024 * 1024,
    ), [props.api, props.uploadApi, props.session.id])

    const runtime = useHappyRuntime({
        session: props.session,
        blocks: visibleBlocks,
        messagesVersion: props.messagesVersion,
        historyVersion: props.historyVersion,
        viewMode: props.viewMode,
        isSyncingTail: props.isSyncingTail,
        isLoadingMore: props.isLoadingMoreMessages,
        isSending: props.isSending,
        isRunning: props.session.thinking || hasRunningChildAgent,
        onSendMessage: handleSend,
        attachmentOrderRef,
        onAbort: handleAbort,
        attachmentAdapter,
        allowSendWhenInactive: true,
        pendingScheduleRef,
        pendingSendIntentRef,
    })

    return (
        <div className="flex h-full min-h-0 flex-col">
            {props.roomHeader}
            {compaction && <div role="status" className="shrink-0 border-b border-[var(--app-border)] px-3 py-1.5 text-xs text-[var(--app-hint)]">
                {rt(compaction.label)}
            </div>}
            {configurationError?<p role="alert" className="border-b border-[var(--app-border)] px-3 py-2 text-xs text-red-600">{configurationError}</p>:null}
            {abortError?<p role="alert" className="border-b border-[var(--app-border)] px-3 py-2 text-xs text-amber-700 dark:text-amber-300">{abortError}</p>:null}

            <CursorMigrationBanner metadata={props.session.metadata} />

            {sessionStatus ? <SessionStatusPanel data={sessionStatus} /> : null}

            <div className="flex flex-col min-h-0 flex-1">
            {props.session.teamState && (
                <TeamPanel teamState={props.session.teamState} />
            )}

            {sessionInactive ? (
                <div className="mx-auto w-full max-w-content bg-[var(--app-subtle-bg)] p-3 text-center text-sm text-[var(--app-hint)]">
                    {t('session.inactive.cannotResume')}
                </div>
            ) : null}

            <AssistantRuntimeProvider runtime={runtime}>
                <AbortRestoreConsumer messages={normalizedMessages} onAbortRestore={props.onAbortRestore ?? (() => {})} />
                <DragDropZone disabled={sessionInactive || props.isSending || configurationPending}>
                    <div className="relative flex min-h-0 flex-1 flex-col">
                        <div className="flex shrink-0 justify-end border-b border-[var(--app-border)] px-3 py-1">
                            <button type="button" className="ui-button ui-button-ghost text-xs" aria-label={t('session.outline.open')}
                                aria-expanded={outlineOpen} onClick={() => setOutlineOpen(open => !open)}>
                                {t('session.outline.open')}
                            </button>
                        </div>
                        <div className="flex min-h-0 flex-1 flex-col">

                    <HappyThread
                        // Key with prefix: different components under the same session
                        // (thread and composer) must have distinct keys to avoid
                        // React reconciliation issues when switching sessions rapidly.
                        // Without prefixes, React may reuse the wrong component's DOM/localStorage.
                        key={`thread-${props.session.id}`}
                        api={props.api}
                        session={props.session}
                        serviceTier={effectiveCodexServiceTier}
                        sessionId={props.session.id}
                        metadata={props.session.metadata}
                        disabled={sessionInactive}
                        onRefresh={props.onRefresh}
                        onRetryMessage={props.onRetryMessage}
                        onContinuePlan={() => focusComposerRef.current?.()}
                        historyActionPending={false}
                        onForkConversation={undefined}
                        onRewindConversation={undefined}
                        isLatestCompletedBoundary={isLatestCompletedBoundary}
                        onViewModeChange={props.onViewModeChange}
                        isSyncingTail={props.isSyncingTail}
                        hasLoadedMessages={props.hasLoadedMessages}
                        messagesWarning={props.messagesWarning}
                        hasMoreMessages={props.hasMoreMessages}
                        isLoadingMoreMessages={props.isLoadingMoreMessages}
                        onLoadMore={props.onLoadMore}
                        onCancelLoadMore={props.onCancelLoadMore}
                        unseenCount={unseenCount}
                        rawMessagesCount={visibleMessages.length}
                        normalizedMessagesCount={normalizedMessages.length}
                        messagesVersion={props.messagesVersion}
                        historyVersion={props.historyVersion}
                        forceScrollToken={forceScrollToken}
                        outlineOpen={outlineOpen}
                        outlineItems={outlineItems}
                        onOutlineOpenChange={setOutlineOpen}
                    />
                    </div>

                    <div className={outlineOpen ? 'max-sm:hidden' : undefined}>
                        <HappyComposer
                        roomMode={true}
                        focusInputRef={focusComposerRef}
                        key={`composer-${props.session.id}`}
                        sessionId={props.session.id}
                        showAttachments={props.session.active}
                        canRestoreAttachments={props.session.active}
                        onUploadDraftSnapshot={(text, attachments) => {
                            uploadDraftSnapshotRef.current = { text, attachments }
                        }}
                        attachmentOrderRef={attachmentOrderRef}
                        resolveSessionMentionTooltip={undefined}
                        disabled={props.isSending||configurationPending}
                        pendingSchedule={null}
                        sendAcceptance={sendAcceptance}
                        sendSettlement={props.sendSettlement}
                        onSchedule={undefined}
                        onClearSchedule={undefined}
                        permissionMode={props.session.permissionMode}
                        collaborationMode={codexCollaborationModeSupported ? props.session.collaborationMode : undefined}
                        copilotAgentMode={agentFlavor === 'copilot' ? props.session.copilotAgentMode : undefined}
                        model={props.session.model}
                        modelReasoningEffort={agentFlavor === 'codex' || agentFlavor === 'opencode' ? props.session.modelReasoningEffort : undefined}
                        effort={props.session.effort}
                        agentFlavor={agentFlavor}
                        concurrentClients={props.session.metadata?.capabilities?.concurrentClients}
                        availableModelOptions={
                            agentFlavor === 'codex'
                                ? codexModelOptions
                                : agentFlavor === 'cursor'
                                    ? (
                                        cursorCatalogPending
                                        || !cursorPicker
                                        || cursorPicker.modelOptions.length === 0
                                            ? undefined
                                            : cursorPicker.modelOptions
                                    )
                                    : agentFlavor === 'opencode'
                                        ? opencodeModelOptions
                                        : agentFlavor === 'grok'
                                            ? grokModelOptions
                                        : agentFlavor === 'copilot'
                                            ? copilotModelOptions
                                            : agentFlavor === 'kimi'
                                                ? kimiModelOptions
                                            : agentFlavor === 'agy'
                                                ? agyModelOptions
                                        // Pi gets its provider-qualified model list from the piModels prop;
                                        // feeding piModelOptions here would make the generic Ctrl/Cmd+M
                                        // cycler (getNextModelForFlavor) post a bare modelId string,
                                        // which loses the provider and can pick the wrong cached
                                        // match or throw in runPi. undefined makes the shortcut a no-op
                                        // so Pi model changes go through the settings sheet only.
                                        : undefined
                        }
                        piModels={piModels}
                        piSelectedModel={agentFlavor === 'pi' ? piSelectedModel : undefined}
                        availableModelReasoningEffortOptions={
                            agentFlavor === 'codex'
                                ? codexReasoningEffortOptions
                                : agentFlavor === 'opencode' && opencodeReasoningEffortState.options.length > 0
                                    ? opencodeReasoningEffortState.options
                                    : undefined
                        }
                        availableEffortOptions={
                            agentFlavor === 'grok' && grokEffortState.options.length > 0
                                ? grokEffortState.options
                                : undefined
                        }
                        active={props.session.active}
                        allowSendWhenInactive={false}
                        onResumeStoredDraft={undefined}
                        thinking={props.session.thinking}
                        agentState={props.session.agentState}
                        backgroundTaskCount={props.session.backgroundTaskCount}
                        contextSize={contextDisplay.contextSize}
                        contextCacheRead={contextDisplay.contextCacheRead}
                        contextWindow={contextDisplay.contextWindow ?? piContextWindow}
                        contextModel={contextDisplay.contextModel}
                        contextStatus={contextDisplay.contextStatus}
                        controlledByUser={controlledByUser}
                        onCollaborationModeChange={codexCollaborationModeSupported?collaborationMode=>configure({collaborationMode}):undefined}
                        onCopilotAgentModeChange={
                            undefined
                        }
                        onPermissionModeChange={permissionMode=>configure({permissionMode})}
                        selectedModelBase={
                            agentFlavor === 'cursor' && cursorPicker
                                ? cursorSelectedBaseValue
                                : undefined
                        }
                        selectedModelVariant={
                            agentFlavor === 'cursor' && !cursorCatalogPending
                                ? cursorVariantSelectValue
                                : undefined
                        }
                        modelEffortOptions={
                            agentFlavor === 'cursor'
                                && !cursorCatalogPending
                                && cursorPicker?.mode === 'dual'
                                && cursorModelEffortOptions
                                && cursorModelEffortOptions.length > 1
                                ? cursorModelEffortOptions
                                : undefined
                        }
                        resolveModelVariantsForBase={
                            agentFlavor === 'cursor' && cursorPicker?.mode === 'dual'
                                ? resolveCursorVariantsForBase
                                : undefined
                        }
                        onModelChange={model=>{if(model===null||typeof model==='string')configure({model})}}
                        onModelEffortChange={
                            undefined
                        }
                        onModelReasoningEffortChange={agentFlavor==='codex'?modelReasoningEffort=>configure({modelReasoningEffort}):undefined}
                        onEffortChange={agentFlavor==='claude'?effort=>configure({effort}):undefined}
                        serviceTier={effectiveCodexServiceTier}
                        onServiceTierChange={agentFlavor==='codex'&&codexModelAdvertisesFastTier(props.session.model,codexModelsState.models)?serviceTier=>configure({serviceTier}):undefined}
                        onSwitchToRemote={undefined}
                        onAbortRequest={handleAbort}
                        onOpenSettings={props.onOpenSettings}
                        onTerminal={undefined}
                        terminalUnsupported={false}
                        autocompleteSuggestions={props.autocompleteSuggestions}
                        voiceStatus={voice?.status}
                        voiceMicMuted={voice?.micMuted}
                        onVoiceToggle={undefined}
                        onVoiceMicToggle={undefined}
                        voiceTranscriptionApi={props.api}
                        dictateHotkeyRef={dictateHotkeyRef}
                        sendError={props.sendError ?? null}
                        onClearSendError={handleClearSendError}
                        onSuppressSendErrorRestore={props.onSuppressSendErrorRestore}
                        pendingSendIntentRef={pendingSendIntentRef}
                        />
                    </div>
                    </div>
                </DragDropZone>
            </AssistantRuntimeProvider>
            </div>

            {/* Voice session component - renders nothing but initializes voice backend */}
            {false}

        </div>
    )
}
