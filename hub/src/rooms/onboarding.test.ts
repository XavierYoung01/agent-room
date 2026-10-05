import { describe, expect, it } from 'bun:test'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { RoomMember, RoomSnapshot } from '@hapi/protocol/rooms'
import { buildRoomOnboardingMessage } from './onboarding'

describe('room agent onboarding', () => {
    it('gives the added agent a visible mention, room identity, handbook, and public reply command', () => {
        const member = { id: 'member-id', displayName: 'Research Agent' } as RoomMember
        const snapshot = { room: { id: 'room-id', name: 'Research room' } } as RoomSnapshot
        const message = buildRoomOnboardingMessage(snapshot, member)
        expect(message).toContain('@research-agent')
        expect(message).toContain('This durable chat is the public record')
        expect(message).toContain('room-agent read --room room-id --member member-id')
        expect(message).toContain('room-agent post --room room-id --member member-id')
        expect(message).toContain("--reply-to '#SEQ'")
        expect(message).toContain('most recent delivery')
        expect(message).toContain('post a short introduction')
    })

    it('uses the isolated executable and explicit bridge values in staging', () => {
        const previous = Object.fromEntries(['AGENT_ROOM_STAGING_ROOT', 'AGENT_ROOM_HAPI_BIN',
            'AGENT_ROOM_API_URL', 'AGENT_ROOM_INTEGRATION_TOKEN_FILE'].map(key => [key, process.env[key]]))
        const root = join(tmpdir(), "agent room stage's root")
        process.env.AGENT_ROOM_STAGING_ROOT = root
        process.env.AGENT_ROOM_HAPI_BIN = join(root, 'packages/hapi')
        process.env.AGENT_ROOM_API_URL = 'http://127.0.0.1:53087'
        process.env.AGENT_ROOM_INTEGRATION_TOKEN_FILE = join(root, 'token')
        try {
            const member = { id: 'member-id', displayName: 'Research Agent' } as RoomMember
            const snapshot = { room: { id: 'room-id', name: 'Research room' } } as RoomSnapshot
            const message = buildRoomOnboardingMessage(snapshot, member)
            expect(message).toContain("AGENT_ROOM_API_URL='http://127.0.0.1:53087'")
            expect(message).toContain("AGENT_ROOM_INTEGRATION_TOKEN_FILE='")
            expect(message).toContain("packages/hapi' room-agent read")
            expect(message).not.toContain('AgentRoom/current/hapi')
            process.env.AGENT_ROOM_API_URL = 'http://127.0.0.1:3006'
            expect(() => buildRoomOnboardingMessage(snapshot, member)).toThrow('non-production loopback port')
        } finally {
            for (const [key, value] of Object.entries(previous)) {
                if (value === undefined) delete process.env[key]
                else process.env[key] = value
            }
        }
    })
})
