import { ROOM_OWNER_MENTION_HANDLES, type RoomMember } from '@hapi/protocol/rooms'
import { RoomValidationError } from './errors'

function visibleMentionText(text: string): string {
    let fenced = false
    return text.split('\n').map(line => {
        if (line.trimStart().startsWith('```')) {
            fenced = !fenced
            return ''
        }
        if (fenced || line.trimStart().startsWith('>')) return ''
        return line.replace(/`[^`]*`/g, '')
    }).join('\n')
}

const cjkLetter = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u

export function roomMentionHandles(text: string, knownHandles: string[] = []): string[] {
    const visible = visibleMentionText(text).toLocaleLowerCase()
    const handles = new Set<string>()
    for (const match of visible.matchAll(/(?:^|[^\p{L}\p{N}_@-])@([\p{L}\p{N}_-]+)(?=$|[^\p{L}\p{N}_-])/gu)) {
        if (!match[1]) continue
        // Package names and domains (for example @xterm/xterm or @name.dev)
        // are ordinary technical text, even if a member is named "xterm".
        const after = visible.slice((match.index ?? 0) + match[0].length)
        if (/^[/.][a-z0-9]/i.test(after)) continue
        const raw = match[1]
        const prefix = knownHandles.filter(handle => raw.startsWith(handle) && raw.length > handle.length && cjkLetter.test(raw.slice(handle.length)))
            .sort((left, right) => right.length - left.length)[0]
        handles.add(prefix ?? raw)
    }
    return [...handles]
}

function editDistanceAtMostTwo(left: string, right: string): boolean {
    if (Math.abs(left.length - right.length) > 2) return false
    let previous = Array.from({ length: right.length + 1 }, (_, index) => index)
    for (let i = 1; i <= left.length; i++) {
        const current = [i]
        for (let j = 1; j <= right.length; j++) {
            current[j] = Math.min(current[j - 1]! + 1, previous[j]! + 1,
                previous[j - 1]! + (left[i - 1] === right[j - 1] ? 0 : 1))
        }
        if (Math.min(...current) > 2) return false
        previous = current
    }
    return previous[right.length]! <= 2
}

export function requireKnownMentionHandles(text: string, members: RoomMember[], historicalHandles: string[] = []): string[] {
    const active = new Set(members.filter(member => member.state !== 'removed').flatMap(roomMemberHandles))
    const previous = new Set(historicalHandles.map(handle => handle.toLocaleLowerCase()))
    // @owner / @房主 address the human owner: known, but never a delivery target.
    const owner = new Set<string>(ROOM_OWNER_MENTION_HANDLES)
    const unknown = roomMentionHandles(text, [...active, ...previous, ...owner]).filter(handle => !active.has(handle) && !owner.has(handle))
    const likelyMistakes = unknown.filter(handle => previous.has(handle) || [...active, ...previous].some(known => editDistanceAtMostTwo(handle, known)))
    if (likelyMistakes.length) throw new RoomValidationError(`Unknown room member ${likelyMistakes.map(handle => `@${handle}`).join(', ')} (possibly misspelled or former). Active handles: ${[...active].map(handle => `@${handle}`).join(', ')}`)
    return unknown.map(handle => `@${handle} is not a room member; no agent was notified for this handle.`)
}

export function roomMemberHandle(member: Pick<RoomMember, 'displayName'> & Partial<Pick<RoomMember, 'kind'>>): string {
    if (member.kind === 'manager') return 'manager'
    return member.displayName.trim().toLocaleLowerCase().replace(/\s+/g, '-')
}

export function roomMemberHandles(member: Pick<RoomMember, 'displayName'> & Partial<Pick<RoomMember, 'kind'>>): string[] {
    return [...new Set([roomMemberHandle(member), member.displayName.trim().toLocaleLowerCase().replace(/\s+/g, '-')])]
}

export function roomMentionedMembers(text: string, members: RoomMember[]): RoomMember[] {
    const handles = new Set(roomMentionHandles(text, members.filter(member => member.state !== 'removed').flatMap(roomMemberHandles)))
    return members.filter(member => {
        if (member.state === 'removed') return false
        return roomMemberHandles(member).some(handle => handles.has(handle))
    })
}

export function requireVisibleRecipientMentions(text: string, members: RoomMember[], recipientIds: string[]): void {
    if (recipientIds.length === 0) return
    const mentioned = new Set(roomMentionedMembers(text, members).map(member => member.id))
    const missing = [...new Set(recipientIds)].filter(id => !mentioned.has(id))
    if (missing.length === 0) return
    const names = members.filter(member => missing.includes(member.id)).map(member => `@${roomMemberHandle(member)}`)
    throw new RoomValidationError(`Every terminal delivery must be visible in chat. Include ${names.join(', ')} in the message text.`)
}
