import { RoomValidationError } from './errors'
import { ROOM_CLAUDE_CREATION_DEFAULTS } from '@hapi/protocol/roomAgentPolicy'

export { ROOM_CLAUDE_CREATION_DEFAULTS }

/**
 * Model and reasoning-effort choices for Manager-created Agents (T-189).
 * Only native control responses are used (a Codex app-server list through the Runner, or a running Claude Agent's own
 * SDK model list). A list that cannot be obtained is reported as unavailable; no preset or alias is ever guessed.
 */
export type RoomCreatableProvider = 'claude' | 'codex'

/** Applied at the first Room enrollment of every new Codex Agent unless the Manager chose otherwise. */
export const ROOM_CODEX_CREATION_DEFAULTS = { model: 'gpt-6.2-sol', modelReasoningEffort: 'medium', serviceTier: 'standard' } as const

export type CodexModelsResponseLike = {
    success: boolean
    error?: string
    models?: Array<{
        id: string; displayName?: string; isDefault?: boolean; defaultReasoningEffort?: string | null
        supportedReasoningEfforts?: string[]; serviceTiers?: string[]
    }>
}
export type ClaudeModelsResultLike = {
    freshness: 'live' | 'startup'; observedAt?: number
    models: Array<{ value: string; displayName: string; resolvedModel?: string; supportsEffort?: boolean; supportedEffortLevels?: string[] }>
}

export type RoomModelOption = {
    id: string; displayName: string; isDefault: boolean
    /** Selectable reasoning efforts for this model; empty when the provider reports none. */
    supportedEfforts: string[]
    defaultEffort: string | null
    serviceTiers?: string[]
    resolvedModel?: string
}
export type RoomProviderCatalog =
    | { provider: RoomCreatableProvider; available: true; freshness: 'live' | 'startup'; observedAt: number | null; models: RoomModelOption[] }
    | { provider: RoomCreatableProvider; available: false; reason: string }

/** What to apply at first enrollment. `effort: null` resets a Codex model to its own default effort. */
export type RequestedAgentConfig = { model?: string | null; effort?: string | null }

export function latestCodexSol(catalog: RoomProviderCatalog) {
    if (!catalog.available || catalog.provider !== 'codex') return undefined
    return catalog.models.filter(model => /^gpt-\d+(?:\.\d+)*-sol$/.test(model.id))
        .sort((first, second) => second.id.localeCompare(first.id, 'en', { numeric: true }))[0]
}

const providerName = (provider: RoomCreatableProvider) => provider === 'codex' ? 'Codex' : 'Claude'
const reasonOf = (error: unknown) => (error instanceof Error ? error.message : String(error)).replace(/\s+/g, ' ').trim().slice(0, 160)
const unavailable = (provider: RoomCreatableProvider, reason: string): RoomProviderCatalog => ({ provider, available: false, reason })

export function codexCatalogFrom(response: CodexModelsResponseLike | null | undefined, now: number): RoomProviderCatalog {
    if (!response?.success || !response.models?.length)
        return unavailable('codex', response?.error?.trim() ? `Codex reported: ${response.error.trim().slice(0, 160)}` : 'Codex reported no models.')
    return { provider: 'codex', available: true, freshness: 'live', observedAt: now, models: response.models.map(model => ({
        id: model.id, displayName: model.displayName || model.id, isDefault: Boolean(model.isDefault),
        supportedEfforts: [...(model.supportedReasoningEfforts ?? [])], defaultEffort: model.defaultReasoningEffort ?? null,
        ...(model.serviceTiers?.length ? { serviceTiers: [...model.serviceTiers] } : {})
    })) }
}

export function claudeCatalogFrom(result: ClaudeModelsResultLike): RoomProviderCatalog {
    return { provider: 'claude', available: true, freshness: result.freshness, observedAt: result.observedAt ?? null, models: result.models.map(model => ({
        id: model.value, displayName: model.displayName, isDefault: model.value === 'default',
        supportedEfforts: model.supportsEffort === false ? [] : [...(model.supportedEffortLevels ?? [])], defaultEffort: null,
        ...(model.resolvedModel ? { resolvedModel: model.resolvedModel } : {})
    })) }
}

export type RoomCatalogSources = {
    listCodexModelsForMachine(machineId: string): Promise<CodexModelsResponseLike>
    listCodexModelsForSession(sessionId: string): Promise<CodexModelsResponseLike>
    listClaudeModelsForSession(sessionId: string): Promise<ClaudeModelsResultLike>
    now?: () => number
}

export async function loadCodexCatalog(sources: RoomCatalogSources, target: { machineId: string | null } | { sessionId: string }): Promise<RoomProviderCatalog> {
    const now = sources.now?.() ?? Date.now()
    try {
        if ('sessionId' in target) return codexCatalogFrom(await sources.listCodexModelsForSession(target.sessionId), now)
        if (!target.machineId) return unavailable('codex', 'The Manager has no connected local Runner machine to ask.')
        return codexCatalogFrom(await sources.listCodexModelsForMachine(target.machineId), now)
    } catch (error) { return unavailable('codex', `The Codex model list could not be read: ${reasonOf(error)}`) }
}

/** Tries a few running Claude Agents, most relevant first; the SDK list belongs to the provider account, not to the Agent. */
export async function loadClaudeCatalog(sources: RoomCatalogSources, sessionIds: string[]): Promise<RoomProviderCatalog> {
    const candidates = [...new Set(sessionIds)].slice(0, 3)
    if (!candidates.length)
        return unavailable('claude', 'No running Claude Agent is available to report the native model list. Create or resume a Claude Agent first, or omit model and effort.')
    let last = ''
    for (const sessionId of candidates) {
        try { return claudeCatalogFrom(await sources.listClaudeModelsForSession(sessionId)) }
        catch (error) { last = reasonOf(error) }
    }
    return unavailable('claude', `No running Claude Agent could report its model list right now (${last || 'no response'}).`)
}

const list = (values: string[]) => values.slice(0, 40).join(', ') + (values.length > 40 ? ', …' : '')

/**
 * Validates a Manager's choice against the native catalog and returns exactly what must be applied.
 * An omitted model uses the Room's provider default. Claude's explicit
 * `default` remains a request for the CLI's own default model.
 */
export function resolveRequestedAgentConfig(provider: RoomCreatableProvider, catalog: RoomProviderCatalog, requested: { model?: string; effort?: string }): RequestedAgentConfig {
    if (!catalog.available)
        throw new RoomValidationError(`${providerName(provider)} model and effort cannot be chosen right now: ${catalog.reason}`)
    const ids = catalog.models.map(model => model.id)
    const wanted = requested.model ?? (provider === 'codex'
        ? latestCodexSol(catalog)?.id ?? ROOM_CODEX_CREATION_DEFAULTS.model
        : ROOM_CLAUDE_CREATION_DEFAULTS.model)
    const entry = catalog.models.find(model => model.id === wanted)
    if (!entry) throw new RoomValidationError(requested.model
        ? `Unknown ${providerName(provider)} model "${wanted}". Available: ${list(ids)}`
        : `The Room default ${providerName(provider)} model "${wanted}" is not in the current catalog, so effort cannot be checked; choose a model explicitly. Available: ${list(ids)}`)
    if (requested.effort !== undefined) {
        if (!entry.supportedEfforts.length)
            throw new RoomValidationError(`${providerName(provider)} model "${entry.id}" has no selectable reasoning effort; omit effort.`)
        if (!entry.supportedEfforts.includes(requested.effort))
            throw new RoomValidationError(`Model "${entry.id}" supports effort ${list(entry.supportedEfforts)}; "${requested.effort}" is not one of them.`)
    }
    const model = provider === 'claude' && wanted === 'default' ? null : wanted
    let effort: string | null | undefined = requested.effort
    // The Room's fixed Codex effort (medium) is applied together with the chosen model. A model that does not offer it
    // would make the native session reject the whole configuration after the process has launched, so use its own default.
    if (effort === undefined && !entry.supportedEfforts.includes('medium')) effort = null
    return { model, ...(effort !== undefined ? { effort } : {}) }
}

/** What the Hub recorded after the native session confirmed the configuration. */
export type AppliedAgentConfig = { model: string | null; effort: string | null; serviceTier?: string | null }
export function appliedConfigOf(provider: RoomCreatableProvider, session: { model?: string | null; effort?: string | null; modelReasoningEffort?: string | null; serviceTier?: string | null } | null | undefined): AppliedAgentConfig | null {
    if (!session) return null
    return provider === 'codex'
        ? { model: session.model ?? null, effort: session.modelReasoningEffort ?? null, serviceTier: session.serviceTier ?? null }
        : { model: session.model ?? null, effort: session.effort ?? null }
}

/** Compact summary for the Manager: which of the values it asked for the native session confirmed. `requested` is the Manager's own input. */
export function configReport(provider: RoomCreatableProvider, requested: { model?: string; effort?: string } | undefined, applied: AppliedAgentConfig | null) {
    if (!requested || (requested.model === undefined && requested.effort === undefined))
        return { requested: null, applied, note: 'No model or effort was requested; the Room defaults apply.' }
    const wantedModel = provider === 'claude' && requested.model === 'default' ? null : requested.model
    const matches = Boolean(applied) && (requested.model === undefined || applied!.model === wantedModel) &&
        (requested.effort === undefined || applied!.effort === requested.effort)
    return { requested, applied, matches, ...(matches ? {} : { note: 'The native session reported different values than requested; check room_models(agent) before relying on them.' }) }
}

export const ROOM_CREATION_DEFAULTS_DESCRIPTION = {
    codex: { model: ROOM_CODEX_CREATION_DEFAULTS.model, effort: ROOM_CODEX_CREATION_DEFAULTS.modelReasoningEffort, serviceTier: ROOM_CODEX_CREATION_DEFAULTS.serviceTier, permission: 'yolo' },
    claude: { ...ROOM_CLAUDE_CREATION_DEFAULTS, permission: 'bypassPermissions', note: 'Claude resolves opus to the current Opus version.' }
} as const
