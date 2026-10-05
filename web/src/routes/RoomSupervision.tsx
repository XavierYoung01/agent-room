import { useRoomText } from '@/lib/room-ui'
import type { RoomEvent } from '@hapi/protocol/rooms'
import { supervisionPresentation } from '@/lib/roomSupervision'

export function RoomSupervision({ event, events, onJump }: { event: RoomEvent; events: RoomEvent[]; onJump: (id: string) => void }) {
    const rt = useRoomText()
    if (event.payload.action === 'cancelled') return <p className="text-sm text-[var(--app-hint)]">{rt("Supervision ended by")} {event.actor.displayName}.</p>
    const summary = supervisionPresentation(event)
    if (!summary) return null
    const source = events.find(item => item.roomId === event.roomId && item.seq === summary.sourceSeq)
    return <section aria-label={`Supervision round ${summary.round}`} className="text-sm">
        <header className="flex flex-wrap items-center justify-between gap-2">
            <strong>{rt("Round")} {summary.round}</strong>
            {source ? <button type="button" onClick={() => onJump(source.id)} className="text-xs text-[var(--app-link)] hover:underline">{rt("Following #")}{source.seq}</button> : summary.sourceSeq ? <span className="text-xs text-[var(--app-hint)]">{rt("Following #")}{summary.sourceSeq}</span> : null}
        </header>
        <p className="mt-1 text-xs text-[var(--app-hint)]">{rt(summary.wakeDescription)}</p>
        {summary.members.length ? <ul className="mt-3 divide-y divide-[var(--app-border)] border-y border-[var(--app-border)]">{summary.members.map(member => <li key={member.name} className="py-2">
            <div className="flex min-w-0 items-baseline justify-between gap-3">
                <strong className="min-w-0 truncate text-sm" title={member.name}>{member.name}</strong>
                <span className="shrink-0 text-xs text-[var(--app-hint)]">{member.lastMessage === 'No message yet' ? rt("No Room message") : `${rt('Last message')} ${member.lastMessage.replace('min ago',rt('min ago'))}`}</span>
            </div>
            {member.pending || member.sending || member.uncertain || member.limited || !['ready','busy'].includes(member.state) ? <div className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-xs">
                {!['ready','busy'].includes(member.state) ? <span className="text-[var(--app-hint)]">{member.state === 'Owner control' ? member.state : `Room: ${member.state}`}</span> : null}
                {member.pending > 0 ? <span className="text-[var(--app-hint)]">{member.pending} {rt('queued')}</span> : null}
                {member.sending > 0 ? <span className="text-[var(--app-hint)]">{member.sending} {rt('sending')}</span> : null}
                {member.uncertain > 0 ? <span className="text-[var(--ui-warning)]">{member.uncertain} {rt('need checking')}</span> : null}
                {member.limited ? <span className="text-[var(--ui-warning)]">{rt("Quota limited")}</span> : null}
            </div> : null}
        </li>)}</ul> : <p className="mt-3 text-xs text-[var(--app-hint)]">{rt("No member snapshot recorded.")}</p>}
        <details className="mt-2 text-xs text-[var(--app-hint)]"><summary className="cursor-pointer py-1">{rt("Details")}</summary><p className="mt-2">{rt("Room records do not prove native activity or task completion.")}</p><pre className="mt-2 whitespace-pre-wrap break-words font-sans">{String(event.payload.text ?? '')}</pre></details>
    </section>
}
