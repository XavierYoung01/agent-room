import { describe, expect, it, vi } from 'vitest'
import { createServer, connect } from 'node:net'
import {
    authorizeLegacySessionReport,
    createRunnerControlToken,
    findLoopbackPeerPid,
    hasRunnerControlToken,
    isRunnerControlHost,
    parseLoopbackPeerPid
} from './controlAuth'

describe('runner control token and host checks', () => {
    it('accepts only the exact bearer token', () => {
        const token = createRunnerControlToken()
        expect(token.length).toBeGreaterThanOrEqual(43)
        expect(createRunnerControlToken()).not.toBe(token)
        expect(hasRunnerControlToken(`Bearer ${token}`, token)).toBe(true)
        expect(hasRunnerControlToken(undefined, token)).toBe(false)
        expect(hasRunnerControlToken(`Bearer ${token}x`, token)).toBe(false)
        expect(hasRunnerControlToken(token, token)).toBe(false)
        expect(hasRunnerControlToken('Bearer ', '')).toBe(false)
    })

    it('accepts only loopback names for the bound port', () => {
        expect(isRunnerControlHost('127.0.0.1:4100', 4100)).toBe(true)
        expect(isRunnerControlHost('LOCALHOST:4100', 4100)).toBe(true)
        expect(isRunnerControlHost('127.0.0.1:4101', 4100)).toBe(false)
        expect(isRunnerControlHost('attacker.example:4100', 4100)).toBe(false)
        expect(isRunnerControlHost(undefined, 4100)).toBe(false)
    })
})

describe('loopback peer lookup', () => {
    it('finds only the process owning the client endpoint', () => {
        const output = 'p100\nf13\nn127.0.0.1:5000->127.0.0.1:6000\np200\nf9\nn127.0.0.1:6000->127.0.0.1:5000\n'
        expect(parseLoopbackPeerPid(output, 5000, 6000)).toBe(100)
        expect(parseLoopbackPeerPid(output, 5001, 6000)).toBeNull()
        expect(parseLoopbackPeerPid(`${output}p300\nn127.0.0.1:5000->127.0.0.1:6000\n`, 5000, 6000)).toBeNull()
    })

    it.skipIf(process.platform === 'win32')('reports this process as the owner of its own loopback client socket', async () => {
        const server = createServer()
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
        const serverPort = (server.address() as { port: number }).port
        const accepted = new Promise<{ remotePort: number }>(resolve => server.once('connection', socket => resolve({ remotePort: socket.remotePort! })))
        const client = connect(serverPort, '127.0.0.1')
        try {
            const { remotePort } = await accepted
            expect(await findLoopbackPeerPid(remotePort, serverPort)).toBe(process.pid)
        } finally {
            client.destroy()
            await new Promise(resolve => server.close(resolve))
        }
    })
})

describe('legacy token-less session reports', () => {
    const report = { metadata: { hostPid: 42 }, remotePort: 5000, localPort: 6000 }
    const reporters = new Map([[42, 'Wed Oct 21 10:00:00 2026']])

    it('accepts a recorded earlier-generation wrapper reporting as itself', async () => {
        const peerPid = vi.fn(async () => 42)
        await expect(authorizeLegacySessionReport(report, reporters, {
            startMarker: () => 'Wed Oct 21 10:00:00 2026', peerPid
        })).resolves.toBe(true)
        expect(peerPid).toHaveBeenCalledWith(5000, 6000)
    })

    const recorded = 'Wed Oct 21 10:00:00 2026'
    const cases: Array<[string, typeof report | { metadata: unknown; remotePort: number; localPort: number }, string | null, number | null]> = [
        ['an unrecorded PID', { ...report, metadata: { hostPid: 43 } }, recorded, 43],
        ['a reused PID', report, 'Thu Oct 22 09:00:00 2026', 42],
        ['an unprobeable PID', report, null, 42],
        ['another process claiming the PID', report, recorded, 77],
        ['an unknown peer', report, recorded, null],
        ['missing metadata', { ...report, metadata: null }, recorded, 42],
    ]
    it.each(cases)('rejects %s', async (_name, input, marker, peer) => {
        await expect(authorizeLegacySessionReport(input, reporters, {
            startMarker: () => marker, peerPid: async () => peer
        })).resolves.toBe(false)
    })
})
