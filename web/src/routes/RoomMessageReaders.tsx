import { useRoomText } from '@/lib/room-ui'
import type { RoomMessageReader } from '@hapi/protocol/roomMessageReads'
import { useEffect, useRef, useState } from 'react'
import * as Popover from '@radix-ui/react-popover'
import { RoomAvatar, RoomHumanAvatar } from './RoomIdentity'
import type { RoomMember, RoomMemberIdentity } from '@hapi/protocol/rooms'

export function RoomMessageReaders({ readers, members }: { readers: RoomMessageReader[]; members: RoomMemberIdentity[] }) {
    const rt = useRoomText()
    const [open, setOpen] = useState(false)
    const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
    const pointer = useRef('mouse')
    function cancelClose() {
        if (closeTimer.current !== null) clearTimeout(closeTimer.current)
        closeTimer.current = null
    }
    function show() {
        cancelClose()
        setOpen(true)
    }
    function leave() {
        cancelClose()
        closeTimer.current = setTimeout(() => setOpen(false), 120)
    }
    useEffect(() => () => cancelClose(), [])
    if (!readers.length) return null
    return <Popover.Root open={open} onOpenChange={setOpen}><Popover.Trigger asChild><button type="button" aria-label={rt("Read by")} className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)]"
        onPointerEnter={event => { if (event.pointerType === 'mouse') show() }}
        onPointerLeave={event => { if (event.pointerType === 'mouse') leave() }}
        onPointerDown={event => { pointer.current = event.pointerType }}
        onClick={event => { if (event.detail > 0 && pointer.current === 'mouse') event.preventDefault() }}
        onFocus={event => { if (event.currentTarget.matches(':focus-visible')) show() }}>
        {readers.slice(0, 5).map(reader => {
            if (reader.kind === 'human') return <span key={reader.memberId}><RoomHumanAvatar name={reader.displayName} size={18} /></span>
            const member = members.find(m => m.id === reader.memberId) ?? {
                id: reader.memberId, displayName: reader.displayName, provider: reader.provider as RoomMember['provider'], kind: reader.kind, createdAt: 0
            }
            return <span key={reader.memberId}>
                <RoomAvatar member={member} members={members} size={18} />
            </span>
        })}
        {readers.length > 5 ? <span className="text-[10px] text-[var(--app-hint)]">+{readers.length - 5}</span> : null}
    </button></Popover.Trigger><Popover.Portal><Popover.Content side="top" align="end" sideOffset={6} collisionPadding={8}
        onPointerEnter={cancelClose} onPointerLeave={event => { if (event.pointerType === 'mouse') leave() }}
        onOpenAutoFocus={event => event.preventDefault()} onCloseAutoFocus={event => event.preventDefault()}
        className="z-50 max-h-[min(14rem,var(--radix-popover-content-available-height))] w-56 max-w-[calc(100vw-1rem)] overflow-y-auto rounded-lg border border-[var(--app-border)] bg-[var(--app-bg)] p-2 text-[var(--app-fg)] shadow-lg">
        <p className="px-1 py-1 text-xs font-medium text-[var(--app-hint)]">{rt("Read by")}</p>
        {readers.map(reader => <div key={reader.memberId} className="flex min-w-0 items-center justify-between gap-2 px-1 py-1 text-xs"><span className="truncate">{reader.displayName}</span><time dateTime={new Date(reader.readAt).toISOString()} title={new Date(reader.readAt).toLocaleString()} className="shrink-0 text-[var(--app-hint)]">{new Date(reader.readAt).toLocaleTimeString([], {hour:'2-digit',minute:'2-digit'})}</time></div>)}
    </Popover.Content></Popover.Portal></Popover.Root>
}
