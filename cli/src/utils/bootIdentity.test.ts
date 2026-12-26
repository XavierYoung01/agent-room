import { describe, expect, it } from 'bun:test'
import { readBootIdentity } from './bootIdentity'

const uuid = 'a1b2c3d4-1111-4111-8111-111111111111'

describe('kernel boot identity', () => {
    it('uses the macOS boot session UUID, independent of mutable boot timestamps', () => {
        const keys: string[] = []
        const reader = {
            platform: 'darwin' as const,
            sysctl: (key: string) => { keys.push(key); return uuid.toUpperCase() + '\n' },
            readFile: () => { throw new Error('macOS must not read Linux boot data') }
        }
        expect(readBootIdentity(reader)).toBe(`darwin:${uuid}`)
        expect(readBootIdentity(reader)).toBe(`darwin:${uuid}`)
        expect(keys).toEqual(['kern.bootsessionuuid', 'kern.bootsessionuuid'])
    })

    it.each(['failure', 'malformed'] as const)('disables automatic boot proof on macOS %s without a boottime fallback', outcome => {
        const keys: string[] = []
        expect(readBootIdentity({
            platform: 'darwin',
            sysctl: key => {
                keys.push(key)
                if (outcome === 'failure') throw new Error('unavailable')
                return '{ sec = 1793485700, usec = 152001 }'
            },
            readFile: () => { throw new Error('unexpected fallback') }
        })).toBeNull()
        expect(keys).toEqual(['kern.bootsessionuuid'])
    })

    it('preserves the Linux kernel boot UUID and validates its canonical UUID structure', () => {
        const paths: string[] = []
        expect(readBootIdentity({ platform: 'linux',
            sysctl: () => { throw new Error('unexpected sysctl') },
            readFile: path => { paths.push(path); return uuid + '\n' }
        })).toBe(`linux:${uuid}`)
        expect(paths).toEqual(['/proc/sys/kernel/random/boot_id'])
        expect(readBootIdentity({ platform: 'linux', sysctl: () => '', readFile: () => 'a'.repeat(36) })).toBeNull()
    })

    it('keeps unsupported operating systems unknown', () => {
        expect(readBootIdentity({ platform: 'win32',
            sysctl: () => { throw new Error('unexpected sysctl') },
            readFile: () => { throw new Error('unexpected file read') }
        })).toBeNull()
    })
})
