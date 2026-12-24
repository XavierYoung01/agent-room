import { formatMessageTimestamp, formatMessageTimestampTitle } from '@/chat/presentation'
import { useRoomText } from '@/lib/room-ui'
import type { RoomEvent } from '@hapi/protocol/rooms'

/** Completion bookkeeping is not a second chat report or Manager acceptance. */
export function RoomCompletionNotice({ event }: { event: RoomEvent }) {
    const rt = useRoomText()
    const label = event.payload.status === 'blocked' ? 'reported a task blocker'
        : event.payload.status === 'partial' ? 'submitted a partial task report'
        : 'reported task completion'
    return <details className="group py-1 text-xs text-[var(--app-hint)]" aria-label={rt("Task report record")}>
        <summary className="flex cursor-pointer list-none items-center gap-3 [&::-webkit-details-marker]:hidden">
            <span className="h-px min-w-3 flex-1 bg-[var(--app-border)]" />
            <span className="max-w-[80%] text-center">{event.actor.displayName} {label}. <time dateTime={new Date(event.createdAt).toISOString()} title={formatMessageTimestampTitle(new Date(event.createdAt))}>{formatMessageTimestamp(new Date(event.createdAt))}</time> <span>#{event.seq}</span><svg aria-hidden="true" viewBox="0 0 16 16" fill="none" className="ml-1 inline h-3 w-3 align-middle group-open:rotate-90"><path d="m6 4 4 4-4 4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></svg></span>
            <span className="h-px min-w-3 flex-1 bg-[var(--app-border)]" />
        </summary>
        <div className="mt-2 rounded-lg border border-[var(--app-border)] px-3 py-2"><p className="mb-1">{rt("Submitted for Manager review.")}</p><pre className="whitespace-pre-wrap break-words font-sans">{String(event.payload.outcome ?? 'No outcome recorded.')}</pre></div>
    </details>
}
