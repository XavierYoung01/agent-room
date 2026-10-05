import { describe, expect, test } from 'bun:test'
import { Hono } from 'hono'
import { createAuthMiddleware } from './auth'
import { createSafeAccessLogger, redactAccessLogTarget } from './accessLogger'

describe('safe HTTP access logging', () => {
    test('redacts every decoded token key without changing unrelated query segments', () => {
        const target = redactAccessLogTarget(
            'https://room.example/api/events?visibility=visible%20now&TOKEN=first&token=second&to%6Ben=third&access_token=fourth&sessionId=s-1&tokenizer=ordinary'
        )
        expect(target).toBe('/api/events?visibility=visible%20now&TOKEN=[redacted]&token=[redacted]&to%6Ben=[redacted]&access_token=[redacted]&sessionId=s-1&tokenizer=ordinary')
        for (const secret of ['first', 'second', 'third', 'fourth']) expect(target).not.toContain(secret)
    })

    test('redacts encoded bearer values, JWT values under other keys, and nested token URLs', () => {
        const header = Buffer.from(JSON.stringify({ alg: 'HS256' })).toString('base64url')
        const payload = Buffer.from(JSON.stringify({ uid: 1, exp: 2 })).toString('base64url')
        const jwt = `${header}.${payload}.signature`
        const nested = encodeURIComponent(`https://next.example/?token=${jwt}&view=ok`)
        const target = redactAccessLogTarget(`/api/events?note=keep&query=Bearer%20opaque-secret&cursor=${jwt}&redirect=${nested}`)
        expect(target).toBe('/api/events?note=keep&query=[redacted]&cursor=[redacted]&redirect=[redacted]')
        expect(target).not.toContain('opaque-secret')
        expect(target).not.toContain(jwt)
    })

    test('fails closed for an invalid URL', () => {
        expect(redactAccessLogTarget('http://[invalid?token=secret')).toBe('[invalid-request-target]')
    })

    test('keeps bearer values out of request, response, error and diagnostic output', async () => {
        const lines: string[] = []
        const app = new Hono()
        app.use('*', createSafeAccessLogger(line => lines.push(line)))
        app.use('/api/*', createAuthMiddleware(new TextEncoder().encode('test-signing-secret')))
        app.get('/api/events', c => c.text('connected'))
        app.get('/failure', () => { throw new Error('synthetic failure') })
        app.onError(() => new Response('Internal error', { status: 500 }))

        const bearer = 'fake-bearer-never-log'
        const unauthorized = await app.request(`https://room.example/api/events?token=${encodeURIComponent(bearer)}&TOKEN=another-secret&visibility=visible`)
        expect(unauthorized.status).toBe(401)
        expect(await unauthorized.text()).not.toContain(bearer)
        const failed = await app.request(`https://room.example/failure?jwt=${encodeURIComponent(bearer)}&trace=1`)
        expect(failed.status).toBe(500)
        expect(await failed.text()).not.toContain(bearer)

        expect(lines).toHaveLength(4)
        expect(lines.join('\n')).not.toContain(bearer)
        expect(lines[0]).toContain('/api/events?token=[redacted]&TOKEN=[redacted]&visibility=visible')
        expect(lines.join('\n')).not.toContain('another-secret')
        expect(lines[1]).toContain(' 401 ')
        expect(lines[2]).toContain('/failure?jwt=[redacted]&trace=1')
        expect(lines[3]).toContain(' 500 ')
    })
})
