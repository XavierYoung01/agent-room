import type { RoomEvent } from '@hapi/protocol/rooms'
import { useCallback } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useAppContext } from '@/lib/app-context'
import { downloadBase64File } from '@/lib/file-download'
import { RoomFilePreviewProvider } from '@/lib/roomFilePreview'
import { useRoomText } from '@/lib/room-ui'
import { RoomMarkdown } from './RoomMarkdown'
import { RoomFilePreviewDialog, roomFilePreviewMime } from './RoomFilePreviewDialog'

/** The event is the authority. No currently selected Agent, Manager, or live
 * member list can supply a fallback for the original message author. */
export function RoomEventMarkdown({ event, text, onOpenFile }: {
    event: RoomEvent
    text: string
    onOpenFile: (eventId: string, path: string) => void
}) {
    const openFile = useCallback((path: string) => onOpenFile(event.id, path), [event.id, onOpenFile])
    const markdown = <RoomMarkdown text={text} />
    if (event.kind !== 'message' || !['manager', 'worker'].includes(event.actor.kind)) return markdown
    return <RoomFilePreviewProvider open={openFile}>{markdown}</RoomFilePreviewProvider>
}

export function RoomEventFilePreview({ roomId, eventId, path, onClose }: {
    roomId: string
    eventId: string | null
    path: string | null
    onClose: () => void
}) {
    const { api } = useAppContext()
    const rt = useRoomText()
    const file = useQuery({
        queryKey: ['room-event-file', roomId, eventId, path],
        queryFn: () => api.readRoomEventFile(roomId, eventId!, path!),
        enabled: Boolean(eventId && path), staleTime: 0, gcTime: 0, retry: false
    })
    // These are current workspace files. Reopening refreshes them, rather than
    // presenting an earlier cached read as the author's current file.
    const result = file.isFetching ? undefined : file.data
    const displayPath = result?.resolvedPath ?? path
    const filename = displayPath?.split(/[/\\]/).pop() || 'file'
    return <RoomFilePreviewDialog path={eventId ? displayPath : null} content={result?.success ? result.content : undefined}
        description={rt('Current file from the message author')} loading={file.isFetching}
        error={file.error ? file.error.message : result && !result.success ? result.error || 'File unavailable' : null}
        onDownload={result?.success && typeof result.content === 'string'
            ? () => downloadBase64File(filename, result.content!, roomFilePreviewMime(displayPath)) : undefined}
        onClose={onClose} />
}
