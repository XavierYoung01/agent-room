import { describe, expect, it } from 'bun:test'
import { Hono } from 'hono'
import { Store } from '../../store'
import { createModelApisRoutes, resolvePiConnection } from './modelApis'
import type { WebAppEnv } from '../middleware/auth'
import { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

function fixture() {
    const store = new Store(':memory:'), app = new Hono<WebAppEnv>()
    app.use('*', async (c, next) => { c.set('namespace', c.req.header('ns') ?? 'test'); c.set('userId', Number(c.req.header('uid') ?? '1')); return next() })
    app.route('/api', createModelApisRoutes(store))
    const request = (path = '', method = 'GET', body?: unknown, headers = {}) => app.request(`http://local/api/model-apis${path}`, {
        method, headers: { 'content-type': 'application/json', origin: 'http://local', ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    return { store, request }
}
describe('account-scoped model API library', () => {
    it('redacts credentials and preserves/removes them explicitly without changing copied Agent settings', async () => {
        const { store, request } = fixture()
        try {
            const input = { name: 'Qwen', baseUrl: 'https://example.com/v1', apiKey: 'private-test-key' }
            const created = await request('', 'POST', input)
            expect(created.status).toBe(201)
            const entry = await created.json() as any
            expect(entry).toMatchObject({ name: 'Qwen', keySaved: true })
            expect(JSON.stringify(entry)).not.toContain(input.apiKey)
            expect((await request()).headers.get('cache-control')).toBe('no-store')
            expect(await (await request()).text()).not.toContain(input.apiKey)
            const model = { model: 'qwen3.8-27b', contextWindow: 32768, maxTokens: 4096 }
            const copied = resolvePiConnection(store, 'test', 1, model, entry.id)
            expect(copied.apiKey).toBe(input.apiKey)
            expect((await request('/' + entry.id, 'PUT', { name: 'Renamed', baseUrl: input.baseUrl })).status).toBe(200)
            expect(store.modelApis.connection('test', 1, entry.id)?.apiKey).toBe(input.apiKey)
            await request('/' + entry.id, 'PUT', { name: 'Renamed', baseUrl: input.baseUrl, apiKey: '' })
            expect(store.modelApis.list('test', 1)[0].keySaved).toBe(false)
            expect((await request('/' + entry.id, 'DELETE')).status).toBe(200)
            expect(copied.apiKey).toBe(input.apiKey)
            expect(store.modelApis.list('test', 1)).toEqual([])
        } finally { store.close() }
    })
    it('rejects cross-account, namespace, origin and malformed inputs', async () => {
        const { store, request } = fixture()
        try {
            const input = { name: 'API', baseUrl: 'https://example.com/v1', apiKey: 'secret' }
            const entry = await (await request('', 'POST', input)).json() as any
            for (const headers of [{ uid: '2' }, { ns: 'other' }]) {
                expect(await (await request('', 'GET', undefined, headers)).json()).toEqual({ apis: [] })
                expect((await request('/' + entry.id, 'PUT', input, headers)).status).toBe(404)
                expect((await request('/' + entry.id, 'DELETE', undefined, headers)).status).toBe(404)
            }
            expect(() => resolvePiConnection(store, 'test', 2, {}, entry.id)).toThrow('not found')
            expect(() => resolvePiConnection(store, 'other', 1, {}, entry.id)).toThrow('not found')
            expect((await request('', 'POST', input, { origin: 'https://foreign' })).status).toBe(403)
            for (const patch of [{ baseUrl: 'file:///tmp' }, { baseUrl: 'https://user:key@example.com' }, { apiKey: 'bad\nkey' }, { name: '' }])
                expect((await request('', 'POST', { ...input, ...patch })).status).toBe(422)
        } finally { store.close() }
    })
    it('migrates a v26 database and retains saved entries across reopen', () => {
        const dir = mkdtempSync(join(tmpdir(), 'model-api-')), path = join(dir, 'test.db')
        try {
            new Store(path).close()
            const old = new Database(path); old.exec('DROP TABLE model_apis; PRAGMA user_version=26'); old.close()
            const migrated = new Store(path)
            const entry = migrated.modelApis.save('test', 1, null, { name: 'Saved', baseUrl: 'http://localhost:8000/v1', apiKey: 'saved-key' })!
            migrated.close()
            const reopened = new Store(path)
            expect(reopened.modelApis.list('test', 1)).toEqual([entry])
            expect(reopened.modelApis.connection('test', 1, entry.id)?.apiKey).toBe('saved-key')
            reopened.close()
        } finally { rmSync(dir, { recursive: true, force: true }) }
    })
})
