import { isAbsolute, relative } from 'node:path'
import { z } from 'zod'
import { PiConnectionSchema } from './piConnection'
export const ROOM_CLAUDE_CREATION_DEFAULTS = { model: 'opus', effort: 'medium' } as const
export const RoomNativeProviderSchema = z.enum(['claude', 'codex', 'pi', 'agy'])
export type RoomNativeProvider = z.infer<typeof RoomNativeProviderSchema>

/** Lifecycle is deliberately independent of how a provider session was acquired. */
export const RoomWorkerLifecycleSchema = z.enum(['permanent', 'task', 'legacy-unclassified'])
export type RoomWorkerLifecycle = z.infer<typeof RoomWorkerLifecycleSchema>

export const RoomNativeOriginSchema = z.enum(['created', 'resumed', 'attached', 'legacy-wt'])
export type RoomNativeOrigin = z.infer<typeof RoomNativeOriginSchema>

export const RoomContextPolicySchema = z.discriminatedUnion('mode', [
    z.object({ mode: z.literal('off') }).strict(),
    z.object({ mode: z.literal('notify-only'), triggerPercent: z.number().int().min(40).max(100) }).strict(),
    z.object({ mode: z.literal('automatic'), triggerPercent: z.number().int().min(40).max(100),
        reserveTokens: z.number().int().min(1_000).max(500_000) }).strict()
])
export type RoomContextPolicy = z.infer<typeof RoomContextPolicySchema>

/** Read-only bootstrap snapshot. A missing window keeps the provider default. */
export const RoomCodexContextSetupSchema = z.object({
    nativeSessionId: z.string().uuid(),
    revision: z.number().int().positive(),
    policy: RoomContextPolicySchema,
    model: z.string().nullable(),
    windowTokens: z.number().int().positive().nullable()
}).strict()
export type RoomCodexContextSetup = z.infer<typeof RoomCodexContextSetupSchema>

/** Owner-requested defaults for an unconfigured Room; explicit saved policies win. */
export const ROOM_DEFAULT_DELEGATION_POLICY = {
    managerMayCreateTaskAgents: true,
    allowUnknownProviderResource: true,
    allowedProviders: ['claude', 'codex'] as Array<'claude' | 'codex'>,
    allowedWorkspaceRoots: ['/'] as string[],
    maxConcurrent: null,
    maxPerAssignment: null,
    maxTotal: null,
    maxTokensPerTask: 200_000
} as const

export const RoomTaskDelegationPolicySchema = z.object({
    managerMayCreateTaskAgents: z.boolean(),
    allowUnknownProviderResource: z.boolean().optional(),
    allowedProviders: z.array(z.enum(['claude', 'codex'])).max(2),
    /** Canonical absolute paths. The Runner rechecks realpath immediately before launch. */
    allowedWorkspaceRoots: z.array(z.string().min(1).max(4096)).max(32),
    /** Retired count caps: accept legacy values; effective policies expose null. */
    maxConcurrent: z.number().int().nonnegative().nullable().default(null),
    maxPerAssignment: z.number().int().nonnegative().nullable().default(null),
    maxTotal: z.number().int().nonnegative().nullable().default(null),
    maxTokensPerTask: z.number().int().min(0).max(100_000_000)
}).strict()
export type RoomTaskDelegationPolicy = z.infer<typeof RoomTaskDelegationPolicySchema>

export const RoomTaskAgentRequestSchema = z.object({
    commandId: z.string().uuid(),
    assignmentId: z.string().uuid().optional(),
    provider: z.enum(['claude', 'codex']),
    workspace: z.string().min(1).max(4096),
    objective: z.string().trim().min(1).max(20_000).default('Task Agent'),
    expectedOutput: z.string().trim().max(2_000).default(''),
    maxTokens: z.number().int().positive().max(100_000_000).optional(),
    displayName: z.string().trim().min(1).max(80).optional(),
    /** Chosen from the native catalog (room_models); applied in the same call that sets the Room defaults at first enrollment.
     * Not stored: it is part of request_hash, so the same commandId with other values conflicts. */
    model: z.string().trim().min(1).max(256).optional(),
    effort: z.string().trim().min(1).max(64).optional()
}).strict()
export type RoomTaskAgentRequest = z.infer<typeof RoomTaskAgentRequestSchema>
export type RoomTaskAgentInput = z.input<typeof RoomTaskAgentRequestSchema>

export const RoomPermanentAgentRequestSchema = z.object({
    commandId: z.string().uuid(),
    role: z.enum(['manager', 'decision', 'worker']),
    displayName: z.string().trim().min(1).max(80),
    provider: RoomNativeProviderSchema,
    workspace: z.string().min(1).max(4096),
    machineId: z.string().min(1).max(512),
    contextPolicy: RoomContextPolicySchema.default({ mode: 'off' }),
    resume: z.object({ nativeSessionId: z.string().uuid(),
        providerStoreFingerprint: z.string().regex(/^[0-9a-f]{64}$/) }).strict().optional()
}).strict()
export type RoomPermanentAgentRequest = z.infer<typeof RoomPermanentAgentRequestSchema>

export const RoomOwnerTaskAgentRequestSchema = RoomPermanentAgentRequestSchema.omit({ role: true, contextPolicy: true })
    .extend({ objective: z.string().trim().min(1).max(20_000) }).strict()
export type RoomOwnerTaskAgentRequest = z.infer<typeof RoomOwnerTaskAgentRequestSchema>

/** Hub-to-Runner command. The Runner supplies its own generation; a remote
 * caller may not choose it or smuggle spawn options into this request. */
export const RoomNativeTaskDispatchSchema = z.object({
    namespace: z.string().min(1).max(512),
    roomId: z.string().uuid(),
    commandId: z.string().uuid(),
    memberId: z.string().uuid(),
    launchNonce: z.string().uuid(),
    provider: RoomNativeProviderSchema,
    workspace: z.string().min(1).max(4096),
    machineId: z.string().min(1).max(512),
    resume: z.object({ nativeSessionId: z.string().uuid(),
        providerStoreFingerprint: z.string().regex(/^[0-9a-f]{64}$/) }).strict().optional()
}).strict()
export type RoomNativeTaskDispatch = z.infer<typeof RoomNativeTaskDispatchSchema>
export const RoomNativeTaskInspectionRequestSchema = RoomNativeTaskDispatchSchema.extend({ discardSetup: z.literal(true).optional() }).strict()
export type RoomNativeTaskInspectionRequest = z.infer<typeof RoomNativeTaskInspectionRequestSchema>

/** Nonsecret Runner-to-child launch identity. Never treated as authority. */
export const RoomNativeTaskProcessBindingSchema = RoomNativeTaskDispatchSchema.extend({
    runnerGeneration: z.string().min(1).max(512)
}).strict()
export type RoomNativeTaskProcessBinding = z.infer<typeof RoomNativeTaskProcessBindingSchema>

/** Hub-to-exact-HAPI-session RPC. The token is never sent in argv or env. */
export const RoomNativeEnrollmentRequestSchema = z.object({
    binding: RoomNativeTaskProcessBindingSchema,
    hapiSessionId: z.string().min(1).max(512),
    nativeSessionKey: z.string().min(1).max(512),
    providerStoreFingerprint: z.string().regex(/^[0-9a-f]{64}$/),
    credentialId: z.string().uuid(),
    token: z.string().regex(/^room_[A-Za-z0-9_-]{43}$/)
}).strict()
export type RoomNativeEnrollmentRequest = z.infer<typeof RoomNativeEnrollmentRequestSchema>
export const RoomNativeEnrollmentAckSchema = z.object({
    hapiSessionId: z.string().min(1).max(512),
    credentialId: z.string().uuid(),
    runnerGeneration: z.string().min(1).max(512)
}).strict()

/** Nonsecret, session-scoped proof that the currently connected child still
 * holds the exact credential. A persisted HAPI session row is insufficient. */
export const RoomNativeEnrollmentInspectionRequestSchema = RoomNativeEnrollmentRequestSchema.omit({ token: true })
export type RoomNativeEnrollmentInspectionRequest = z.infer<typeof RoomNativeEnrollmentInspectionRequestSchema>

/** A Runner-attested identity, validated again at the Hub boundary. */
export const RoomNativeTaskLaunchReceiptSchema = z.object({
    roomId: z.string().uuid(),
    commandId: z.string().uuid(),
    memberId: z.string().uuid(),
    launchNonce: z.string().uuid(),
    provider: RoomNativeProviderSchema,
    nativeSessionKey: z.string().min(1).max(512),
    providerStoreFingerprint: z.string().regex(/^[0-9a-f]{64}$/),
    hapiSessionId: z.string().min(1).max(512),
    machineId: z.string().min(1).max(512),
    runnerGeneration: z.string().min(1).max(512)
}).strict()
export type RoomNativeTaskLaunchReceipt = z.infer<typeof RoomNativeTaskLaunchReceiptSchema>

export const RoomNativeLaunchFailureProofSchema = RoomNativeTaskLaunchReceiptSchema.extend({
    reason: z.enum(['not_started', 'verified_exit'])
}).strict()
export type RoomNativeLaunchFailureProof = z.infer<typeof RoomNativeLaunchFailureProofSchema>
export const RoomNativeInitialFailureProofSchema = RoomNativeTaskProcessBindingSchema.omit({ resume: true }).extend({
    reason: z.enum(['not_started', 'verified_exit']), pid: z.number().int().positive().optional(),
}).strict().refine(value => value.reason !== 'verified_exit' || value.pid !== undefined)
export type RoomNativeInitialFailureProof = z.infer<typeof RoomNativeInitialFailureProofSchema>

export const RoomNativeTaskLaunchResultSchema = z.discriminatedUnion('state', [
    z.object({ state: z.literal('bound'), receipt: RoomNativeTaskLaunchReceiptSchema }).strict(),
    z.object({ state: z.literal('unknown_attempt') }).strict()
])
export const RoomNativeTaskInspectionResultSchema = z.discriminatedUnion('state', [
    z.object({ state: z.literal('initial_failed'), proof: RoomNativeInitialFailureProofSchema }).strict(),
    z.object({ state: z.literal('failed'), proof: RoomNativeLaunchFailureProofSchema }).strict(),
    z.object({ state: z.literal('bound'), receipt: RoomNativeTaskLaunchReceiptSchema }).strict(),
    z.object({ state: z.literal('unknown_attempt') }).strict(),
    z.object({ state: z.literal('starting') }).strict(),
    z.object({ state: z.literal('absent') }).strict()
])

export const RoomNativeSessionRenameRequestSchema = z.object({
    launch: RoomNativeTaskDispatchSchema,
    hapiSessionId: z.string().min(1).max(512),
    nativeSessionKey: z.string().min(1).max(512),
    providerStoreFingerprint: z.string().regex(/^[0-9a-f]{64}$/),
    title: z.string().trim().min(1).max(512).refine(value => !/[\r\n\x00-\x1f]/.test(value))
}).strict()
export type RoomNativeSessionRenameRequest = z.infer<typeof RoomNativeSessionRenameRequestSchema>

export type RoomManagerLease = {
    roomId: string
    memberId: string
    generation: number
    controlEpoch: number
    policyRevision: number
    credentialId: string
    state: 'active' | 'held' | 'unknown'
}

export type RoomTaskCapacity = {
    active: number
    inAssignment: number
    total: number
    providerResource: 'available' | 'limited' | 'unknown'
}

export type RoomTaskAuthorization = { allowed: true } | { allowed: false; reason: string }

function withinCanonicalRoot(path: string, root: string): boolean {
    if (!isAbsolute(path) || !isAbsolute(root)) return false
    const suffix = relative(root, path)
    return suffix === '' || (suffix !== '..' && !suffix.startsWith('../') && !isAbsolute(suffix))
}

/** Admission check only. Caller must transact with the current lease, policy and counters. */
export function authorizeTaskAgent(input: {
    request: RoomTaskAgentRequest
    policy: RoomTaskDelegationPolicy
    currentPolicyRevision: number
    lease: RoomManagerLease
    roomId: string
    managerMemberId: string
    managerGeneration: number
    managerControlEpoch: number
    roomState: 'active' | 'deleted' | 'deleting' | 'closed'
    capacity: RoomTaskCapacity
}): RoomTaskAuthorization {
    const { request, policy, lease, capacity } = input
    if (input.roomState !== 'active') return { allowed: false, reason: 'Room is not active' }
    if (!policy.managerMayCreateTaskAgents) return { allowed: false, reason: 'Owner has not delegated task-agent creation' }
    if (lease.roomId !== input.roomId || lease.memberId !== input.managerMemberId ||
        lease.generation !== input.managerGeneration || lease.controlEpoch !== input.managerControlEpoch ||
        lease.policyRevision !== input.currentPolicyRevision || lease.state !== 'active' || !lease.credentialId) {
        return { allowed: false, reason: 'Manager lease or policy revision is stale' }
    }
    if (!policy.allowedProviders.includes(request.provider)) return { allowed: false, reason: 'Provider is not delegated' }
    if (!policy.allowedWorkspaceRoots.some(root => withinCanonicalRoot(request.workspace, root)))
        return { allowed: false, reason: 'Workspace is outside delegated roots' }
    if ((request.maxTokens ?? policy.maxTokensPerTask) <= 0 || (request.maxTokens ?? policy.maxTokensPerTask) > policy.maxTokensPerTask) return { allowed: false, reason: 'Task token budget exceeds owner policy' }
    if (capacity.providerResource === 'limited' || (capacity.providerResource === 'unknown' && !policy.allowUnknownProviderResource)) return { allowed: false, reason: 'Provider resource is not confirmed available' }
    return { allowed: true }
}

export type RoomContextObservation = {
    lifecycle: RoomWorkerLifecycle
    sessionId: string | null
    contextUsedTokens: number | null
    contextWindowTokens: number | null
    source: 'native' | 'estimated' | 'unknown'
    observedAt: number | null
    nativeCompactionSupported: boolean
    turnState: 'idle' | 'running' | 'unknown'
    pendingNativeRequests: number
    unsettledDeliveries: number
}

export type RoomCompactionDecision =
    | { action: 'none'; reason: string }
    | { action: 'notify'; reason: string }
    | { action: 'hold'; reason: string }
    | { action: 'compact'; sessionId: string; reason: string }

/** Only bound native Agents; never guess telemetry or start another conversation. */
export function decideRoomCompaction(policy: RoomContextPolicy, observation: RoomContextObservation,
    now: number, maxTelemetryAgeMs = 120_000): RoomCompactionDecision {
    if (observation.lifecycle !== 'permanent' && observation.lifecycle !== 'task') return { action: 'none', reason: 'A bound native Agent is required for automatic context policy' }
    if (policy.mode === 'off') return { action: 'none', reason: 'Compaction policy is off' }
    if (!observation.sessionId || observation.source !== 'native' || observation.observedAt === null ||
        now - observation.observedAt > maxTelemetryAgeMs || observation.observedAt > now + 5_000 ||
        observation.contextUsedTokens === null || observation.contextWindowTokens === null ||
        observation.contextWindowTokens <= 0 || observation.contextUsedTokens < 0) {
        return { action: 'hold', reason: 'Current native context usage is unavailable' }
    }
    const reserveReached = policy.mode === 'automatic' &&
        observation.contextWindowTokens - observation.contextUsedTokens <= policy.reserveTokens
    const percentageReached = observation.contextUsedTokens * 100 >=
        observation.contextWindowTokens * policy.triggerPercent
    if (!percentageReached && !reserveReached) return { action: 'none', reason: 'Context is below the owner limit' }
    if (policy.mode === 'notify-only') return { action: 'notify', reason: 'Owner context limit reached' }
    if (!observation.nativeCompactionSupported) return { action: 'hold', reason: 'Native compaction is unsupported' }
    if (observation.turnState !== 'idle' || observation.pendingNativeRequests || observation.unsettledDeliveries)
        return { action: 'hold', reason: 'Wait for a safe idle boundary before compaction' }
    return { action: 'compact', sessionId: observation.sessionId, reason: 'Owner context limit reached' }
}

export type RoomTaskRoutingAdvice =
    | { action: 'use-permanent'; memberId: string; reason: string }
    | { action: 'compact-then-use'; memberId: string; reason: string }
    | { action: 'propose-task-agent'; reason: string }
    | { action: 'hold'; reason: string }

/**
 * Advisory only. The Manager must still submit an explicit bounded request,
 * and Hub admission rechecks the current owner policy and lease in SQL.
 */
export function adviseRoomTaskRoute(input: {
    taskShape: 'bounded' | 'ongoing' | 'unknown'
    independentOutput: boolean
    parallelizable: boolean
    sharesMutableWorkspace: boolean
    expectedTokenBudget: number | null
    suitablePermanentMemberId: string | null
    suitablePermanentContext: RoomCompactionDecision | null
    ownerAllowsTaskAgents: boolean
    providerResource: 'available' | 'limited' | 'unknown'
}): RoomTaskRoutingAdvice {
    if (input.taskShape === 'unknown') return { action: 'hold', reason: 'Clarify task scope before selecting an agent' }
    if (input.suitablePermanentMemberId && input.suitablePermanentContext?.action === 'compact') {
        return { action: 'compact-then-use', memberId: input.suitablePermanentMemberId,
            reason: 'Preserve the existing agent and compact its same native session first' }
    }
    if (input.taskShape === 'ongoing' || !input.independentOutput || !input.parallelizable ||
        input.sharesMutableWorkspace) {
        return input.suitablePermanentMemberId
            ? { action: 'use-permanent', memberId: input.suitablePermanentMemberId,
                reason: 'Work benefits from one continuing owner or cannot safely run in parallel' }
            : { action: 'hold', reason: 'Assign a permanent owner or isolate the workspace first' }
    }
    if (!input.ownerAllowsTaskAgents) return input.suitablePermanentMemberId
        ? { action: 'use-permanent', memberId: input.suitablePermanentMemberId,
            reason: 'Owner has not delegated task-agent creation' }
        : { action: 'hold', reason: 'Owner has not delegated task-agent creation' }
    if (input.providerResource !== 'available') return { action: 'hold', reason: 'Provider is not confirmed available' }
    if (input.expectedTokenBudget === null || input.expectedTokenBudget <= 0) {
        return { action: 'hold', reason: 'A bounded token budget is required before creating a task agent' }
    }
    return { action: 'propose-task-agent', reason: 'Independent bounded work can run in a separate native session' }
}

export const RoomNativeSavedQuerySchema = z.object({
    namespace: z.string().min(1).max(512), machineId: z.string().min(1).max(512),
    provider: z.enum(['claude','codex','agy']), workspace: z.string().min(1).max(4096),
    offset: z.number().int().min(0).max(10_000).default(0),
    nativeSessionId:z.string().uuid().optional()
}).strict()
export type RoomNativeSavedQuery = z.infer<typeof RoomNativeSavedQuerySchema>
export const RoomNativeSavedResultSchema = z.object({
    sessions: z.array(z.object({ provider: z.enum(['claude','codex','agy']), nativeSessionId: z.string().uuid(),
        providerStoreFingerprint: z.string().regex(/^[0-9a-f]{64}$/), workspace: z.string(),
        title: z.string(), modifiedAt: z.number(), usage:z.enum(['in_use','not_detected','unknown']).optional() })).max(50),
    nextOffset: z.number().int().nullable()
})

export const RoomNativeStopRequestSchema = z.object({
    launch: RoomNativeTaskDispatchSchema, hapiSessionId:z.string().min(1), nativeSessionKey:z.string().min(1),
    providerStoreFingerprint:z.string().regex(/^[0-9a-f]{64}$/), runnerGeneration:z.string().min(1),
    operationId:z.string().uuid(), controlEpoch:z.number().int().nonnegative(), inspectOnly: z.literal(true).optional()
}).strict()
export type RoomNativeStopRequest = z.infer<typeof RoomNativeStopRequestSchema>
export const RoomNativeLedgerPurgeSchema = z.object({
    namespace: z.string().min(1).max(512), roomId: z.string().uuid(), commandId: z.string().uuid(),
    machineId: z.string().min(1).max(512), launchCommandIds: z.array(z.string().uuid()).max(10_000),
    retainedLaunchCommandIds: z.array(z.string().uuid()).max(10_000).optional()
}).strict()
export type RoomNativeLedgerPurge = z.infer<typeof RoomNativeLedgerPurgeSchema>
export const RoomNativeLedgerPurgeResultSchema = z.object({ roomId: z.string().uuid(),
    commandId: z.string().uuid(), state: z.enum(['complete', 'unknown']), records: z.number().int().nonnegative() }).strict()
export const RoomNativeStopResultSchema = z.object({
    operationId:z.string().uuid(),hapiSessionId:z.string(),state:z.enum(['stopped','unknown'])
}).strict()

/** Only native control responses; never a guessed model/effort preset. */
export const RoomClaudeModelsResultSchema = z.object({
    success: z.literal(true), source: z.literal('provider-api'),
    freshness: z.enum(['live', 'startup']).optional(),
    observedAt: z.number().int().positive().optional(),
    models: z.array(z.object({ value:z.string().min(1).max(256), displayName:z.string().max(512),
        resolvedModel:z.string().max(256).optional(), supportsEffort:z.boolean().optional(),
        supportedEffortLevels:z.array(z.string().min(1).max(64)).max(32).optional()
    })).max(500)
})
export type RoomClaudeModelsResult = z.infer<typeof RoomClaudeModelsResultSchema>

/** Private authenticated launch envelope; never persist it in the public identity ledger. */
export const RoomNativeLaunchEnvelopeSchema = RoomNativeTaskDispatchSchema.extend({ piConnection: PiConnectionSchema.optional() }).strict()
export type RoomNativeLaunchEnvelope = z.infer<typeof RoomNativeLaunchEnvelopeSchema>
