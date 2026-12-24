import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import type { ApiClient } from '@/api/client'
import { SettingsSection } from '@/components/settings/SettingsPrimitives'
import { useRoomText } from '@/lib/room-ui'
import type { NativeRoomMember } from './NativeRoomAgents'

type Catalog = { success: boolean; source?: 'provider-api'; skills?: Array<{ name: string; description?: string }>; error?: string }
export function NativeAgentSkills({ api, roomId, member, busy }: { api: ApiClient; roomId: string; member: NativeRoomMember; busy: boolean }) {
    const rt = useRoomText(), [search, setSearch] = useState('')
    const catalog = useQuery({
        queryKey: ['room-agent-skills', roomId, member.id, member.sessionId, member.controlEpoch],
        queryFn: () => api.nativeRoom<Catalog>(roomId, `agents/${member.id}/skills`), retry: false, staleTime: 0, refetchOnMount: 'always'
    })
    const skills = catalog.data?.success && catalog.data.source === 'provider-api' ? catalog.data.skills ?? [] : []
    const filtered = skills.filter(skill => `${skill.name} ${skill.description ?? ''}`.toLocaleLowerCase().includes(search.toLocaleLowerCase()))
    const error = catalog.error?.message ?? (catalog.data?.success && catalog.data.source !== 'provider-api'
        ? 'Skill catalog unavailable' : catalog.data?.error)
    return <SettingsSection title={rt('Skills')}>
        <div className="space-y-2 p-3">
            {catalog.isLoading ? <p role="status" className="text-xs text-[var(--app-hint)]">{rt('Loading skills…')}</p>
                : error ? <p role="status" className="text-xs text-[var(--app-hint)]">{rt(error)}</p>
                : !skills.length ? <p className="text-xs text-[var(--app-hint)]">{rt('No skills found for this Agent.')}</p> : null}
            {skills.length ? <>
                <input type="search" aria-label={rt('Search skills')} placeholder={rt('Search skills')} value={search}
                    onChange={event => setSearch(event.target.value)} className="ui-field w-full" />
                <ul aria-label={rt('Skills')} className="app-scroll-y max-h-48 overflow-y-auto divide-y divide-[var(--app-border)]">
                    {filtered.map(skill => <li key={skill.name} className="py-2 text-sm">
                        <span className="block break-words font-medium">{skill.name}</span>
                        {skill.description ? <span className="mt-0.5 block break-words text-xs text-[var(--app-hint)]">{skill.description}</span> : null}
                    </li>)}
                </ul>
                {!filtered.length ? <p className="text-xs text-[var(--app-hint)]">{rt('No matching skills')}</p> : null}
            </> : null}
            <div className="flex justify-end"><button type="button" className="ui-button ui-button-ghost" disabled={busy || catalog.isFetching}
                onClick={() => void catalog.refetch()}>{rt('Refresh')}</button></div>
        </div>
    </SettingsSection>
}
