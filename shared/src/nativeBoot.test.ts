import { describe, expect, it } from 'bun:test'
import { hasStableNativeBootChange, parseStableNativeBootIdentity } from './nativeBoot'

const first = '11111111-1111-4111-8111-111111111111'
const second = '22222222-2222-4222-8222-222222222222'

describe('stable native boot evidence', () => {
    it.each(['darwin', 'linux'] as const)('recognizes a different %s kernel boot UUID', platform => {
        expect(parseStableNativeBootIdentity(`${platform}:${first}`)).toEqual({ platform, uuid: first })
        expect(hasStableNativeBootChange(`${platform}:${first}`, `${platform}:${second}`)).toBe(true)
        expect(hasStableNativeBootChange(`${platform}:${first}`, `${platform}:${first}`)).toBe(false)
    })

    it.each([
        ['darwin:1793485700:100001', 'darwin:1793485700:152001'],
        ['darwin:1793485700:100001', `darwin:${second}`],
        [`darwin:${first}`, 'darwin:1793485700:152001'],
        [`darwin:${first}`, `linux:${second}`],
        [`linux:${first}`, `darwin:${second}`],
        [null, `darwin:${second}`],
        [`linux:${first}`, `linux:${'a'.repeat(36)}`],
        [`darwin:${first}`, 'darwin:00000000-0000-0000-0000-000000000000'],
        [`darwin:${first}`, `darwin:${second}\n`],
    ])('rejects unknown, legacy, or incompatible identities (%s -> %s)', (before, after) => {
        expect(hasStableNativeBootChange(before, after)).toBe(false)
    })
})
