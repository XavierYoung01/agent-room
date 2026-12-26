import { describe, expect, it } from 'bun:test'
import { RoomValidationError } from './errors'
import {
    appliedConfigOf, claudeCatalogFrom, codexCatalogFrom, configReport, loadClaudeCatalog, loadCodexCatalog, resolveRequestedAgentConfig,
    type ClaudeModelsResultLike, type CodexModelsResponseLike, type RoomCatalogSources
} from './roomModelCatalog'

const codexResponse: CodexModelsResponseLike = { success: true, models: [
    { id: 'gpt-6-sol', displayName: 'GPT-6 Sol', isDefault: true, defaultReasoningEffort: 'medium', supportedReasoningEfforts: ['low', 'medium', 'high'], serviceTiers: ['fast'] },
    { id: 'gpt-6-mini', displayName: 'GPT-6 Mini', isDefault: false, supportedReasoningEfforts: [] }
] }
const claudeResult: ClaudeModelsResultLike = { freshness: 'live', observedAt: 1234, models: [
    { value: 'default', displayName: 'Default', supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high'] },
    { value: 'opus', displayName: 'Opus', resolvedModel: 'claude-opus-x', supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high', 'max'] },
    { value: 'haiku', displayName: 'Haiku', supportsEffort: false }
] }
const codex = codexCatalogFrom(codexResponse, 99)
const claude = claudeCatalogFrom(claudeResult)
const rejected = (fn: () => unknown) => { try { fn() } catch (error) { expect(error).toBeInstanceOf(RoomValidationError); return (error as Error).message } throw new Error('expected a RoomValidationError') }

describe('native model catalogs for Room Agents', () => {
    it('maps the Codex app-server list, including efforts and service tiers', () => {
        expect(codex).toEqual({ provider: 'codex', available: true, freshness: 'live', observedAt: 99, models: [
            { id: 'gpt-6-sol', displayName: 'GPT-6 Sol', isDefault: true, supportedEfforts: ['low', 'medium', 'high'], defaultEffort: 'medium', serviceTiers: ['fast'] },
            { id: 'gpt-6-mini', displayName: 'GPT-6 Mini', isDefault: false, supportedEfforts: [], defaultEffort: null }
        ] })
    })
    it('reports an unusable Codex answer as unavailable with its reason, never as a guess', () => {
        expect(codexCatalogFrom({ success: false, error: 'app-server down' }, 1)).toEqual({ provider: 'codex', available: false, reason: 'Codex reported: app-server down' })
        expect(codexCatalogFrom({ success: true, models: [] }, 1)).toMatchObject({ available: false })
        expect(codexCatalogFrom(null, 1)).toMatchObject({ available: false })
    })
    it('maps the Claude SDK list; a model that cannot take an effort exposes none', () => {
        expect(claude).toMatchObject({ provider: 'claude', available: true, freshness: 'live', observedAt: 1234 })
        if (!claude.available) throw new Error('unreachable')
        expect(claude.models.map(model => [model.id, model.isDefault, model.supportedEfforts])).toEqual([
            ['default', true, ['low', 'medium', 'high']], ['opus', false, ['low', 'medium', 'high', 'max']], ['haiku', false, []]])
        expect(claude.models[1]!.resolvedModel).toBe('claude-opus-x')
    })
})

describe('validating a Manager-chosen model and effort', () => {
    it('accepts a Codex model with one of its efforts', () => {
        expect(resolveRequestedAgentConfig('codex', codex, { model: 'gpt-6-sol', effort: 'high' })).toEqual({ model: 'gpt-6-sol', effort: 'high' })
    })
    it('keeps the Room default effort only when the chosen Codex model offers it', () => {
        // medium is supported by gpt-6-sol, so the Room default effort stays in force
        expect(resolveRequestedAgentConfig('codex', codex, { model: 'gpt-6-sol' })).toEqual({ model: 'gpt-6-sol' })
        // gpt-6-mini has no selectable effort: reset to its own default instead of forcing medium, which the native session could reject
        expect(resolveRequestedAgentConfig('codex', codex, { model: 'gpt-6-mini' })).toEqual({ model: 'gpt-6-mini', effort: null })
        const noMedium = codexCatalogFrom({ success: true, models: [{ id: 'gpt-x', isDefault: true, supportedReasoningEfforts: ['low', 'high'] }] }, 1)
        expect(resolveRequestedAgentConfig('codex', noMedium, { model: 'gpt-x' })).toEqual({ model: 'gpt-x', effort: null })
        expect(resolveRequestedAgentConfig('codex', noMedium, { model: 'gpt-x', effort: 'high' })).toEqual({ model: 'gpt-x', effort: 'high' })
    })
    it('checks an effort-only Codex request against the Room default model', () => {
        expect(resolveRequestedAgentConfig('codex', codex, { effort: 'low' })).toEqual({ model: 'gpt-6-sol', effort: 'low' })
        expect(rejected(() => resolveRequestedAgentConfig('codex', codex, { effort: 'max' }))).toContain('Model "gpt-6-sol" supports effort low, medium, high')
        const withoutDefault = codexCatalogFrom({ success: true, models: [codexResponse.models![1]!] }, 1)
        expect(rejected(() => resolveRequestedAgentConfig('codex', withoutDefault, { effort: 'low' }))).toContain('Room default Codex model "gpt-6.2-sol" is not in the current catalog')
    })
    it('rejects an unknown Codex model and lists the valid ones', () => {
        const message = rejected(() => resolveRequestedAgentConfig('codex', codex, { model: 'gpt-9' }))
        expect(message).toContain('Unknown Codex model "gpt-9"')
        expect(message).toContain('gpt-6-sol, gpt-6-mini')
    })
    it('rejects an effort the model does not support, or a model with none to choose', () => {
        expect(rejected(() => resolveRequestedAgentConfig('codex', codex, { model: 'gpt-6-sol', effort: 'ultra' }))).toContain('supports effort low, medium, high')
        expect(rejected(() => resolveRequestedAgentConfig('codex', codex, { model: 'gpt-6-mini', effort: 'low' }))).toContain('no selectable reasoning effort')
    })
    it('accepts a Claude model and effort and returns exactly what to apply', () => {
        expect(resolveRequestedAgentConfig('claude', claude, { model: 'opus', effort: 'max' })).toEqual({ model: 'opus', effort: 'max' })
        expect(resolveRequestedAgentConfig('claude', claude, { model: 'haiku' })).toEqual({ model: 'haiku', effort: null })
    })
    it('treats Claude "default" as no explicit model and checks effort against that entry, like the owner settings do', () => {
        expect(resolveRequestedAgentConfig('claude', claude, { model: 'default' })).toEqual({ model: null })
        expect(resolveRequestedAgentConfig('claude', claude, { model: 'default', effort: 'high' })).toEqual({ model: null, effort: 'high' })
        expect(resolveRequestedAgentConfig('claude', claude, { effort: 'low' })).toEqual({ model: 'opus', effort: 'low' })
        expect(rejected(() => resolveRequestedAgentConfig('claude', claude, { model: 'default', effort: 'max' }))).toContain('"default" supports effort low, medium, high')
    })
    it('rejects Claude models that are unknown or cannot take an effort', () => {
        expect(rejected(() => resolveRequestedAgentConfig('claude', claude, { model: 'sonnet' }))).toContain('Unknown Claude model "sonnet". Available: default, opus, haiku')
        expect(rejected(() => resolveRequestedAgentConfig('claude', claude, { model: 'haiku', effort: 'low' }))).toContain('no selectable reasoning effort')
    })
    it('never chooses from an unavailable catalog', () => {
        const none = { provider: 'claude' as const, available: false as const, reason: 'No running Claude Agent is available' }
        expect(rejected(() => resolveRequestedAgentConfig('claude', none, { model: 'opus' }))).toContain('No running Claude Agent is available')
    })
    it('keeps long model lists readable', () => {
        const many = codexCatalogFrom({ success: true, models: Array.from({ length: 60 }, (_, index) => ({ id: `m${index}`, isDefault: index === 0 })) }, 1)
        expect(rejected(() => resolveRequestedAgentConfig('codex', many, { model: 'nope' }))).toContain(', …')
    })
})

describe('loading catalogs from native sources only', () => {
    const sources = (overrides: Partial<RoomCatalogSources> = {}): RoomCatalogSources & { asked: string[] } => {
        const asked: string[] = []
        return { asked, now: () => 7,
            listCodexModelsForMachine: async id => { asked.push('machine:' + id); return codexResponse },
            listCodexModelsForSession: async id => { asked.push('codex-session:' + id); return codexResponse },
            listClaudeModelsForSession: async id => { asked.push('claude-session:' + id); return claudeResult },
            ...overrides }
    }
    it('asks the Manager machine for Codex and the Agent itself when given a session', async () => {
        const s = sources()
        expect(await loadCodexCatalog(s, { machineId: 'm1' })).toMatchObject({ available: true, observedAt: 7 })
        expect(await loadCodexCatalog(s, { sessionId: 's1' })).toMatchObject({ available: true })
        expect(s.asked).toEqual(['machine:m1', 'codex-session:s1'])
        expect(await loadCodexCatalog(s, { machineId: null })).toMatchObject({ available: false })
    })
    it('turns a Codex transport failure into an unavailable catalog', async () => {
        const s = sources({ listCodexModelsForMachine: async () => { throw new Error('Runner offline') } })
        expect(await loadCodexCatalog(s, { machineId: 'm1' })).toEqual({ provider: 'codex', available: false, reason: 'The Codex model list could not be read: Runner offline' })
    })
    it('asks running Claude Agents in order, at most three, and uses the first that answers', async () => {
        const s = sources({ listClaudeModelsForSession: async id => { s.asked.push('claude-session:' + id); if (id !== 's3') throw new Error('no wrapper'); return claudeResult } })
        expect(await loadClaudeCatalog(s, ['s1', 's1', 's2', 's3', 's4'])).toMatchObject({ available: true })
        expect(s.asked).toEqual(['claude-session:s1', 'claude-session:s2', 'claude-session:s3'])
    })
    it('says so when no Claude Agent can report a list, and does not guess one', async () => {
        const none = await loadClaudeCatalog(sources(), [])
        expect(none).toMatchObject({ provider: 'claude', available: false })
        expect((none as { reason: string }).reason).toContain('Create or resume a Claude Agent first')
        const failing = await loadClaudeCatalog(sources({ listClaudeModelsForSession: async () => { throw new Error('timeout') } }), ['s1'])
        expect((failing as { reason: string }).reason).toContain('timeout')
    })
})

describe('reporting what the native session applied', () => {
    it('reads Codex and Claude settings from the right fields', () => {
        expect(appliedConfigOf('codex', { model: 'gpt-6-sol', modelReasoningEffort: 'high', serviceTier: 'standard', effort: null })).toEqual({ model: 'gpt-6-sol', effort: 'high', serviceTier: 'standard' })
        expect(appliedConfigOf('claude', { model: 'opus', effort: 'max', modelReasoningEffort: null })).toEqual({ model: 'opus', effort: 'max' })
        expect(appliedConfigOf('claude', null)).toBeNull()
    })
    it('flags a native session that confirmed something different', () => {
        expect(configReport('claude', { model: 'opus', effort: 'max' }, { model: 'opus', effort: 'max' })).toMatchObject({ matches: true })
        expect(configReport('claude', { model: 'opus', effort: 'max' }, { model: 'opus', effort: 'high' })).toMatchObject({ matches: false, note: expect.stringContaining('different values') })
        expect(configReport('codex', { effort: 'low' }, { model: 'gpt-6-sol', effort: 'low', serviceTier: 'standard' })).toMatchObject({ matches: true })
        expect(configReport('codex', undefined, { model: 'gpt-6-sol', effort: 'medium' })).toMatchObject({ requested: null, note: expect.stringContaining('Room defaults') })
        // Claude "default" means no explicit model, which the session reports as null
        expect(configReport('claude', { model: 'default' }, { model: null, effort: null })).toMatchObject({ matches: true })
        expect(configReport('claude', { model: 'opus' }, { model: null, effort: null })).toMatchObject({ matches: false })
    })
})
