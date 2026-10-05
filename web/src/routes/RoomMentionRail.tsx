import { useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { mentionsRoomOwner, type RoomEvent } from '@hapi/protocol/rooms'
import { useAppContext } from '@/lib/app-context'
import { queryKeys } from '@/lib/query-keys'

/** How long an @owner mention must stay on screen before it counts as seen. */
export const MENTION_SEEN_DWELL_MS = 700
export const MENTION_BAR_GAP_PX = 44

export function isOwnerMention(event: RoomEvent): boolean {
    return event.kind === 'message' && event.actor.kind !== 'human'
        && typeof event.payload.text === 'string' && mentionsRoomOwner(event.payload.text)
}

function excerpt(event: RoomEvent): string {
    const text = typeof event.payload.text === 'string' ? event.payload.text.replace(/\s+/g, ' ').trim() : ''
    return text.length > 80 ? `${text.slice(0, 79)}…` : text
}

/** Keep bars in event order and one tap target apart when the rail has room. */
export function mentionBarPositions(positions: number[], height: number): number[] {
    if (!positions.length) return []
    const padding = Math.min(MENTION_BAR_GAP_PX / 2, Math.max(0, height / 2))
    const available = Math.max(0, height - padding * 2)
    const gap = positions.length < 2 ? 0 : Math.min(MENTION_BAR_GAP_PX, available / (positions.length - 1))
    const result = positions.map(position => padding + Math.min(1, Math.max(0, position)) * available)
    for (let i = 1; i < result.length; i++) result[i] = Math.max(result[i]!, result[i - 1]! + gap)
    result[result.length - 1] = Math.min(result[result.length - 1]!, height - padding)
    for (let i = result.length - 2; i >= 0; i--) result[i] = Math.min(result[i]!, result[i + 1]! - gap)
    return result
}

/** A tall message cannot have 60% of its full height visible at once. */
export function hasSeenArea(card: DOMRect, viewport: DOMRect): boolean {
    const visible = Math.min(card.bottom, viewport.bottom) - Math.max(card.top, viewport.top)
    return card.height > 0 && viewport.height > 0 && visible > 0
        && visible >= Math.min(48, card.height * 0.6)
}

/** The Hub stores read state; the rail only marks a card after a visible dwell. */
export function OwnerMentionRail({ roomId, events, timeline, onJump, enabled, showRail = true }: {
    roomId: string
    events: RoomEvent[]
    timeline: RefObject<HTMLDivElement | null>
    onJump: (eventId: string) => void
    enabled: boolean
    showRail?: boolean
}) {
    const { api } = useAppContext()
    const queryClient = useQueryClient()
    const key = queryKeys.roomOwnerMentionReads(roomId)
    const rail = useRef<HTMLElement>(null)
    const [railHeight, setRailHeight] = useState(600)
    const reads = useQuery({ queryKey: key, queryFn: () => api.getRoomMessageReads(roomId), enabled, staleTime: 30_000 })
    const mark = useMutation({
        mutationFn: (eventIds: string[]) => api.markRoomMessagesRead(roomId, eventIds),
        onMutate: async eventIds => {
            await queryClient.cancelQueries({ queryKey: key })
            queryClient.setQueryData<{ eventIds: string[] }>(key, previous => ({ eventIds: [...new Set([...(previous?.eventIds ?? []), ...eventIds])] }))
        },
        onSettled: () => { void queryClient.invalidateQueries({ queryKey: key }) }
    })
    const clear = useMutation({
        mutationFn: () => api.markAllRoomOwnerMentionsRead(roomId),
        onSuccess: async () => { await queryClient.invalidateQueries({ queryKey: key }) }
    })
    const unseen = useMemo(() => {
        if (!reads.data) return []
        const seen = new Set(reads.data.eventIds)
        const last = Math.max(1, events.length - 1)
        return events.flatMap((event, index) => event.roomId === roomId && event.kind === 'message' && event.actor.kind !== 'human' && !seen.has(event.id)
            ? [{ event, position: events.length > 1 ? index / last : 1 }] : [])
    }, [events, reads.data, roomId])
    const unread = useMemo(() => unseen.filter(item => isOwnerMention(item.event)), [unseen])
    const unreadKey = unseen.map(item => item.event.id).join(',')
    const barPositions = mentionBarPositions(unread.map(item => item.position), railHeight)

    useEffect(() => {
        const element = rail.current
        if (!enabled || !element) return
        const resize = () => setRailHeight(element.getBoundingClientRect().height || 600)
        resize()
        const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(resize)
        observer?.observe(element)
        window.addEventListener('resize', resize)
        return () => { observer?.disconnect(); window.removeEventListener('resize', resize) }
    }, [enabled, unreadKey])

    useEffect(() => {
        const root = timeline.current
        if (!enabled || !root || !unseen.length) return
        const timers = new Map<string, number>()
        const marking = new Set<string>()
        let frame = 0
        const visible = (element: HTMLElement) => document.visibilityState === 'visible'
            && hasSeenArea(element.getBoundingClientRect(), root.getBoundingClientRect())
        const scan = () => {
            for (const { event } of unseen) {
                const element = document.getElementById(`room-event-${event.id}`)
                if (!element || !root.contains(element)) {
                    window.clearTimeout(timers.get(event.id)); timers.delete(event.id)
                    continue
                }
                if (visible(element)) {
                    if (!timers.has(event.id) && !marking.has(event.id)) timers.set(event.id, window.setTimeout(() => {
                        timers.delete(event.id)
                        if (visible(element)) {
                            marking.add(event.id)
                            mark.mutate([event.id], { onError: () => { marking.delete(event.id) } })
                        }
                    }, MENTION_SEEN_DWELL_MS))
                } else {
                    window.clearTimeout(timers.get(event.id)); timers.delete(event.id)
                }
            }
        }
        const schedule = () => {
            if (!frame) frame = window.requestAnimationFrame(() => { frame = 0; scan() })
        }
        scan()
        const observer = typeof MutationObserver === 'undefined' ? null : new MutationObserver(schedule)
        observer?.observe(root, { childList: true, subtree: true })
        root.addEventListener('scroll', schedule, { passive: true })
        window.addEventListener('resize', schedule)
        document.addEventListener('visibilitychange', scan)
        return () => {
            observer?.disconnect()
            root.removeEventListener('scroll', schedule)
            window.removeEventListener('resize', schedule)
            document.removeEventListener('visibilitychange', scan)
            window.cancelAnimationFrame(frame)
            for (const timer of timers.values()) window.clearTimeout(timer)
        }
        // Re-scan as the unread set or mounted event window changes.
    }, [enabled, unreadKey, events.length, timeline]) // eslint-disable-line react-hooks/exhaustive-deps

    if (!enabled || !showRail || !unread.length) return null
    return <nav ref={rail} aria-label={`${unread.length} unread mention${unread.length === 1 ? '' : 's'} of you`} data-owner-mention-rail className="pointer-events-none absolute inset-y-3 right-4 z-10 w-11">
        <button type="button" aria-label="Clear unread mentions in this room" onClick={() => clear.mutate()} disabled={clear.isPending}
            className="pointer-events-auto absolute right-12 top-0 whitespace-nowrap rounded-md border border-[var(--app-border)] bg-[var(--app-bg)] px-2 py-1 text-xs font-semibold text-[var(--app-fg)] shadow-sm hover:bg-[var(--app-subtle-bg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)] disabled:opacity-50">
            {clear.isPending ? 'Clearing…' : 'Clear unread'}
        </button>
        {clear.isError ? <span role="alert" className="pointer-events-auto absolute right-12 top-8 w-48 rounded bg-[var(--app-bg)] p-2 text-xs text-red-600">Could not clear unread mentions. Try again.</span> : null}
        {unread.map(({ event }, index) => <button key={event.id} type="button" data-owner-mention-bar={event.id}
            onClick={() => onJump(event.id)} title={`${event.actor.displayName}: ${excerpt(event)}`}
            aria-label={`Unread mention from ${event.actor.displayName}, message #${event.seq}: ${excerpt(event)}`}
            style={{ top: `${barPositions[index]}px`, transform: 'translateY(-50%)' }}
            className="group pointer-events-auto absolute right-0 flex h-11 w-11 items-center justify-center rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)]">
            <span aria-hidden="true" className="h-2 w-3.5 rounded-full border border-amber-700 bg-amber-400 shadow-sm transition-[background-color,transform] duration-150 group-hover:scale-125 group-hover:bg-amber-500 group-focus-visible:scale-125 motion-reduce:transition-none dark:border-amber-200 dark:bg-amber-500" />
        </button>)}
    </nav>
}
