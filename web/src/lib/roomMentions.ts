import type { RoomMember } from '@hapi/protocol/rooms'

function visibleMentionText(text: string): string {
    let fenced = false
    return text.split('\n').map((line) => {
        if (line.trimStart().startsWith('```')) {
            fenced = !fenced
            return ''
        }
        if (fenced || line.trimStart().startsWith('>')) return ''
        return line.replace(/`[^`]*`/g, '')
    }).join('\n')
}

export function resolveRoomMentions(text: string, members: RoomMember[]): RoomMember[] {
    const visible = visibleMentionText(text).toLocaleLowerCase()
    const active = members.filter(member => member.state !== 'removed')
    const knownHandles = active.flatMap(member => [roomMentionHandle(member), member.displayName.trim().toLocaleLowerCase().replace(/\s+/g, '-')])
    const handles = new Set<string>()
    for (const match of visible.matchAll(/(?:^|[^\p{L}\p{N}_@-])@([\p{L}\p{N}_-]+)(?=$|[^\p{L}\p{N}_-])/gu)) {
        if (!match[1]) continue
        const after = visible.slice((match.index ?? 0) + match[0].length)
        if (/^[/.][a-z0-9]/i.test(after)) continue
        const raw = match[1]
        const prefix = knownHandles.filter(handle => raw.startsWith(handle) && raw.length > handle.length
            && /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(raw.slice(handle.length)))
            .sort((left, right) => right.length - left.length)[0]
        handles.add(prefix ?? raw)
    }
    return members.filter((member) => {
        if (member.state === 'removed') return false
        return handles.has(roomMentionHandle(member)) || handles.has(member.displayName.trim().toLocaleLowerCase().replace(/\s+/g, '-'))
    })
}

export function roomMentionHandle(member: Pick<RoomMember, 'displayName'> & Partial<Pick<RoomMember, 'kind'>>): string {
    if (member.kind === 'manager') return 'manager'
    return member.displayName.trim().toLocaleLowerCase().replace(/\s+/g, '-')
}

export type RoomMentionQuery = { start: number; end: number; query: string }

export function roomMentionQueryAtCursor(text: string, cursor: number): RoomMentionQuery | null {
    const safeCursor = Math.max(0, Math.min(cursor, text.length))
    const before = text.slice(0, safeCursor)
    const line = before.slice(before.lastIndexOf('\n') + 1)
    if (line.trimStart().startsWith('>') || (line.match(/`/g)?.length ?? 0) % 2 === 1) return null
    const match = before.match(/(^|[^\p{L}\p{N}_-])@([\p{L}\p{N}_-]*)$/u)
    if (!match) return null
    const query = match[2] ?? ''
    return { start: safeCursor - query.length - 1, end: safeCursor, query: query.toLocaleLowerCase() }
}

export function applyRoomMention(text: string, query: RoomMentionQuery, member: Pick<RoomMember, 'displayName'>): { text: string; cursor: number } {
    const inserted = `@${roomMentionHandle(member)} `
    return {
        text: `${text.slice(0, query.start)}${inserted}${text.slice(query.end)}`,
        cursor: query.start + inserted.length
    }
}
