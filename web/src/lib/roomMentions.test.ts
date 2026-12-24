import { describe, expect, it } from 'vitest'
import type { RoomMember } from '@hapi/protocol/rooms'
import { applyRoomMention, resolveRoomMentions, roomMentionQueryAtCursor } from './roomMentions'

const member = (id: string, displayName: string): RoomMember => ({
    id, roomId: 'room', kind: 'worker', origin: 'attached', executionBackend: 'external-hapi',
    displayName, role: 'worker', provider: 'codex', sessionId: id,
    machineId: null, state: 'ready', capabilities: { message: 'exact', interrupt: 'exact', resume: 'exact', takeover: 'exact' },
    controlEpoch: 0, automationHeld: false, createdAt: 1, updatedAt: 1
})

const manager = (id: string, displayName: string): RoomMember => ({ ...member(id, displayName), kind: 'manager' })

describe('room mentions', () => {
    const members = [member('student', 'Student'), member('reviewer', 'Lead Reviewer')]

    it('resolves visible names to member identities', () => {
        expect(resolveRoomMentions('Please ask @student, then @lead-reviewer.', members).map(x => x.id)).toEqual(['student', 'reviewer'])
    })

    it('ignores quoted and code mentions', () => {
        expect(resolveRoomMentions('> @student\n`@student`\n```\n@lead-reviewer\n```', members)).toEqual([])
    })

    it('resolves the visible manager identity too', () => {
        expect(resolveRoomMentions('@manager please coordinate', [...members, manager('manager', 'Manager')]).map(x => x.id)).toEqual(['manager'])
    })

    it('does not preview a recipient for package and domain syntax', () => {
        expect(resolveRoomMentions('npm @student/pkg and @lead-reviewer.dev', members)).toEqual([])
    })

    it('previews Chinese prose after punctuation or immediately after a known handle', () => {
        expect(resolveRoomMentions('@student.请看', members).map(x => x.id)).toEqual(['student'])
        expect(resolveRoomMentions('@lead-reviewer请看一下', members).map(x => x.id)).toEqual(['reviewer'])
        expect(resolveRoomMentions('@student.please @student/pkg', members)).toEqual([])
    })

    it('opens a query as soon as at-sign is typed and inserts the selected name', () => {
        const query = roomMentionQueryAtCursor('Please ask @le', 14)
        expect(query).toEqual({ start: 11, end: 14, query: 'le' })
        expect(applyRoomMention('Please ask @le', query!, members[1]!)).toEqual({ text: 'Please ask @lead-reviewer ', cursor: 26 })
        expect(roomMentionQueryAtCursor('`@le', 4)).toBeNull()
    })
})
it('routes @manager and the current Manager name to the promoted Agent',()=>{
    const members=[{id:'old',displayName:'Previous Manager',kind:'worker',state:'ready'},
        {id:'new',displayName:'Robin',kind:'manager',state:'ready'}] as RoomMember[]
    expect(resolveRoomMentions('@manager',members).map(member=>member.id)).toEqual(['new'])
    expect(resolveRoomMentions('@robin',members).map(member=>member.id)).toEqual(['new'])
})
