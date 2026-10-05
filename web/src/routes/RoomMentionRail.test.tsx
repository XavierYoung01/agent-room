import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createRef } from 'react'
import type { RoomEvent } from '@hapi/protocol/rooms'
import { hasSeenArea, mentionBarPositions, MENTION_BAR_GAP_PX, OwnerMentionRail } from './RoomMentionRail'

const api = { getRoomMessageReads: vi.fn(async () => ({ eventIds: [] as string[] })), markRoomMessagesRead: vi.fn(async () => ({ marked: 1 })) }
vi.mock('@/lib/app-context', () => ({ useAppContext: () => ({ api }) }))

afterEach(() => { cleanup(); vi.clearAllMocks(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

function message(id: string, seq: number, text: string, kind: 'human' | 'worker' | 'manager' = 'worker'): RoomEvent {
    return { id, roomId: 'room-1', seq, commandId: null, externalEventId: null, actor: { id: `${kind}-1`, kind, displayName: kind === 'human' ? 'You' : 'Agent Chat Room' },
        kind: 'message', recipientIds: [], assignmentId: null, causeEventId: null, payload: { text }, createdAt: seq, schemaVersion: 9 } as RoomEvent
}

function renderRail(events: RoomEvent[], onJump = vi.fn(), showRail = true) {
    const timeline = createRef<HTMLDivElement>()
    const view = render(<QueryClientProvider client={new QueryClient()}>
        <div ref={timeline}>{events.map(event => <article key={event.id} id={`room-event-${event.id}`}>{String(event.payload.text)}</article>)}</div>
        <OwnerMentionRail roomId="room-1" events={events} timeline={timeline} onJump={onJump} enabled showRail={showRail} />
    </QueryClientProvider>)
    return { view, onJump }
}

describe('unread @owner mention rail (#1677)', () => {
    const events = [
        message('e1', 1, 'Starting work'),
        message('e2', 2, '@owner please choose Blue or Green'),
        message('e3', 3, '@owner I will do it myself', 'human'),
        message('e4', 4, 'Handle is `@owner`'),
        message('e5', 5, '@房主请确认发布'),
        message('e6', 6, 'Done')
    ]

    it('shows one bar per unread agent mention of the owner, positioned along the history', async () => {
        api.getRoomMessageReads.mockResolvedValueOnce({ eventIds: ['e5'] })
        renderRail(events)
        const rail = await screen.findByRole('navigation', { name: '1 unread mention of you' })
        const bars = rail.querySelectorAll('button[data-owner-mention-bar]')
        expect(bars).toHaveLength(1)
        expect(bars[0]!.getAttribute('data-owner-mention-bar')).toBe('e2')
        expect(bars[0]!.getAttribute('aria-label')).toContain('message #2')
        expect((bars[0] as HTMLElement).style.top).toBe('133.2px')
    })

    it('jumps to the message when a bar is clicked', async () => {
        const { onJump } = renderRail(events)
        const rail = await screen.findByRole('navigation', { name: '2 unread mentions of you' })
        fireEvent.click(rail.querySelectorAll('button[data-owner-mention-bar]')[1]!)
        expect(onJump).toHaveBeenCalledWith('e5')
    })

    it('separates adjacent bars and accepts a long message after a readable area is visible', () => {
        const bars = mentionBarPositions([0.4, 0.401, 0.402], 500)
        expect(bars[1]! - bars[0]!).toBeGreaterThanOrEqual(MENTION_BAR_GAP_PX)
        expect(bars[2]! - bars[1]!).toBeGreaterThanOrEqual(MENTION_BAR_GAP_PX)
        const viewport = { top: 0, bottom: 600, height: 600 } as DOMRect
        const tall = { top: -3000, bottom: 5000, height: 8000 } as DOMRect
        expect(hasSeenArea(tall, viewport)).toBe(true)
        expect(hasSeenArea({ top: 590, bottom: 600, height: 200 } as DOMRect, viewport)).toBe(false)
    })

    it('hides the retired bars while still recording visible messages as read', async () => {
        vi.spyOn(document,'visibilityState','get').mockReturnValue('visible')
        vi.spyOn(HTMLElement.prototype,'getBoundingClientRect').mockReturnValue({top:0,bottom:100,height:100,left:0,right:100,width:100,x:0,y:0,toJSON:()=>({})})
        renderRail([message('e2',2,'@owner please choose')],vi.fn(),false)
        await waitFor(()=>expect(api.markRoomMessagesRead).toHaveBeenCalledWith('room-1',['e2']),{timeout:1500})
        expect(screen.queryByRole('navigation')).toBeNull()
    })

    it('shows nothing while the seen state is loading or when every mention is seen', async () => {
        api.getRoomMessageReads.mockResolvedValueOnce({ eventIds: ['e2', 'e5'] })
        renderRail(events)
        await act(async () => { await Promise.resolve() })
        expect(screen.queryByRole('navigation')).toBeNull()
    })
})
