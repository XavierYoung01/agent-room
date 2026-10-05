import { describe, expect, it } from 'bun:test'
import type { RoomMember } from '@hapi/protocol/rooms'
import { requireKnownMentionHandles, requireVisibleRecipientMentions, roomMentionedMembers } from './mentions'

const member = (id: string, displayName: string) => ({ id, displayName, state: 'ready' }) as RoomMember

describe('server-side room mentions', () => {
    const members = [member('manager', 'Manager'), member('worker', 'Research Agent')]

    it('resolves only visible mentions', () => {
        expect(roomMentionedMembers('@research-agent please start', members).map(item => item.id)).toEqual(['worker'])
        expect(roomMentionedMembers('`@research-agent`\n> @manager\nroom only', members)).toEqual([])
    })

    it('rejects a recipient-only hidden dispatch', () => {
        expect(() => requireVisibleRecipientMentions('Please start', members, ['worker'])).toThrow('@research-agent')
        expect(() => requireVisibleRecipientMentions('@research-agent please start', members, ['worker'])).not.toThrow()
    })

    it('keeps package names, domains, code and quoted handles out of delivery', () => {
        expect(roomMentionedMembers('npm @research-agent/pkg and @manager.dev', members)).toEqual([])
        expect(requireKnownMentionHandles('npm @scope/pkg and @xterm/xterm; email a@other.test; `@types/node`', members)).toEqual([])
    })

    it('recognizes Chinese prose after a dot or immediately after the longest known handle', () => {
        const chinese = [...members, member('long', 'Manager请')]
        expect(roomMentionedMembers('@manager.请看', members).map(item => item.id)).toEqual(['manager'])
        expect(roomMentionedMembers('@manager请看一下', members).map(item => item.id)).toEqual(['manager'])
        expect(roomMentionedMembers('@manager请看一下', chinese).map(item => item.id)).toEqual(['long'])
        expect(requireKnownMentionHandles('@manager.請看 @research-agent请处理', members)).toEqual([])
        expect(requireKnownMentionHandles('@scope/pkg @manager.dev', members)).toEqual([])
    })

    it('warns about unrelated @ text but rejects near or former handles', () => {
        const warnings = requireKnownMentionHandles('See @Override @Component @github-user @2x', members)
        expect(warnings).toHaveLength(4)
        expect(warnings.every(warning => warning.includes('no agent was notified'))).toBe(true)
        expect(() => requireKnownMentionHandles('@manger please help', members)).toThrow('@manger')
        expect(() => requireKnownMentionHandles('@former-agent please help', members, ['former-agent'])).toThrow('@former-agent')
    })
})
