import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseRoomAgentOptions, runRoomAgent } from './roomAgent'

const dirs: string[] = []
afterEach(() => {
    vi.unstubAllEnvs()
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('room-agent command', () => {
    it('parses the room identity and post text', () => {
        expect(parseRoomAgentOptions(['post', '--room', 'room-1', '--member', 'member-1', '--text', 'Hello room'])).toMatchObject({
            action: 'post', roomId: 'room-1', memberId: 'member-1', text: 'Hello room'
        })
    })

    it('accepts an explicit UUID or room sequence for replies, and never guesses auto', () => {
        const base = ['post', '--room', 'room-1', '--member', 'member-1', '--text', 'Reviewed']
        const id = '11111111-1111-4111-8111-111111111111'
        for (const reference of [id, '#912', '912']) {
            expect(parseRoomAgentOptions([...base, '--reply-to', reference]).replyToEventId).toBe(reference)
        }
        for (const reference of ['auto', '#0', '-1', '#999999999999999999999999', 'unknown']) {
            expect(() => parseRoomAgentOptions([...base, '--reply-to', reference])).toThrow('--reply-to')
        }
        expect(() => parseRoomAgentOptions([...base, '--reply-to'])).toThrow('--reply-to')
        expect(() => parseRoomAgentOptions([...base, '--reply-to', id, '--reply-to', '#913'])).toThrow('exactly one')
        expect(() => parseRoomAgentOptions(['read', '--room', 'room-1', '--member', 'member-1', '--reply-to', id])).toThrow('only valid for post')
    })

    it('defaults to unread and keeps explicit history separate', () => {
        const base = ['read', '--room', 'room-1', '--member', 'member-1']
        expect(parseRoomAgentOptions(base).afterSeq).toBeUndefined()
        expect(parseRoomAgentOptions([...base, '--all']).afterSeq).toBe(0)
        expect(parseRoomAgentOptions([...base, '--after', '9']).afterSeq).toBe(9)
        expect(() => parseRoomAgentOptions([...base, '--all', '--after', '9'])).toThrow()
    })

    it('reads the local bridge token without putting it in the URL or body', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'room-agent-cli-'))
        dirs.push(dir)
        const tokenFile = join(dir, 'token')
        writeFileSync(tokenFile, 'local-secret\n')
        vi.stubEnv('AGENT_ROOM_INTEGRATION_TOKEN_FILE', tokenFile)
        vi.stubEnv('AGENT_ROOM_API_URL', 'http://127.0.0.1:3006')
        const requests: Array<{ url: string; init?: RequestInit }> = []
        const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
            requests.push({ url: String(url), init })
            return new Response(JSON.stringify({ ok: true }))
        }) as typeof fetch
        await runRoomAgent(['post', '--room', 'room-1', '--member', 'member-1', '--text', 'Hello', '--reply-to', '#912'], fetcher)
        expect(requests[0]?.url).not.toContain('local-secret')
        expect(String(requests[0]?.init?.body)).not.toContain('local-secret')
        expect(new Headers(requests[0]?.init?.headers).get('x-agent-room-token')).toBe('local-secret')
        expect(JSON.parse(String(requests[0]?.init?.body)).replyToEventId).toBe('#912')
    })

    it('sends default reads without a cursor and explicit history reads with one', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'room-agent-cli-'))
        dirs.push(dir)
        const tokenFile = join(dir, 'token')
        writeFileSync(tokenFile, 'local-secret\n')
        vi.stubEnv('AGENT_ROOM_INTEGRATION_TOKEN_FILE', tokenFile)
        const urls: string[] = []
        const fetcher = (async (url: string | URL | Request) => {
            urls.push(String(url))
            return new Response(JSON.stringify({ events: [], nextAfterSeq: 0, hasMore: false }))
        }) as typeof fetch
        const base = ['read', '--room', 'room-1', '--member', 'member-1']
        await runRoomAgent(base, fetcher)
        await runRoomAgent([...base, '--all'], fetcher)
        expect(new URL(urls[0]!).searchParams.has('afterSeq')).toBe(false)
        expect(new URL(urls[1]!).searchParams.get('afterSeq')).toBe('0')
    })

    it('looks up a posted image through the local authenticated bridge', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'room-agent-image-cli-'))
        dirs.push(dir)
        const tokenFile = join(dir, 'token')
        writeFileSync(tokenFile, 'local-secret\n')
        vi.stubEnv('AGENT_ROOM_INTEGRATION_TOKEN_FILE', tokenFile)
        const imageId = '11111111-1111-4111-8111-111111111111'
        const urls: string[] = []
        const fetcher = (async (url: string | URL | Request) => {
            urls.push(String(url))
            return new Response(JSON.stringify({ image: { sha256: 'a'.repeat(64) }, path: '/tmp/verified.png' }))
        }) as typeof fetch
        await runRoomAgent(['image-path', '--room', 'room-1', '--member', 'member-1', '--image', imageId], fetcher)
        expect(new URL(urls[0]!).pathname).toMatch(/\/image-path$/)
        expect(new URL(urls[0]!).searchParams.get('imageId')).toBe(imageId)
        expect(() => parseRoomAgentOptions(['image-path', '--room', 'room-1', '--member', 'member-1', '--image', '../unsafe'])).toThrow()
    })

    it('fails closed if a staging agent targets production or a token outside its root', async () => {
        const root = mkdtempSync(join(tmpdir(), 'room-agent-stage-'))
        const outside = mkdtempSync(join(tmpdir(), 'room-agent-outside-'))
        dirs.push(root, outside)
        const token = join(root, 'token')
        writeFileSync(token, 'stage-secret\n')
        vi.stubEnv('AGENT_ROOM_STAGING_ROOT', root)
        vi.stubEnv('AGENT_ROOM_INTEGRATION_TOKEN_FILE', token)
        vi.stubEnv('AGENT_ROOM_API_URL', 'http://127.0.0.1:3006')
        const requests: string[] = []
        const fetcher = (async (url: string | URL | Request) => {
            requests.push(String(url))
            return new Response(JSON.stringify({ ok: true }))
        }) as typeof fetch
        const command = ['members', '--room', 'room-1', '--member', 'member-1']
        await expect(runRoomAgent(command, fetcher)).rejects.toThrow('production Hub endpoint')
        vi.stubEnv('AGENT_ROOM_API_URL', 'http://127.0.0.1:53087')
        vi.stubEnv('AGENT_ROOM_INTEGRATION_TOKEN_FILE', join(outside, 'token'))
        writeFileSync(join(outside, 'token'), 'outside-secret\n')
        await expect(runRoomAgent(command, fetcher)).rejects.toThrow('inside the staging root')
        symlinkSync(join(outside, 'token'), join(root, 'escaped-token'))
        vi.stubEnv('AGENT_ROOM_INTEGRATION_TOKEN_FILE', join(root, 'escaped-token'))
        await expect(runRoomAgent(command, fetcher)).rejects.toThrow('inside the staging root')
        vi.stubEnv('AGENT_ROOM_INTEGRATION_TOKEN_FILE', token)
        await runRoomAgent(command, fetcher)
        expect(requests).toEqual(['http://127.0.0.1:53087/api/internal/agent-room/member-tools/members?roomId=room-1&memberId=member-1'])
    })
})
