import { PiConnectionSettings } from './PiConnectionFields'
import { nativeMemberProvider } from '@/lib/nativeRoomStatus'
import { useMemo } from 'react'
import { useQuery } from '@tanstack/react-query'
import type { RoomClaudeModelsResult } from '@hapi/protocol/roomAgentPolicy'
import { useAgyModels } from '@/hooks/queries/useAgyModels'
import { useCodexModels } from '@/hooks/queries/useCodexModels'
import type { ApiClient, NativeAgentConfig } from '@/api/client'
import { SettingsRow, SettingsSwitch } from '@/components/settings/SettingsPrimitives'
import { ChoiceSelect } from '@/components/ui/choice-select'
import { codexModelAdvertisesFastTier, getEffectiveCodexServiceTier, isFastServiceTier } from '@/components/AssistantChat/codexFastMode'
import { useRoomText } from '@/lib/room-ui'
import type { NativeRoomMember } from './NativeRoomAgents'

/** Both settings surfaces use the same native config endpoint and composer catalogs. */
export function NativeAgentRuntimeSettings({ api, roomId, member, busy, onConfig }: {
    api: ApiClient; roomId: string; member: NativeRoomMember; busy: boolean; onConfig: (config: NativeAgentConfig) => void
}) {
    const rt = useRoomText()
    const provider = nativeMemberProvider(member)
    const session = member.session
    const scoped = useMemo(() => member.sessionId ? api.forRoomAgent(roomId, member.id, member.sessionId, member.controlEpoch) : null,
        [api, roomId, member.id, member.sessionId, member.controlEpoch])
    // Read this exact live provider connection; machine discovery has its own five-minute cache.
    const catalog = useCodexModels({ api: scoped, sessionId: member.sessionId, machineId: null, enabled: provider === 'codex' && Boolean(session?.active) })
    const agyCatalog = useAgyModels({
        api,
        machineId: member.machineId ?? session?.metadata?.machineId ?? null,
        enabled: provider === 'agy' && Boolean(session?.active)
    })
    const claudeCatalog = useQuery({
        queryKey: ['native-claude-models', roomId, member.id, member.sessionId, member.controlEpoch],
        queryFn: () => api.nativeRoom<RoomClaudeModelsResult | {success:false}>(roomId, `agents/${member.id}/claude-models`),
        enabled: provider === 'claude' && Boolean(session?.active), staleTime: 0, refetchOnMount: 'always', retry: false
    })
    const claudeModels = claudeCatalog.data?.success && claudeCatalog.data.source === 'provider-api' ? claudeCatalog.data.models : []
    if(provider==='pi')return <PiConnectionSettings api={api} roomId={roomId} member={member} busy={busy}/>
    const unavailable = provider === 'claude'
        ? !claudeModels.length || Boolean(claudeCatalog.error)
        : provider === 'agy'
            ? !agyCatalog.availableModels.length || Boolean(agyCatalog.error)
            : !catalog.models.length || Boolean(catalog.error)
    const disabled = busy || !session?.active
    const modelOptions: Array<{value:string|null;label:string;disabled?:boolean}> = provider === 'claude'
        ? claudeModels.map(model => ({value:model.value === 'default' ? null : model.value,label:model.displayName}))
        : provider === 'agy'
            ? [{value:null,label:rt('Default')}, ...agyCatalog.availableModels.map(model => ({value:model.modelId,label:model.name ?? model.modelId}))]
            : [...(catalog.models.filter(model => model.isDefault).length === 1 ? [{value:null,label:rt('Default')}] : []),
                ...catalog.models.map(model => ({value:model.id,label:model.displayName ?? model.id}))]
    // Echo a reported current value, but never offer it as an unadvertised choice.
    if (session?.model && !modelOptions.some(option => option.value === session.model))
        modelOptions.push({value:session.model,label:session.model,disabled:true})
    const claudeModel = claudeModels.find(model => model.value === (session?.model ?? 'default'))
        ?? (session?.model ? claudeModels.find(model => model.resolvedModel === session.model) : undefined)
    const codexModel = catalog.models.find(model => session?.model ? model.id === session.model : model.isDefault)
    const nativeEfforts = provider === 'claude' ? claudeModel?.supportedEffortLevels
        : provider === 'codex' ? codexModel?.supportedReasoningEfforts
        : undefined
    const currentEffort = provider === 'claude' ? session?.effort : session?.modelReasoningEffort
    const efforts: Array<{value:string|null;label:string;disabled?:boolean}> = [
        {value:null,label:'Default'}, ...(nativeEfforts ?? []).map(value => ({value,label:value.charAt(0).toUpperCase()+value.slice(1)}))
    ]
    if(currentEffort && !nativeEfforts?.includes(currentEffort)) efforts.push({value:currentEffort,label:currentEffort,disabled:true})
    const selectOptions = (options: Array<{ value: string | null; label: string; disabled?:boolean }>) => options.map(option => ({ ...option, value: option.value ?? '__default', label: rt(option.label) }))
    const value = (input: string | null | undefined) => input ?? '__default'
    return <>
        <SettingsRow label={rt('Model')} description={session?.thinking ? rt('Applies to the next turn.') : undefined} trailing={
            <ChoiceSelect label={rt('Agent model')} className="w-40" value={value(session?.model)} options={selectOptions(modelOptions)}
                disabled={disabled || unavailable} onChange={model => onConfig({ model: model === '__default' ? null : model })} />
        } />
        {provider === 'claude' ? <div className="flex items-center gap-2 px-3 py-2">
            <p role="status" className="min-w-0 flex-1 text-xs text-[var(--app-hint)]">{claudeCatalog.data?.success ? rt(claudeCatalog.data.freshness === 'live'
                ? 'Live native model list.' : 'This Agent provides its startup model list. Live refresh becomes available after a normal session resume.') : null}</p>
            <button type="button" className="ui-button ui-button-ghost shrink-0" disabled={disabled || claudeCatalog.isFetching}
                onClick={() => { void claudeCatalog.refetch() }}>{rt(claudeCatalog.isFetching ? 'Refreshing…' : 'Refresh model list')}</button>
        </div> : null}
        {unavailable && !(provider === 'claude' ? claudeCatalog.isFetching : provider === 'agy' ? agyCatalog.isFetching : catalog.isLoading) ? <p role="status" className="px-3 py-2 text-xs text-[var(--app-hint)]">{rt('Model catalog unavailable.')}</p> : null}
        {provider !== 'agy' ? <SettingsRow label={rt('Reasoning effort')} trailing={
            <ChoiceSelect label={rt('Agent reasoning effort')} className="w-40" value={value(provider === 'claude' ? session?.effort : session?.modelReasoningEffort)}
                placeholder={rt('Not reported')} options={selectOptions(efforts)} disabled={disabled || unavailable || !nativeEfforts?.length} onChange={effort => onConfig(provider === 'claude'
                    ? { effort: effort === '__default' ? null : effort } : { modelReasoningEffort: effort === '__default' ? null : effort })} />
        } /> : null}
        {provider === 'codex' && session?.metadata?.capabilities?.concurrentClients ? <SettingsRow label={rt('Collaboration mode')} trailing={
            <ChoiceSelect label={rt('Agent collaboration mode')} className="w-40" value={session.collaborationMode ?? 'default'} disabled={disabled}
                options={[{ value: 'default', label: rt('Default') }, { value: 'plan', label: rt('Plan') }]}
                onChange={collaborationMode => onConfig({ collaborationMode: collaborationMode as 'default' | 'plan' })} />
        } /> : null}
        {provider === 'codex' && codexModel && !unavailable && codexModelAdvertisesFastTier(session?.model, catalog.models) ? <SettingsSwitch label={rt('Fast mode')}
            checked={isFastServiceTier(getEffectiveCodexServiceTier(session?.serviceTier, session?.model, catalog.models))}
            disabled={disabled} onChange={checked => onConfig({ serviceTier: checked ? 'fast' : 'standard' })} /> : null}
    </>
}
