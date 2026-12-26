import { useMemo, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { RoomEvent, RoomInboxMessage, RoomRecord } from '@hapi/protocol/rooms'
import { useAppContext } from '@/lib/app-context'
import { queryKeys } from '@/lib/query-keys'
import { roomMessagePreview, unreadOwnerMessages } from '@/lib/roomMessageIntent'
import { useRoomText } from '@/lib/room-ui'
import { NativeRoomAgents } from './NativeRoomAgents'
import { RoomMessageStar, useRoomMessageStars } from './RoomMessageStar'

type Tab = 'agents' | 'messages'

export function RoomAgentSidebar({ room, events, onJump, onClose }: {
    room: RoomRecord; events: RoomEvent[]; onJump: (id: string) => void; onClose: () => void
}) {
    const rt = useRoomText()
    const { api, user } = useAppContext()
    const cache = useQueryClient()
    const owner = user?.id === room.ownerUserId
    const [tab, setTab] = useState<Tab>('agents')
    const [unreadLimit, setUnreadLimit] = useState(50)
    const [starredLimit, setStarredLimit] = useState(50)
    const key = [...queryKeys.roomOwnerMentionReads(room.id), user?.id]
    const reads = useQuery({ queryKey: key, queryFn: () => api.getRoomMessageReads(room.id), enabled: owner, staleTime: 30_000 })
    const stars = useRoomMessageStars(room.id, owner)
    const refreshReads = () => Promise.all([
        cache.invalidateQueries({ queryKey: key }),
        cache.invalidateQueries({ queryKey: ['room-message-readers', room.id] })
    ])
    const markRead = useMutation({ mutationFn: (id: string) => api.markRoomMessagesRead(room.id, [id]), onSuccess: refreshReads })
    const clear = useMutation({ mutationFn: () => api.markAllRoomMessagesRead(room.id), onSuccess: refreshReads })
    const { unread, unreadIds, starred } = useMemo(() => {
        // The Hub checked mentions against the full text. A short preview may omit the handle.
        const seen = new Set(reads.data?.eventIds ?? [])
        const eventById = new Map<string, RoomInboxMessage | RoomEvent>()
        if (owner && reads.data) {
            for (const item of reads.data.inbox ?? []) eventById.set(item.id, item)
            for (const event of unreadOwnerMessages(events, room.id, seen)) eventById.set(event.id, event)
        }
        const unread = [...eventById.values()].filter(item => !seen.has(item.id)).sort((a, b) => b.seq - a.seq)
        const unreadIds = new Set(unread.map(event => event.id))
        for (const event of events) eventById.set(event.id, event)
        const starredIds = owner ? stars.data?.eventIds ?? [] : []
        const starred = starredIds.flatMap(id => {
            const event = eventById.get(id)
            return event ? [event] : []
        })
        const starredSet = new Set(starredIds)
        return { unread: unread.filter(event => !starredSet.has(event.id)), unreadIds, starred }
    }, [events, room.id, owner, reads.data, stars.data])

    function renderMessage(event: RoomEvent | RoomInboxMessage, starred: boolean) {
        const sent = new Date(event.createdAt)
        const time = sent.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
        const date = sent.toDateString() === new Date().toDateString() ? '' : sent.toLocaleDateString([], { month: 'short', day: 'numeric' }) + ' '
        const isUnread = unreadIds.has(event.id)
        return <article key={event.id} aria-label={`Message #${event.seq}`} className="min-w-0 rounded-lg border border-[var(--app-border)]">
            <button type="button" aria-label={`Open message #${event.seq}`} onClick={() => {
                onJump(event.id)
                if (window.matchMedia('(max-width:1023px)').matches) onClose()
            }} className="block w-full min-w-0 rounded-lg p-2.5 text-left hover:bg-[var(--app-subtle-bg)] focus-visible:outline-2 focus-visible:outline-[var(--app-link)]">
                <span className="flex min-w-0 items-baseline gap-2 text-xs">
                    <strong className="min-w-0 flex-1 truncate">{event.actor.displayName}</strong>
                    <time dateTime={sent.toISOString()} title={sent.toLocaleString()} className="shrink-0 text-[var(--app-hint)]">{date}{time}</time>
                    {isUnread ? <span role="img" aria-label={rt("Unread message")} className="h-2 w-2 shrink-0 self-center rounded-full bg-red-500" /> : null}
                </span>
                <span className="mt-1 line-clamp-2 break-words text-sm leading-normal text-[var(--app-hint)]">{roomMessagePreview(event)}</span>
            </button>
            <div className="flex justify-end gap-1 px-2 pb-1">
                {isUnread ? <button type="button" aria-label={`Mark message #${event.seq} as read`} className="ui-button ui-button-ghost px-2"
                    disabled={markRead.isPending || clear.isPending} onClick={() => markRead.mutate(event.id)}>
                    {markRead.isPending && markRead.variables === event.id ? rt("Saving…") : rt("Mark read")}
                </button> : null}
                {stars.data ? <RoomMessageStar roomId={room.id} eventId={event.id} starred={starred} /> : null}
            </div>
        </article>
    }

    return <div className="flex h-full min-h-0 w-full flex-col border-l border-[var(--app-border)] bg-[var(--app-bg)]">
        <div role="tablist" aria-label={rt("Agent and message sidebar")} className="ui-room-panel-header flex shrink-0 gap-1 border-b border-[var(--app-border)] px-2 py-1.5">
            {(['agents', 'messages'] as const).map(id => {
                const label = rt(id === 'agents' ? "Agents" : "Messages")
                return <button key={id} type="button" role="tab" aria-selected={tab === id}
                    aria-label={id === 'messages' && unreadIds.size ? `${label} ${unreadIds.size} ${rt("Unread")}` : label}
                    title={label} disabled={!owner && id === 'messages'} onClick={() => setTab(id)}
                    className={`ui-button ui-button-ghost min-w-0 flex-1 justify-center px-1 ${tab === id ? 'bg-[var(--app-subtle-bg)]' : ''}`}>
                    <svg aria-hidden="true" viewBox="0 0 24 24" className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
                        {id === 'agents' ? <>
                            <rect x="5" y="7" width="14" height="12" rx="3" />
                            <path d="M12 4v3M3 12v3m18-3v3" />
                            <circle cx="9" cy="13" r=".8" fill="currentColor" stroke="none" />
                            <circle cx="15" cy="13" r=".8" fill="currentColor" stroke="none" />
                        </> : <path d="M5 5h14a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-8l-5 4v-4H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2Z" />}
                    </svg>
                    {id === 'messages' && unreadIds.size ? <span aria-hidden="true" className="text-xs tabular-nums text-[var(--app-hint)]">{unreadIds.size}</span> : null}
                </button>
            })}
        </div>
        {tab === 'agents' ? <div role="tabpanel" aria-label={rt("Agents")} className="min-h-0 flex-1"><NativeRoomAgents room={room} sidebar withTitle={false} /></div> :
            <div role="tabpanel" aria-label={rt("Messages")} className="flex min-h-0 flex-1 flex-col overflow-hidden px-3">
                <section aria-label={rt("Unread messages")} className="flex min-h-0 flex-1 flex-col gap-2 py-3">
                    <header className="flex shrink-0 items-center gap-2">
                        <h2 className="ui-section-title flex-1">{rt("Unread")}</h2>
                        {unreadIds.size ? <button type="button" className="ui-button ui-button-ghost px-2"
                            disabled={clear.isPending} onClick={() => clear.mutate()}>{rt("Clear")}</button> : null}
                    </header>
                    <div className="app-scroll-y min-h-0 space-y-2 overflow-y-auto overscroll-contain">
                        {reads.error ? <p role="alert" className="text-xs text-[var(--ui-warning)]">{rt("Read state unavailable.")}</p> : null}
                        {markRead.error ? <p role="alert" className="text-xs text-[var(--ui-warning)]">{markRead.error.message}</p> : null}
                        {clear.error ? <p role="alert" className="text-xs text-[var(--ui-warning)]">{clear.error.message}</p> : null}
                        {unread.slice(0, unreadLimit).map(event => renderMessage(event, false))}
                        {reads.isPending ? <p className="text-xs text-[var(--app-hint)]">{rt("Loading…")}</p> : null}
                        {!unread.length && reads.data ? <p className="py-2 text-xs text-[var(--app-hint)]">
                            {rt(unreadIds.size ? "No unstarred unread messages" : "All read")}
                        </p> : null}
                        {unread.length > unreadLimit ? <button type="button" className="ui-button w-full" onClick={() => setUnreadLimit(value => value + 50)}>{rt("Show more")}</button> : null}
                    </div>
                </section>
                <section aria-label={rt("Starred")} className="flex min-h-0 max-h-[45%] shrink-0 flex-col gap-2 border-t border-[var(--app-border)] py-3">
                    <h2 className="ui-section-title shrink-0">{rt("Starred")}</h2>
                    <div className="app-scroll-y min-h-0 space-y-2 overflow-y-auto overscroll-contain">
                        {stars.error ? <p role="alert" className="text-xs text-[var(--ui-warning)]">{rt("Starred messages unavailable.")}</p> : null}
                        {stars.isPending ? <p className="text-xs text-[var(--app-hint)]">{rt("Loading…")}</p> : null}
                        {starred.slice(0, starredLimit).map(event => renderMessage(event, true))}
                        {!starred.length && stars.data ? <p className="py-2 text-xs text-[var(--app-hint)]">{rt("No starred messages")}</p> : null}
                        {starred.length > starredLimit ? <button type="button" className="ui-button w-full" onClick={() => setStarredLimit(value => value + 50)}>{rt("Show more")}</button> : null}
                    </div>
                </section>
            </div>}
    </div>
}
