import { describe, expect, it } from 'bun:test'
import { mentionsRoomOwner } from './rooms'

describe('owner mentions', () => {
    it('recognises @owner and @房主 in visible text', () => {
        for (const text of ['@owner please review', 'Done. @Owner', 'Question for @owner: pick one', '@房主 请确认', '@房主请看一下', '（@房主）']) {
            expect(mentionsRoomOwner(text)).toBe(true)
        }
    })

    it('ignores code, quotes, emails, packages and longer handles', () => {
        for (const text of ['`@owner` is the handle', '```\n@owner\n```', '> @owner said', 'mail a@owner.dev', 'npm @owner/pkg', '@ownership', '@owners', 'no mention here', '@manager only']) {
            expect(mentionsRoomOwner(text)).toBe(false)
        }
    })
})
