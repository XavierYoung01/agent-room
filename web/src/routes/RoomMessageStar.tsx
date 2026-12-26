import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useAppContext } from '@/lib/app-context'
import { queryKeys } from '@/lib/query-keys'
import { useRoomText } from '@/lib/room-ui'

export function useRoomMessageStars(roomId: string, enabled: boolean) {
    const { api, user } = useAppContext()
    return useQuery({
        queryKey: queryKeys.roomMessageStars(roomId, user?.id),
        queryFn: () => api.getRoomMessageStars(roomId),
        enabled,
        refetchInterval: 30_000
    })
}

export function RoomMessageStar({ roomId, eventId, starred }: { roomId: string; eventId: string; starred: boolean }) {
    const rt = useRoomText()
    const { api, user } = useAppContext()
    const cache = useQueryClient()
    const key = queryKeys.roomMessageStars(roomId, user?.id)
    const save = useMutation({
        scope: { id: JSON.stringify(key) },
        mutationFn: (next: boolean) => api.setRoomMessageStar(roomId, eventId, next),
        onSuccess: async result => {
            await cache.cancelQueries({ queryKey: key })
            cache.setQueryData(key, result)
        }
    })
    return <div className="flex shrink-0 flex-col items-end">
        <button type="button" aria-label={rt("Star message")} aria-pressed={starred}
            title={rt(starred ? "Remove star" : "Star message")} disabled={save.isPending}
            className={`ui-button ui-button-ghost h-9 w-9 justify-center p-0 ${starred ? 'text-amber-600 dark:text-amber-400' : 'text-[var(--app-hint)]'}`}
            onClick={() => save.mutate(!starred)}>
            <svg aria-hidden="true" viewBox="0 0 24 24" className="h-4 w-4" fill={starred ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round">
                <path d="m12 3 2.8 5.7 6.3.9-4.6 4.4 1.1 6.3-5.6-3-5.6 3 1.1-6.3-4.6-4.4 6.3-.9L12 3Z" />
            </svg>
        </button>
        {save.isError ? <span role="alert" className="max-w-36 text-right text-xs text-[var(--ui-warning)]">{rt("Could not save star. Try again.")}</span> : null}
    </div>
}
