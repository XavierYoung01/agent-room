import { useMemo } from 'react'
import { useCodexModels } from '@/hooks/queries/useCodexModels'
import type { ApiClient, NativeAgentConfig } from '@/api/client'
import { SettingsRow, SettingsSwitch } from '@/components/settings/SettingsPrimitives'
import { ChoiceSelect } from '@/components/ui/choice-select'
import { getClaudeComposerModelOptions } from '@/components/AssistantChat/claudeModelOptions'
import { getClaudeComposerEffortOptions } from '@/components/AssistantChat/claudeEffortOptions'
import { getCodexComposerReasoningEffortOptions } from '@/components/AssistantChat/codexReasoningEffortOptions'
import { codexModelAdvertisesFastTier, getEffectiveCodexServiceTier, isFastServiceTier } from '@/components/AssistantChat/codexFastMode'
import { getCodexModelReasoningEfforts } from '@/lib/codexModelCapabilities'
import { useRoomText } from '@/lib/room-ui'
import type { NativeRoomMember } from './NativeRoomAgents'

/** Both settings surfaces use the same native config endpoint and composer catalogs. */
export function NativeAgentRuntimeSettings({ api, roomId, member, busy, onConfig }: {
    api: ApiClient; roomId: string; member: NativeRoomMember; busy: boolean; onConfig: (config: NativeAgentConfig) => void
}) {
    const rt = useRoomText()
    const session = member.session
    const scoped = useMemo(() => member.sessionId ? api.forRoomAgent(roomId, member.id, member.sessionId, member.controlEpoch) : null,
        [api, roomId, member.id, member.sessionId, member.controlEpoch])
    const catalog = useCodexModels({ api: scoped, sessionId: member.sessionId, enabled: member.provider === 'codex' && Boolean(session?.active) })
    const disabled = busy || !session?.active
    const modelOptions = member.provider === 'claude' ? getClaudeComposerModelOptions(session?.model)
        : [{ value: null, label: rt('Default') }, ...catalog.models.map(model => ({ value: model.id, label: model.displayName ?? model.id }))]
    if (member.provider === 'codex' && session?.model && !modelOptions.some(option => option.value === session.model))
        modelOptions.push({ value: session.model, label: session.model })
    const efforts = member.provider === 'claude' ? getClaudeComposerEffortOptions(session?.effort)
        : getCodexComposerReasoningEffortOptions(session?.modelReasoningEffort, 'codex',
            getCodexModelReasoningEfforts(catalog.models, session?.model)?.map(value => ({ value })))
    const selectOptions = (options: Array<{ value: string | null; label: string }>) => options.map(option => ({ value: option.value ?? '__default', label: rt(option.label) }))
    const value = (input: string | null | undefined) => input ?? '__default'
    return <>
        <SettingsRow label={rt('Model')} description={session?.thinking ? rt('Applies to the next turn.') : undefined} trailing={
            <ChoiceSelect label={rt('Agent model')} className="w-40" value={value(session?.model)} options={selectOptions(modelOptions)}
                disabled={disabled || member.provider === 'codex' && !catalog.models.length} onChange={model => onConfig({ model: model === '__default' ? null : model })} />
        } />
        {member.provider === 'codex' && catalog.error ? <p role="status" className="px-3 py-2 text-xs text-[var(--app-hint)]">{rt('Model catalog unavailable.')}</p> : null}
        <SettingsRow label={rt('Reasoning effort')} trailing={
            <ChoiceSelect label={rt('Agent reasoning effort')} className="w-40" value={value(member.provider === 'claude' ? session?.effort : session?.modelReasoningEffort)}
                options={selectOptions(efforts)} disabled={disabled} onChange={effort => onConfig(member.provider === 'claude'
                    ? { effort: effort === '__default' ? null : effort } : { modelReasoningEffort: effort === '__default' ? null : effort })} />
        } />
        {member.provider === 'codex' && session?.metadata?.capabilities?.concurrentClients ? <SettingsRow label={rt('Collaboration mode')} trailing={
            <ChoiceSelect label={rt('Agent collaboration mode')} className="w-40" value={session.collaborationMode ?? 'default'} disabled={disabled}
                options={[{ value: 'default', label: rt('Default') }, { value: 'plan', label: rt('Plan') }]}
                onChange={collaborationMode => onConfig({ collaborationMode: collaborationMode as 'default' | 'plan' })} />
        } /> : null}
        {member.provider === 'codex' && codexModelAdvertisesFastTier(session?.model, catalog.models) ? <SettingsSwitch label={rt('Fast mode')}
            checked={isFastServiceTier(getEffectiveCodexServiceTier(session?.serviceTier, session?.model, catalog.models))}
            disabled={disabled} onChange={checked => onConfig({ serviceTier: checked ? 'fast' : 'standard' })} /> : null}
    </>
}
