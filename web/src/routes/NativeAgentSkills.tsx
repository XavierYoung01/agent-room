import { useEffect, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { ApiClient } from '@/api/client'
import type { RoomSkillPreferences } from '@hapi/protocol/roomSkills'
import type { ChoiceOption } from '@/components/ui/choice-select'
import { ChoiceMultiSelect } from '@/components/ui/choice-multiselect'
import { SettingsSection } from '@/components/settings/SettingsPrimitives'
import { useRoomText } from '@/lib/room-ui'
import type { NativeRoomMember } from './NativeRoomAgents'

type Catalog = { success: boolean; skills?: Array<{ name: string; description?: string }>; preferences: RoomSkillPreferences; error?: string }
export function NativeAgentSkills({ api, roomId, member, busy }: { api: ApiClient; roomId: string; member: NativeRoomMember; busy: boolean }) {
    const rt = useRoomText(), cache = useQueryClient()
    const key = ['room-agent-skills', roomId, member.id, member.sessionId, member.controlEpoch]
    const path = `agents/${member.id}/skills`
    const catalog = useQuery({ queryKey: key, queryFn: () => api.nativeRoom<Catalog>(roomId, path), retry: false, staleTime: 30_000 })
    const [names, setNames] = useState<string[]>([]), [revision, setRevision] = useState(0), [dirty, setDirty] = useState(false)
    useEffect(() => {
        if (!dirty && catalog.data) { setNames(catalog.data.preferences.names); setRevision(catalog.data.preferences.revision) }
    }, [catalog.data, dirty])
    const save = useMutation({ mutationFn: () => api.nativeRoom<{ preferences: RoomSkillPreferences }>(roomId, path,
        { expectedControlEpoch: member.controlEpoch, revision, names }, 'PUT'), onSuccess: async result => {
            cache.setQueryData<Catalog>(key, prior => prior ? { ...prior, preferences: result.preferences } : prior)
            setNames(result.preferences.names); setRevision(result.preferences.revision); setDirty(false)
            await cache.invalidateQueries({ queryKey: ['native-room', roomId] })
        } })
    const options: ChoiceOption[] = (catalog.data?.skills ?? []).map(skill => ({ value: skill.name, label: skill.name, description: skill.description }))
    for (const name of names) if (!options.some(option => option.value === name)) options.push({ value: name, label: name, description: rt('Not available in the current catalog'), disabled: true })
    const disabled = busy || save.isPending || !member.session?.active
    return <SettingsSection title={rt('Skills')}>
        <div className="space-y-2 p-3">
            <p className="text-xs text-[var(--app-hint)]">{rt('Prefer selected skills when relevant. Applies to the next input; other skills remain available.')}</p>
            {catalog.isLoading ? <p role="status" className="text-xs text-[var(--app-hint)]">{rt('Loading skills…')}</p>
                : catalog.error || catalog.data?.success === false ? <p role="status" className="text-xs text-[var(--app-hint)]">{rt(catalog.error?.message ?? catalog.data?.error ?? 'Skill catalog unavailable')}</p>
                : !options.length ? <p className="text-xs text-[var(--app-hint)]">{rt('No skills found for this Agent.')}</p> : null}
            {options.length ? <ChoiceMultiSelect label={rt('Preferred skills')} values={names} options={options}
                onChange={value => { setNames(value); setDirty(true); save.reset() }} disabled={disabled || !catalog.data?.success}
                placeholder={rt('Automatic')} selectionLabel={count => count ? `${count} ${rt('selected')}` : rt('Automatic')}
                searchable searchPlaceholder={rt('Search skills')} emptyText={rt('No matching skills')} clearLabel={rt('Clear')} className="w-full" /> : null}
            {save.error ? <p role="alert" className="text-xs text-red-600">{save.error.message}</p> : null}
            <div className="flex justify-end gap-2"><button type="button" className="ui-button ui-button-ghost" disabled={busy || save.isPending || catalog.isFetching}
                onClick={() => { setDirty(false); save.reset(); void catalog.refetch() }}>{rt('Refresh')}</button><button type="button" className="ui-button" disabled={disabled || !dirty || !catalog.data?.success}
                onClick={() => save.mutate()}>{rt('Save skills')}</button></div>
        </div>
    </SettingsSection>
}
