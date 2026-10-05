import type { RoomEvent } from '@hapi/protocol/rooms'

export type SupervisionPresentation = { round: number; sourceSeq: number | null; wake: 'Queued' | 'Waiting'; wakeDescription: string; members: Array<{ name: string; state: string; lastMessage: string; pending: number; sending: number; uncertain: number; limited: boolean }> }
/** Present historical supervision records without changing the instructions delivered to Manager. */
export function supervisionPresentation(event: RoomEvent): SupervisionPresentation | null {
    if (event.kind !== 'reminder_received' || event.payload.provider !== 'room-supervision' || event.payload.action === 'cancelled') return null
    const text = String(event.payload.text ?? '')
    const members = text.split('\n').flatMap(line => {
        const match = /^- @(.+?) \(([^)]+)\): Room member state ([\w-]+)(.*)$/u.exec(line)
        if (!match) return []
        const rest = match[4], last = /last Room message #\d+ (\d+) min ago/u.exec(rest)
        return [{ name: match[1], state: rest.includes('automation held') || match[3] === 'held' ? 'Owner control' : match[3],
            lastMessage: last ? `${last[1]} min ago` : 'No message yet',
            pending: Number(/deliveries pending (\d+)/u.exec(rest)?.[1] ?? 0),
            sending: Number(/sending (\d+)/u.exec(rest)?.[1] ?? 0),
            uncertain: Number(/unknown (\d+)/u.exec(rest)?.[1] ?? 0), limited: rest.includes('session limit limited') }]
    })
    return { round: Number(event.payload.cycle ?? /Supervision round (\d+)/u.exec(text)?.[1] ?? 0),
        sourceSeq: Number(/Owner message #(\d+)/u.exec(text)?.[1]) || null,
        wake: event.payload.wakeState === 'queued' ? 'Queued' : 'Waiting',
        wakeDescription: event.payload.wakeState === 'queued' ? 'Manager check queued'
            : /prior supervision delivery/u.test(text) ? 'Waiting for the previous check to be delivered'
            : 'Manager unavailable or under owner control', members }
}
