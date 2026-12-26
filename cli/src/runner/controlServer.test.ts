import { afterEach, describe, expect, it, vi } from 'vitest'
import { request } from 'node:http'

vi.mock('@/ui/logger', () => ({ logger: { debug: vi.fn() } }))

import { startRunnerControlServer } from './controlServer'

type Started = Awaited<ReturnType<typeof startRunnerControlServer>>

function post(server: Started, path: string, options: { token?: string | null; host?: string; body?: unknown } = {}) {
    const headers: Record<string, string> = { 'content-type': 'application/json' }
    const token = options.token === undefined ? server.token : options.token
    if (token !== null) headers.authorization = `Bearer ${token}`
    if (options.host) headers.host = options.host
    return new Promise<{ status: number; body: unknown }>((resolve, reject) => {
        const req = request({ host: '127.0.0.1', port: server.port, path, method: 'POST', headers }, (res) => {
            let text = ''
            res.on('data', chunk => { text += chunk })
            res.on('end', () => resolve({ status: res.statusCode ?? 0, body: text ? JSON.parse(text) : null }))
        })
        req.on('error', reject)
        req.end(JSON.stringify(options.body ?? {}))
    })
}

describe('runner control server authentication', () => {
    let server: Started | null = null
    const callbacks = {
        getChildren: vi.fn(() => []),
        stopSession: vi.fn(async () => 'stopped' as const),
        spawnSession: vi.fn(async () => ({ type: 'success' as const, sessionId: 'spawned' })),
        requestShutdown: vi.fn(),
        onHappySessionWebhook: vi.fn(),
        authorizeLegacySessionReport: vi.fn(async () => false)
    }

    afterEach(async () => {
        await server?.stop()
        server = null
        vi.clearAllMocks()
    })

    it('serves requests that carry the Runner token', async () => {
        server = await startRunnerControlServer(callbacks)
        expect(server.token.length).toBeGreaterThanOrEqual(43)
        expect(await post(server, '/list')).toEqual({ status: 200, body: { children: [] } })
        expect((await post(server, '/stop-session', { body: { sessionId: 's1' } })).status).toBe(200)
        expect(callbacks.stopSession).toHaveBeenCalledWith('s1')
    })

    it.each(['/list', '/stop-session', '/spawn-session', '/stop'])('rejects %s without or with a wrong token', async (path) => {
        server = await startRunnerControlServer(callbacks)
        const body = { sessionId: 's1', directory: '/tmp/anywhere' }
        expect((await post(server, path, { token: null, body })).status).toBe(401)
        expect((await post(server, path, { token: 'wrong', body })).status).toBe(401)
        await new Promise(resolve => setTimeout(resolve, 80))
        expect(callbacks.spawnSession).not.toHaveBeenCalled()
        expect(callbacks.stopSession).not.toHaveBeenCalled()
        expect(callbacks.requestShutdown).not.toHaveBeenCalled()
        expect(callbacks.getChildren).not.toHaveBeenCalled()
        expect(callbacks.authorizeLegacySessionReport).not.toHaveBeenCalled()
    })

    it('rejects a valid token sent with a non-loopback Host (DNS rebinding)', async () => {
        server = await startRunnerControlServer(callbacks)
        const result = await post(server, '/spawn-session', { host: `rebind.example:${server.port}`, body: { directory: '/tmp' } })
        expect(result.status).toBe(403)
        expect(callbacks.spawnSession).not.toHaveBeenCalled()
        expect((await post(server, '/list', { host: `localhost:${server.port}` })).status).toBe(200)
    })

    it('accepts a token-less session report only when the legacy check verifies it', async () => {
        server = await startRunnerControlServer(callbacks)
        const body = { sessionId: 'legacy', metadata: { hostPid: 42 } }

        expect((await post(server, '/session-started', { token: null, body })).status).toBe(401)
        expect(callbacks.onHappySessionWebhook).not.toHaveBeenCalled()
        expect(callbacks.authorizeLegacySessionReport).toHaveBeenCalledWith(expect.objectContaining({
            sessionId: 'legacy', metadata: { hostPid: 42 }, localPort: server.port
        }))

        callbacks.authorizeLegacySessionReport.mockResolvedValueOnce(true)
        expect(await post(server, '/session-started', { token: null, body })).toEqual({ status: 200, body: { status: 'ok' } })
        expect(callbacks.onHappySessionWebhook).toHaveBeenCalledWith('legacy', { hostPid: 42 })

        // A wrong token is never downgraded to the legacy path.
        callbacks.authorizeLegacySessionReport.mockClear()
        expect((await post(server, '/session-started', { token: 'wrong', body })).status).toBe(401)
        expect(callbacks.authorizeLegacySessionReport).not.toHaveBeenCalled()

        expect((await post(server, '/session-started', { body })).status).toBe(200)
    })

    it('fails closed for token-less reports when no legacy check is configured', async () => {
        const { authorizeLegacySessionReport: _, ...strict } = callbacks
        server = await startRunnerControlServer(strict)
        expect((await post(server, '/session-started', { token: null, body: { sessionId: 'x', metadata: {} } })).status).toBe(401)
        expect(callbacks.onHappySessionWebhook).not.toHaveBeenCalled()
    })
})
