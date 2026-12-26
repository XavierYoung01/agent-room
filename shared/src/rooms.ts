import { z } from 'zod'

export const ROOM_SCHEMA_VERSION = 18
export const ROOM_EVENT_PAGE_MAX = 200
export const ROOM_MESSAGE_MAX_LENGTH = 100_000

/** Handles that address the human room owner. They are not members and never receive a delivery. */
export const ROOM_OWNER_MENTION_HANDLES = ['owner', '房主'] as const

/** True when visible text (outside code and quotes) addresses the room owner with @owner or @房主. */
export function mentionsRoomOwner(text: string): boolean {
    let fenced = false
    const visible = text.split('\n').map(line => {
        if (line.trimStart().startsWith('```')) {
            fenced = !fenced
            return ''
        }
        if (fenced || line.trimStart().startsWith('>')) return ''
        return line.replace(/`[^`]*`/g, '')
    }).join('\n').toLocaleLowerCase()
    // "@房主请看" is common Chinese writing with no space, so that handle may run into the next word.
    return /(?:^|[^\p{L}\p{N}_@-])@(?:owner(?=$|[^\p{L}\p{N}_\-/.])|房主)/u.test(visible)
}

/** A human-managed request addressed visibly to the Room owner. */
export function requestsRoomOwnerReply(text: string): boolean {
    return mentionsRoomOwner(text) && /\[(需处理|需要回复|需回复)\]\s*$/u.test(text)
}

export const RoomReplyDismissalSchema = z.object({
    commandId: z.string().uuid(),
    eventIds: z.array(z.string().uuid()).min(1).max(200).refine(ids => new Set(ids).size === ids.length)
}).strict()

export const RoomActorKindSchema = z.enum(['human', 'manager', 'worker', 'system', 'reminder'])
export type RoomActorKind = z.infer<typeof RoomActorKindSchema>

export const RoomMemberKindSchema = z.enum(['manager', 'worker'])
export type RoomMemberKind = z.infer<typeof RoomMemberKindSchema>

export const RoomProviderSchema = z.enum(['qwen', 'claude', 'codex', 'pi', 'agy', 'system'])
export type RoomProvider = z.infer<typeof RoomProviderSchema>

/** Evidence about one bound native session, never a provider-wide availability claim. */
export type RoomReachLimitStatus = {
    memberId: string
    provider: 'claude' | 'codex'
    phase: 'unknown' | 'limited' | 'recheck_due' | 'recovered'
    source: 'claude-stop-failure' | 'codex-turn-completed' | null
    observedAt: number | null
    resetAt: number | null
    recoveredAt: number | null
}

export const RoomMemberStateSchema = z.enum(['invited', 'ready', 'busy', 'held', 'offline', 'enrollment-needed', 'removed'])
export type RoomMemberState = z.infer<typeof RoomMemberStateSchema>

export const RoomDeliveryStateSchema = z.enum(['pending', 'sending', 'accepted', 'unknown', 'failed', 'canceled'])
export type RoomDeliveryState = z.infer<typeof RoomDeliveryStateSchema>

export const CLAUDE_AWAITING_NATIVE_TURN_REASON = 'Claude wake acknowledged; awaiting bound native turn completion before confirming delivery'
export function isClaudeAwaitingNativeTurn(state: RoomDeliveryState | 'unavailable' | null | undefined, reason: string | null | undefined): boolean {
    return state === 'unknown' && reason === CLAUDE_AWAITING_NATIVE_TURN_REASON
}

export const RoomCapabilityStatusSchema = z.enum(['exact', 'inferred', 'unavailable'])
export type RoomCapabilityStatus = z.infer<typeof RoomCapabilityStatusSchema>

export const RoomEventKindSchema = z.enum([
    'room_created',
    'room_deleted',
    'room_restored',
    'room_renamed',
    'room_settings_updated',
    'room_recipients_updated',
    'manager_transferred',
    'owner_reply_dismissed',
    'room_termination_requested',
    'room_termination_updated',
    'room_termination_completed',
    'message',
    'arrangement_amended',
    'member_added',
    'member_renamed',
    'member_removed',
    'member_controlled',
    'assignment_created',
    'assignment_updated',
    'delivery_updated',
    'completion_reported',
    'reminder_received',
    'manager_decision',
    'artifact_submitted',
    'attention_required',
    'processing_updated'
])
export type RoomEventKind = z.infer<typeof RoomEventKindSchema>

export const RoomManagerTransferSchema = z.object({
    commandId: z.string().uuid(),
    expectedManagerId: z.string().uuid(),
    expectedRosterVersion: z.number().int().positive(),
    memberId: z.string().uuid(),
    expectedControlEpoch: z.number().int().nonnegative()
}).strict()
export type RoomManagerTransfer = z.infer<typeof RoomManagerTransferSchema>

export const RoomActorSchema = z.object({
    id: z.string().min(1).max(200),
    kind: RoomActorKindSchema,
    displayName: z.string().min(1).max(120)
})
export type RoomActor = z.infer<typeof RoomActorSchema>

export const RoomCapabilitiesSchema = z.object({
    message: RoomCapabilityStatusSchema,
    interrupt: RoomCapabilityStatusSchema,
    resume: RoomCapabilityStatusSchema,
    takeover: RoomCapabilityStatusSchema
})
export type RoomCapabilities = z.infer<typeof RoomCapabilitiesSchema>

export const RoomCreateRequestSchema = z.object({
    commandId: z.string().uuid(),
    name: z.string().trim().min(1).max(120),
    directory: z.string().max(4096),
    arrangement: z.string().max(100_000),
    managerProvider: z.enum(['codex', 'claude', 'agy']).optional(),
    managerMachineId: z.string().min(1).max(512).optional(),
    managerResume: z.object({nativeSessionId:z.string().uuid(),providerStoreFingerprint:z.string().regex(/^[0-9a-f]{64}$/)}).strict().optional(),
    confirmPreviousProcessEnded:z.literal(true).optional()
}).refine(input=>!input.managerResume||input.confirmPreviousProcessEnded===true,
    {message:'Confirm the original process has ended before adopting a Manager conversation',path:['confirmPreviousProcessEnded']})
export type RoomCreateRequest = z.infer<typeof RoomCreateRequestSchema>

export const RoomDeleteRequestSchema = z.object({
    commandId: z.string().uuid(),
    confirmation: z.string().min(1).max(120)
})
export type RoomDeleteRequest = z.infer<typeof RoomDeleteRequestSchema>

export const RoomTerminateRequestSchema = z.object({
    commandId: z.string().uuid(), confirmation: z.string().min(1).max(120),
    stopConfirmation: z.literal('STOP ROOM AGENTS'),
    expectedRosterVersion: z.number().int().nonnegative(),
    expectedDecisionGeneration: z.number().int().nonnegative(),
    targetDigest: z.string().regex(/^[a-f0-9]{64}$/)
})
export type RoomTerminateRequest = z.infer<typeof RoomTerminateRequestSchema>

export const RoomRestoreRequestSchema = z.object({ commandId: z.string().uuid() })
export type RoomRestoreRequest = z.infer<typeof RoomRestoreRequestSchema>
export const RoomRenameRequestSchema = z.object({ commandId: z.string().uuid(), name: z.string().trim().min(1).max(120) })
export type RoomRenameRequest = z.infer<typeof RoomRenameRequestSchema>

export const RoomClearRestartRequestSchema = z.object({
    commandId: z.string().uuid(), expectedRestartCommandId: z.string().uuid(),
    expectedGeneration: z.number().int().positive(), confirmation: z.literal('NO AGENT RUNNING')
})
export type RoomClearRestartRequest = z.infer<typeof RoomClearRestartRequestSchema>

export const RoomMessageRequestSchema = z.object({
    commandId: z.string().uuid(),
    text: z.string().trim().max(ROOM_MESSAGE_MAX_LENGTH),
    imageIds: z.array(z.string().uuid()).max(4).default([]),
    recipientIds: z.array(z.string().uuid()).max(32).default([]),
    recipientSelectionRevision: z.number().int().nonnegative().optional(),
    replyToEventId: z.string().uuid().nullable().optional(),
    referenceEventIds: z.array(z.string().uuid()).min(1).max(20).optional()
}).refine(value => value.text.length > 0 || value.imageIds.length > 0, 'Message text or an image is required')
export type RoomMessageRequest = z.infer<typeof RoomMessageRequestSchema>

export const RoomProcessingStateSchema = z.enum(['received', 'queued', 'processing', 'review', 'blocked', 'completed'])
export type RoomProcessingState = z.infer<typeof RoomProcessingStateSchema>
export const RoomProcessingUpdateRequestSchema = z.object({
    commandId: z.string().uuid(),
    eventId: z.string().uuid(),
    expectedVersion: z.number().int().positive(),
    state: RoomProcessingStateSchema.exclude(['received']),
    reason: z.string().trim().min(1).max(2_000)
}).strict()
export type RoomProcessingUpdateRequest = z.infer<typeof RoomProcessingUpdateRequestSchema>

export type RoomImage = {
    id: string
    roomId: string
    mimeType: 'image/png' | 'image/jpeg'
    width: number
    height: number
    size: number
    sha256: string
    originalName: string
    url: string
}

export const RoomArrangementPatchSchema = z.object({
    commandId: z.string().uuid(),
    expectedRevision: z.number().int().positive(),
    arrangement: z.string().trim().min(1).max(100_000)
})
export type RoomArrangementPatch = z.infer<typeof RoomArrangementPatchSchema>

export const RoomMemberCreateSchema = z.object({
    commandId: z.string().uuid(),
    kind: RoomMemberKindSchema.default('worker'),
    displayName: z.string().trim().min(1).max(120),
    role: z.string().trim().min(1).max(500),
    provider: RoomProviderSchema,
    sessionId: z.string().min(1).max(300).nullable().optional(),
    machineId: z.string().min(1).max(300).nullable().optional(),
    state: RoomMemberStateSchema.default('invited'),
    capabilities: RoomCapabilitiesSchema
})
export type RoomMemberCreate = z.infer<typeof RoomMemberCreateSchema>

export const RoomOwnedWorkerCreateSchema = z.discriminatedUnion('provider', [
    z.object({ commandId: z.string().uuid(), displayName: z.string().trim().min(1).max(120),
        role: z.string().trim().min(1).max(500), provider: z.literal('claude'),
        permissionMode: z.enum(['default', 'plan']), directory: z.string().max(4096).optional(), trustWorkspace: z.literal(true) }),
    z.object({ commandId: z.string().uuid(), displayName: z.string().trim().min(1).max(120),
        role: z.string().trim().min(1).max(500), provider: z.literal('codex'),
        permissionMode: z.enum(['read-only', 'workspace-write']), directory: z.string().max(4096).optional(), trustWorkspace: z.literal(true) })
])
export type RoomOwnedWorkerCreate = z.infer<typeof RoomOwnedWorkerCreateSchema>

export const RoomOwnedWorkerRestartSchema = z.object({
    commandId: z.string().uuid(), expectedControlEpoch: z.number().int().nonnegative(),
    trustWorkspace: z.literal(true)
})
export type RoomOwnedWorkerRestart = z.infer<typeof RoomOwnedWorkerRestartSchema>

export const RoomMemberControlSchema = z.object({
    commandId: z.string().uuid(),
    expectedControlEpoch: z.number().int().nonnegative(),
    action: z.enum(['hold', 'takeover', 'release', 'interrupt'])
})
export type RoomMemberControl = z.infer<typeof RoomMemberControlSchema>

export const RoomMemberRemoveSchema = z.object({ commandId: z.string().uuid() })
export type RoomMemberRemove = z.infer<typeof RoomMemberRemoveSchema>

export const RoomMemberRenameSchema = z.object({ commandId: z.string().uuid(), displayName: z.string().trim().min(1).max(120) })
export type RoomMemberRename = z.infer<typeof RoomMemberRenameSchema>

export const RoomCompletionRequestSchema = z.object({
    commandId: z.string().uuid(),
    assignmentId: z.string().uuid(),
    nativeTurnId: z.string().min(1).max(300).optional(),
    status: z.enum(['completed', 'blocked', 'partial']),
    outcome: z.string().trim().min(1).max(20_000),
    artifactIds: z.array(z.string().uuid()).max(100).default([]),
    nextOwnerId: z.string().uuid().nullable().optional()
})
export type RoomCompletionRequest = z.infer<typeof RoomCompletionRequestSchema>

export const RoomSupervisionCancelSchema = z.object({ commandId: z.string().uuid() })
export const RoomSettingsUpdateSchema = z.object({
    commandId: z.string().uuid(),
    expectedRevision: z.number().int().nonnegative(),
    autoSupervision: z.boolean()
}).strict()
export const RoomRecipientsUpdateSchema = z.object({
    commandId: z.string().uuid(),
    expectedRevision: z.number().int().nonnegative(),
    memberIds: z.array(z.string().uuid()).min(1).max(32).refine(ids => new Set(ids).size === ids.length)
}).strict()
export type RoomMessageRecipients = { memberIds: string[]; revision: number }
export type RoomSettings = { autoSupervision: boolean; revision: number }

export type RoomManagerSupervisionSummary = {
    id: string
    state: 'active' | 'cancelled' | 'stopped'
    cycle: number
    nextWakeAt: number | null
    lastRoundAt: number | null
    lastWakeState: 'queued' | 'deferred' | null
    lastDeliveryState: string | null
    endedAt: number | null
    endReason: string | null
}

export const RoomOwnerMentionReadsSchema = z.object({
    eventIds: z.array(z.string().uuid()).min(1).max(200)
})
export type RoomOwnerMentionReads = z.infer<typeof RoomOwnerMentionReadsSchema>

export const RoomWorkerPostSchema = z.object({
    commandId: z.string().uuid(),
    text: z.string().trim().min(1).max(ROOM_MESSAGE_MAX_LENGTH),
    recipientIds: z.array(z.string().uuid()).max(32).default([]),
    assignmentId: z.string().uuid().nullable().optional(),
    externalEventId: z.string().uuid().optional(),
    replyToEventId: z.union([z.string().uuid(), z.string().regex(/^#?[1-9][0-9]*$/)]).nullable().optional(),
    referenceEventIds: z.array(z.union([z.string().uuid(), z.string().regex(/^#?[1-9][0-9]*$/)])).min(1).max(20).optional()
})
export type RoomWorkerPost = z.infer<typeof RoomWorkerPostSchema>

export const RoomReminderEventSchema = z.object({
    commandId: z.string().uuid(),
    provider: z.string().min(1).max(120),
    reminderId: z.string().min(1).max(300),
    cycleId: z.string().min(1).max(300),
    text: z.string().trim().min(1).max(20_000)
})
export type RoomReminderEvent = z.infer<typeof RoomReminderEventSchema>

export const RoomScheduledReminderSchema = z.object({
    commandId: z.string().uuid().optional(),
    memberId: z.string().uuid(),
    message: z.string().trim().min(1).max(2_000).refine(value => !/[\x00-\x1f\x7f]/.test(value), 'Reminder message must be one line'),
    afterSeconds: z.number().int().min(1).max(365 * 24 * 60 * 60)
})
export type RoomScheduledReminder = z.infer<typeof RoomScheduledReminderSchema>

export type RoomReminder = {
    id: string
    kind: 'timer' | 'condition' | 'batch' | 'continuation'
    state: string
    message: string
    due_at: number
    created_at: number
    updated_at: number
    prompt_count: number
    waiting_for: string | null
    room_id: string | null
    terminal_delivery_state?: RoomDeliveryState | 'unavailable' | null
    terminal_delivery_reason?: string | null
    terminal_delivery_attention?: 'native_prompt' | 'waiting_approval' | 'waiting_user' | 'stalled' | null
    room_event_id?: string | null
    member_id: string | null
    events?: Array<{ at: number; type: string; detail: Record<string, unknown> | null }>
}

export const RoomArtifactSubmitSchema = z.object({
    commandId: z.string().uuid(),
    assignmentId: z.string().uuid().nullable().optional(),
    displayPath: z.string().trim().min(1).max(1_024),
    originalPath: z.string().trim().min(1).max(4_096),
    mimeType: z.string().trim().min(1).max(200),
    contentBase64: z.string().min(1)
})
export type RoomArtifactSubmit = z.infer<typeof RoomArtifactSubmitSchema>

export type RoomArtifact = {
    id: string
    roomId: string
    assignmentId: string | null
    contentHash: string
    displayPath: string
    originalPath: string
    snapshotPath: string
    mimeType: string
    size: number
    createdAt: number
}

export type RoomAgentInventoryItem = {
    id: string
    source: 'hapi' | 'process' | 'web-terminal'
    purpose?: 'agent' | 'room-manager'
    availableForAttachment?: boolean
    provider: 'claude' | 'codex'
    hapiSessionId: string | null
    nativeSessionId: string | null
    machineId: string | null
    host: string
    pid: number | null
    processStartedAt: string | null
    directory: string | null
    label: string | null
    state: 'connected' | 'saved' | 'enrollment-needed'
    identityConfidence: RoomCapabilityStatus
    roomId: string | null
    capabilities: RoomCapabilities
    terminalTabId: string | null
    terminalWorkspaceId: string | null
    terminalWorkspaceTitle: string | null
    terminalUrl: string | null
    activity: 'working' | 'idle' | 'waiting_user' | 'waiting_approval' | 'offline' | null
    activitySource: 'native' | 'inferred'
    terminalOutputRecent?: boolean
    observedAt: number
    lastActivityAt: number | null
    model: string | null
}

export type RoomClaudeQuestion = {
    requestId: string
    roomId: string
    memberId: string
    eventId: string
    question: string
    options: string[]
    state: 'pending' | 'answered' | 'consumed' | 'expired'
    expiresAt: number
    answer: string | null
}

export type RoomNativePrompt = {
    requestId: string
    roomId: string
    memberId: string
    provider: 'claude' | 'codex'
    kind: 'permission' | 'command_approval' | 'file_approval' | 'permissions_approval'
    state: 'pending' | 'answered' | 'consumed' | 'expired' | 'terminal_takeover' | 'fallback' | 'resolved'
    eventId: string
    expiresAt: number
    createdAt: number
    // Full provider input is deliberately absent from list and room events.
}

export type RoomNativePromptDetail = RoomNativePrompt & {
    detail: Record<string, unknown>
    availableDecisions: Array<'allow_once' | 'deny'>
}

export type RoomCodexQuestion = {
    requestId: string
    roomId: string
    memberId: string
    eventId: string
    state: 'pending' | 'human_only' | 'submitting' | 'resolved' | 'terminal_answered' | 'expired' | 'unknown'
    ownerAnswerable: boolean
    expiresAt: number
}

export type RoomCodexQuestionDetail = RoomCodexQuestion & { question: string; options: Array<{ label: string; description: string | null }> }

export type RoomRecord = {
    id: string
    namespace: string
    name: string
    directory: string
    lifecycleState: 'active' | 'deleting' | 'deleted' | 'closed'
    ownerUserId: number
    managerMemberId: string
    arrangement: string
    arrangementRevision: number
    eventSeq: number
    rosterVersion: number
    decisionGeneration: number
    managerCursor: number
    createdAt: number
    updatedAt: number
}

export const RoomManagerActionSchema = z.discriminatedUnion('type', [
    z.object({
        type: z.literal('post'),
        text: z.string().trim().min(1).max(20_000),
        sourceEventIds: z.array(z.string().uuid()).min(1).max(50)
    }),
    z.object({
        type: z.literal('dispatch'),
        memberId: z.string().uuid(),
        instruction: z.string().trim().min(1).max(50_000),
        sourceEventIds: z.array(z.string().uuid()).min(1).max(50)
    }),
    z.object({
        type: z.literal('request_status'),
        memberId: z.string().uuid(),
        sourceEventIds: z.array(z.string().uuid()).min(1).max(50)
    })
])
export type RoomManagerAction = z.infer<typeof RoomManagerActionSchema>

export const RoomManagerDecisionSchema = z.object({
    sourceCursor: z.number().int().nonnegative(),
    instructionRevision: z.number().int().positive(),
    actions: z.array(RoomManagerActionSchema).max(20),
    reason: z.string().trim().min(1).max(2_000)
})
export type RoomManagerDecision = z.infer<typeof RoomManagerDecisionSchema>

export type RoomMember = {
    id: string
    roomId: string
    kind: RoomMemberKind
    origin: 'owned' | 'attached'
    /** Execution transport is independent of Room ownership. A Room-owned
     * native agent must never be stopped through the legacy WT tab path. */
    executionBackend: 'legacy-wt' | 'native-hapi' | 'external-hapi' | 'unknown'
    displayName: string
    role: string
    provider: RoomProvider
    sessionId: string | null
    machineId: string | null
    state: RoomMemberState
    capabilities: RoomCapabilities
    controlEpoch: number
    automationHeld: boolean
    /** Archived Agents remain visible but cannot participate in Room delivery. */
    archivedAt?: number | null
    createdAt: number
    updatedAt: number
}

export type RoomEvent = {
    id: string
    roomId: string
    seq: number
    commandId: string | null
    externalEventId: string | null
    actor: RoomActor
    kind: RoomEventKind
    recipientIds: string[]
    assignmentId: string | null
    causeEventId: string | null
    payload: Record<string, unknown>
    createdAt: number
    schemaVersion: number
}

export type RoomDelivery = {
    id: string
    roomId: string
    eventId: string
    memberId: string
    sessionId: string
    controlEpoch: number
    state: RoomDeliveryState
    attemptCount: number
    attemptId: string | null
    nextAttemptAt: number | null
    nativeReceipt: string | null
    uncertaintyReason: string | null
    lastError: string | null
    createdAt: number
    updatedAt: number
}

export const RoomDeliveryAttentionRequestSchema = z.object({
    deliveryIds: z.array(z.string().uuid()).max(500)
})
export type RoomDeliveryAttention = 'native_prompt' | 'waiting_approval' | 'waiting_user' | 'stalled' | null

export type RoomMemberIdentity = Pick<RoomMember,'id'|'kind'|'provider'|'displayName'|'createdAt'>

export type RoomSnapshot = {
    room: RoomRecord
    members: RoomMember[]
    historicalMembers?: RoomMemberIdentity[]
    pendingDeliveries: RoomDelivery[]
    ownedCleanupPending?: Array<{ memberId: string; displayName: string }>
}

export const RoomEventHistoryQuerySchema = z.object({
    beforeSeq: z.coerce.number().int().positive().optional(),
    limit: z.coerce.number().int().min(1).max(ROOM_EVENT_PAGE_MAX).default(100)
}).strict()

export type RoomEventHistoryPage = {
    events: RoomEvent[]
    nextBeforeSeq: number | null
    nextAfterSeq: number
}

export type RoomInboxMessage = Pick<RoomEvent, 'id' | 'seq' | 'createdAt'> & {
    actor: Pick<RoomActor, 'displayName'>
    payload: { text: string }
}

export const RoomEventPageQuerySchema = z.object({
    afterSeq: z.coerce.number().int().nonnegative().default(0),
    limit: z.coerce.number().int().min(1).max(ROOM_EVENT_PAGE_MAX).default(100)
})

export const RoomMessageSearchQuerySchema = z.object({
    q: z.string().trim().max(200).default(''),
    actorId: z.string().min(1).max(180).optional(),
    actorIds: z.array(z.string().min(1).max(180)).max(50).optional(),
    beforeSeq: z.coerce.number().int().positive().optional(),
    limit: z.coerce.number().int().min(1).max(50).default(20)
}).refine(value => value.q.length > 0 || Boolean(value.actorId) || Boolean(value.actorIds?.length), 'Choose a speaker or enter a keyword')

export type RoomMessageSearchQuery = z.infer<typeof RoomMessageSearchQuerySchema>
export type RoomMessageSearchResult = {
    eventId: string
    seq: number
    actor: RoomActor
    createdAt: number
    preview: string
    hasImages: boolean
}
export type RoomMessageSearchPage = {
    results: RoomMessageSearchResult[]
    nextBeforeSeq: number | null
    hasMore: boolean
    scannedCount: number
}
export const RoomMessageSpeakersQuerySchema = z.object({
    afterId: z.string().min(1).max(180).optional(),
    limit: z.coerce.number().int().min(1).max(200).default(100)
})
export type RoomMessageSpeakersQuery = z.infer<typeof RoomMessageSpeakersQuerySchema>
export type RoomMessageSpeakers = { speakers: RoomActor[]; nextAfterId: string | null }
