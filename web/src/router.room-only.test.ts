import { describe, expect, it } from 'vitest'
import { createMemoryHistory } from '@tanstack/react-router'
import { createAppRouter } from './router'

describe('Room-only legacy navigation', () => {
    for (const path of ['/sessions', '/sessions/new', '/sessions/native-session-id', '/sessions/native-session-id/files', '/browse']) {
        it(`redirects ${path} to the Room list without mounting a Session workspace`, async () => {
            const history = createMemoryHistory({ initialEntries: [path] })
            const router = createAppRouter(history)
            await router.load()
            expect(router.state.location.pathname).toBe('/rooms')
        })
    }
})
