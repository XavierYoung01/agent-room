import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { z } from 'zod'
import { ModelApiWriteSchema, PiConnectionSchema } from '@hapi/protocol/piConnection'
import type { Store } from '../../store'
import type { WebAppEnv } from '../middleware/auth'
import { sameOrigin } from './auth'
import { RoomNotFoundError } from '../../rooms/errors'

/** Resolve saved credentials server-side; callers see only redacted connection status. */
export function resolvePiConnection(store: Store, namespace: string, owner: number, raw: unknown, apiId?: unknown) {
    if (apiId === undefined) return PiConnectionSchema.parse(raw)
    const saved = store.modelApis.connection(namespace, owner, z.string().uuid().parse(apiId))
    if (!saved) throw new RoomNotFoundError('Model API not found')
    const model = z.object({ model: z.unknown(), contextWindow: z.unknown(), maxTokens: z.unknown() }).strict().parse(raw)
    return PiConnectionSchema.parse({ ...model, ...saved })
}

export function createModelApisRoutes(store: Store): Hono<WebAppEnv> {
    const app = new Hono<WebAppEnv>()
    app.use('/model-apis/*', bodyLimit({ maxSize: 16 * 1024 }))
    app.use('/model-apis/*', async (c, next) => {
        c.header('Cache-Control', 'no-store')
        if (c.req.method !== 'GET' && !sameOrigin(c)) return c.json({ error: 'Cross-origin request denied' }, 403)
        return next()
    })
    app.onError((error, c) => c.json({ error: error instanceof z.ZodError ? 'Check the API settings.' : 'Could not save the API.' }, error instanceof z.ZodError ? 422 : 500))
    app.get('/model-apis', c => c.json({ apis: store.modelApis.list(c.get('namespace'), c.get('userId')) }))
    app.post('/model-apis', async c => {
        const input = ModelApiWriteSchema.parse(await c.req.json())
        return c.json(store.modelApis.save(c.get('namespace'), c.get('userId'), null, input), 201)
    })
    app.put('/model-apis/:id', async c => {
        const id = z.string().uuid().parse(c.req.param('id'))
        const input = ModelApiWriteSchema.parse(await c.req.json())
        const result = store.modelApis.save(c.get('namespace'), c.get('userId'), id, input)
        return result ? c.json(result) : c.json({ error: 'Model API not found' }, 404)
    })
    app.delete('/model-apis/:id', c => {
        const id = z.string().uuid().parse(c.req.param('id'))
        return store.modelApis.remove(c.get('namespace'), c.get('userId'), id)
            ? c.json({ deleted: true }) : c.json({ error: 'Model API not found' }, 404)
    })
    return app
}
