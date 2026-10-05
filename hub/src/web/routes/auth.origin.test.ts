import { describe, expect, it } from 'bun:test'
import { sameOrigin } from './auth'

function request(url: string, headers: Record<string, string>) {
    return {
        req: {
            url,
            header: (name: string) => headers[name.toLowerCase()]
        }
    }
}

describe('account login origin checks', () => {
    it('accepts the public Host header when a TLS proxy forwards to a loopback URL', () => {
        expect(sameOrigin(request('http://127.0.0.1:3006/api/auth', {
            origin: 'https://agentroom.yjwspace.win',
            host: 'agentroom.yjwspace.win'
        }))).toBe(true)
    })

    it('rejects an unrelated browser origin', () => {
        expect(sameOrigin(request('http://127.0.0.1:3006/api/auth', {
            origin: 'https://evil.example',
            host: 'agentroom.yjwspace.win'
        }))).toBe(false)
    })
})
