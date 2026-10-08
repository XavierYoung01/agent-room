import { useLocation } from '@tanstack/react-router'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useAppContext } from '@/lib/app-context'
import { useRoomText } from '@/lib/room-ui'
import { SettingsPageContent, SettingsSection, SettingsSwitch } from '@/components/settings/SettingsPrimitives'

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
        {mutation.error ? <p role="alert" className="text-sm text-red-600">{rt(mutation.error.message)}</p> : null}
    </SettingsPageContent>
}
