import { useState } from 'react'
import { useLocation } from '@tanstack/react-router'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useAppContext } from '@/lib/app-context'
import { useRoomText } from '@/lib/room-ui'
import { SettingsPageContent, SettingsRow, SettingsSection, SettingsSwitch } from '@/components/settings/SettingsPrimitives'

import { ConfirmDialog } from '@/components/ui/ConfirmDialog'
import { restartableRoomMembers, restartRoomMembers } from '@/lib/nativeRoomRecovery'
import { queryKeys } from '@/lib/query-keys'
import type { NativeRoomMember, NativeRoomState } from '../NativeRoomAgents'

export default function SettingsRoomPage() {
    const { api } = useAppContext()
    const rt = useRoomText()
    const roomId = useLocation({ select: location => 'returnRoom' in location.search ? location.search.returnRoom : undefined })
    const queryClient = useQueryClient()
    const key = ['room-settings', roomId]
    const settings = useQuery({
        queryKey: key,
        queryFn: () => api!.getRoomSettings(roomId!),
        enabled: Boolean(api && roomId),
        retry: false,
        staleTime: 0,
    })
    const mutation = useMutation({
        mutationFn: (input: { roomId: string; expectedRevision: number; autoSupervision: boolean }) =>
            api!.updateRoomSettings(input.roomId, {
                commandId: crypto.randomUUID(), expectedRevision: input.expectedRevision, autoSupervision: input.autoSupervision,
            }),
        onSuccess: (data, input) => {
            queryClient.setQueryData(['room-settings', input.roomId], data)
            void queryClient.invalidateQueries({ queryKey: ['room-manager-supervision', input.roomId] })
        },
        onError: (_error, input) => { void queryClient.invalidateQueries({ queryKey: ['room-settings', input.roomId] }) },
    })

    return <SettingsPageContent>
        <SettingsSection title={rt('Room settings')}>
            {settings.data ? <SettingsSwitch label={rt('Automatic supervision')}
                checked={settings.data.settings.autoSupervision} disabled={mutation.isPending}
                onChange={checked => mutation.mutate({ roomId: roomId!, expectedRevision: settings.data!.settings.revision, autoSupervision: checked })} />
                : <div role="status" className="px-3 py-3 text-sm text-[var(--app-hint)]">
                    {rt(!roomId ? 'Choose a Room' : settings.isError ? 'Could not load Room settings' : 'Loading…')}
                </div>}
        </SettingsSection>
        {roomId && settings.data && <RoomRestartSettings key={roomId} roomId={roomId} />}
        {mutation.error ? <p role="alert" className="text-sm text-red-600">{rt(mutation.error.message)}</p> : null}
    </SettingsPageContent>
}

function RoomRestartSettings({ roomId }: { roomId: string }) {
    const { api } = useAppContext()
    const rt = useRoomText()
    const cache = useQueryClient()
    const [selection, setSelection] = useState<NativeRoomMember[] | null>(null)
    const [progress, setProgress] = useState(0)
    const stateKey = ['native-room', roomId]
    const readState = () => api.nativeRoom<NativeRoomState>(roomId, 'state', undefined, 'GET')
    const state = useQuery({ queryKey: stateKey, queryFn: readState, retry: false, refetchInterval: 2_000, refetchIntervalInBackground: false })
    const machines = useQuery({ queryKey: ['native-room-machines'], queryFn: () => api.getMachines(), retry: false, refetchInterval: 10_000 })
    const restart = useMutation({
        mutationFn: (members: NativeRoomMember[]) => restartRoomMembers(members,
            (path, body) => api.nativeRoom(roomId, path, body), readState, () => crypto.randomUUID(), setProgress),
        onSettled: async () => {
            await Promise.all([
                cache.invalidateQueries({ queryKey: stateKey }),
                cache.invalidateQueries({ queryKey: queryKeys.room(roomId) }),
            ])
        },
    })
    if (state.isError) return null
    const members = state.data ? restartableRoomMembers(state.data) : []
    return <SettingsSection title={rt('Agent sessions')}>
        <SettingsRow label={rt('Restart online agents')}
            trailing={<button type="button" className="ui-button" disabled={!members.length || !machines.data?.localRoomRunnerId || restart.isPending}
                onClick={() => { restart.reset(); setProgress(0); setSelection(members) }}>
                {rt('Restart all')}{members.length > 0 && ` (${members.length})`}
            </button>} />
        {restart.data && <div className="space-y-1 px-3 pb-3 text-sm">
            <p role="status">{rt('Restarted')} {restart.data.resumed} · {rt('Skipped')} {restart.data.skipped} · {rt('Needs attention')} {restart.data.issues.length}</p>
            {restart.data.issues.length > 0 && <ul role="alert" className="space-y-1 text-amber-700 dark:text-amber-300">
                {restart.data.issues.map(({ member, reason }) => <li key={member.id}>{member.displayName} — {rt(reason)}</li>)}
            </ul>}
        </div>}
        {selection && <ConfirmDialog isOpen onClose={() => setSelection(null)}
            title={`${rt('Restart all')} (${selection.length})?`}
            description={rt('Restart online agents in this Room one at a time. This interrupts current work, keeps each conversation, and turns Room message reception on after restart.')}
            confirmLabel={rt('Restart all')} confirmingLabel={`${rt('Restarting…')} ${progress}/${selection.length}`}
            destructive isPending={restart.isPending} onConfirm={async () => { await restart.mutateAsync(selection) }} />}
    </SettingsSection>
}
