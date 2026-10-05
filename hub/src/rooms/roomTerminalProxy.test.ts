import { describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../store'
import { RoomTerminalProxy, terminalBridgeAvailable, validateRoomTerminalBinding, type RoomTerminalBinding, type RoomTerminalSocketData } from './roomTerminalProxy'
import { TerminalControlLease } from './terminalControlLease'

async function waitFor(condition: () => boolean): Promise<void> {
    const until = Date.now() + 3_000
    while (!condition() && Date.now() < until) await Bun.sleep(10)
    expect(condition()).toBe(true)
}

describe('Room terminal binding', () => {
    it('fails closed when an old Web Terminal has no control bridge or an unsafe endpoint is configured', async () => {
        const root = mkdtempSync(join(tmpdir(), 'room-terminal-capability-'))
        const tokenFile = join(root, 'token')
        writeFileSync(tokenFile, 'probe-secret\n')
        try {
            const get = async (_url: string | URL | Request, init?: RequestInit) => {
                expect((init?.headers as Record<string, string>)['x-agent-room-token']).toBe('probe-secret')
                return new Response(JSON.stringify({ terminal_bridge: false }), { status: 200 })
            }
            expect(await terminalBridgeAvailable('http://127.0.0.1:8110', tokenFile, get)).toBe(false)
            expect(await terminalBridgeAvailable('http://example.com:8110', tokenFile, get)).toBe(false)
            expect(await terminalBridgeAvailable('http://127.0.0.1:8110', tokenFile,
                async () => new Response('{}', { status: 404 }))).toBe(false)
            expect(await terminalBridgeAvailable('http://127.0.0.1:8110', tokenFile,
                async () => new Response('{"terminal_bridge":true}'))).toBe(true)
        } finally { rmSync(root, { recursive: true, force: true }) }
    })
    it('forwards terminal bytes through a signed private upstream and releases the manual lease', async () => {
        const root = mkdtempSync(join(tmpdir(), 'room-terminal-proxy-'))
        const tokenFile = join(root, 'token')
        writeFileSync(tokenFile, 'probe-secret\n', { mode: 0o600 })
        const store = new Store(':memory:')
        const room = store.rooms.createRoom('default', 1, { commandId: crypto.randomUUID(), name: 'Probe', directory: '', arrangement: '' }).snapshot.room
        const member = store.rooms.addMember('default', room.id, 1, {
            commandId: crypto.randomUUID(), kind: 'worker', displayName: 'Probe', role: 'Test', provider: 'codex',
            sessionId: null, machineId: 'web-terminal:tab-aaaaaaaaaaaa', state: 'ready',
            capabilities: { message: 'inferred', interrupt: 'unavailable', resume: 'exact', takeover: 'exact' }
        }).member
        const binding: RoomTerminalBinding = { roomId: room.id, memberId: member.id, tabId: 'tab-aaaaaaaaaaaa',
            epoch: member.controlEpoch, origin: 'attached', kind: 'worker', namespace: 'default', userId: 1 }
        const upstreamFrames: Array<string | Uint8Array> = []
        let attached = true
        let occupied = true
        const upstream = Bun.serve<{ _test: true }>({ hostname: '127.0.0.1', port: 0,
            fetch(req, server) {
                expect(req.headers.get('x-agent-room-token')).toBe('probe-secret')
                if (new URL(req.url).pathname.endsWith('/control-attached')) return Response.json({ attached, occupied })
                expect(req.headers.get('x-agent-room-signature')).toMatch(/^[0-9a-f]{64}$/)
                if (server.upgrade(req, { data: { _test: true } })) return undefined as unknown as Response
                return new Response('upgrade failed', { status: 500 })
            },
            websocket: {
                open(ws) { ws.send(JSON.stringify({ type: 'ready' })); ws.send(new TextEncoder().encode('ANSI OUTPUT')) },
                message(_ws, data) { upstreamFrames.push(data) }
            }
        })
        const lease = new TerminalControlLease(store.rooms)
        let releases = 0
        const proxy = new RoomTerminalProxy(store.rooms, tokenFile, `http://127.0.0.1:${upstream.port}`, () => { releases++ }, undefined, 900)
        const browser = Bun.serve<RoomTerminalSocketData>({ hostname: '127.0.0.1', port: 0,
            async fetch(req, server) {
                const held = await lease.take(binding.tabId, undefined, { binding: { roomId: binding.roomId, memberId: binding.memberId, epoch: binding.epoch } })
                if (server.upgrade(req, { data: { _roomTerminal: true, binding, lease: held, revoked: { close: null }, releaseConfirmed: false } })) return undefined as unknown as Response
                held.release()
                return new Response('upgrade failed', { status: 500 })
            },
            websocket: {
                open(ws) { proxy.open(ws) },
                message(ws, data) { proxy.message(ws, data) },
                close(ws) { proxy.close(ws) }
            }
        })
        try {
            const frames: Array<string | ArrayBuffer> = []
            const client = new WebSocket(`ws://127.0.0.1:${browser.port}/control`)
            client.binaryType = 'arraybuffer'
            client.onmessage = event => { frames.push(event.data); if (frames.length === 2) client.send(new TextEncoder().encode('typed')) }
            await waitFor(() => frames.length === 2)
            await waitFor(() => upstreamFrames.length === 1)
            expect(frames[0]).toContain('ready')
            expect(new TextDecoder().decode(frames[1] as ArrayBuffer)).toBe('ANSI OUTPUT')
            expect(new TextDecoder().decode(upstreamFrames[0] as Uint8Array)).toBe('typed')
            client.send(JSON.stringify({ type: 'release', confirmedInputClear: true }))
            await Bun.sleep(100)
            expect(lease.isControlled(binding.tabId)).toBe(true)
            expect(releases).toBe(0)
            attached = false // An ordinary WT viewer remains, but it is not the Room PTY.
            await waitFor(() => releases === 1)
            expect(lease.isControlled(binding.tabId)).toBe(false)
            expect(occupied).toBe(true)
            attached = true
            const again = new WebSocket(`ws://127.0.0.1:${browser.port}/control`)
            await new Promise<void>(resolve => { again.onmessage = event => { if (typeof event.data === 'string' && event.data.includes('ready')) resolve() } })
            again.send(JSON.stringify({ type: 'release', confirmedInputClear: true }))
            await waitFor(() => store.rooms.terminalControlRecord(binding.tabId)?.state === 'needs_confirmation')
            expect(releases).toBe(1)
            expect((await lease.withAutomation(binding.tabId, async () => 'unsafe'))).toEqual({ done: false })
            attached = false
            expect(lease.confirmRelease(binding.tabId, { roomId: binding.roomId, memberId: binding.memberId, epoch: binding.epoch })).toBe(true)
            expect(lease.isControlled(binding.tabId)).toBe(false)
        } finally {
            browser.stop(true); upstream.stop(true); store.close(); rmSync(root, { recursive: true, force: true })
        }
    })
    it('requires current owner, active membership, exact tab, epoch and Room lifecycle', () => {
        const store = new Store(':memory:')
        const created = store.rooms.createRoom('default', 1, { commandId: crypto.randomUUID(), name: 'Control test', directory: '', arrangement: '' })
        const roomId = created.snapshot.room.id
        const member = store.rooms.addMember('default', roomId, 1, {
            commandId: crypto.randomUUID(), kind: 'worker', displayName: 'Attached', role: 'Test', provider: 'codex',
            sessionId: null, machineId: 'web-terminal:tab-aaaaaaaaaaaa', state: 'ready',
            capabilities: { message: 'inferred', interrupt: 'unavailable', resume: 'exact', takeover: 'exact' }
        }).member
        const binding = { roomId, memberId: member.id, tabId: 'tab-aaaaaaaaaaaa', epoch: member.controlEpoch,
            origin: 'attached' as const, kind: 'worker' as const, namespace: 'default', userId: 1 }
        expect(() => validateRoomTerminalBinding(store.rooms, binding)).not.toThrow()
        expect(() => validateRoomTerminalBinding(store.rooms, { ...binding, userId: 2 })).toThrow('Only the Room owner')
        expect(() => validateRoomTerminalBinding(store.rooms, { ...binding, tabId: 'tab-bbbbbbbbbbbb' })).toThrow('binding changed')
        expect(() => validateRoomTerminalBinding(store.rooms, { ...binding, epoch: member.controlEpoch + 1 })).toThrow('binding changed')
        expect(() => validateRoomTerminalBinding(store.rooms, { ...binding, authExpiresAt: Date.now() - 1 })).toThrow('expired')
        expect(() => validateRoomTerminalBinding(store.rooms, { ...binding, accountId: 'owner-account' }, () => false)).toThrow('revoked')
        store.rooms.removeMember('default', roomId, member.id, 1, { commandId: crypto.randomUUID() })
        expect(() => validateRoomTerminalBinding(store.rooms, binding)).toThrow('unavailable')
        store.close()
    })
})
