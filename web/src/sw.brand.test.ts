import { afterEach, expect, it, vi } from 'vitest'

vi.mock('workbox-precaching', () => ({ precacheAndRoute: vi.fn() }))
vi.mock('workbox-routing', () => ({ registerRoute: vi.fn() }))
vi.mock('workbox-strategies', () => ({ CacheFirst: class {}, NetworkFirst: class {} }))
vi.mock('workbox-expiration', () => ({ ExpirationPlugin: class {} }))
vi.mock('./lib/sharePath', () => ({ shareTargetPathname: () => '/share' }))
vi.mock('./lib/shareTransfer', () => ({ cleanupExpiredShareTransfers: vi.fn(), ingestShareRequest: vi.fn(), putShareTransfer: vi.fn() }))

afterEach(() => {
    vi.unstubAllGlobals()
    vi.resetModules()
})

it('uses Agent Room only when a push notification has no explicit title', async () => {
    const handlers = new Map<string, Array<(event: unknown) => void>>()
    const showNotification = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal('self', {
        __WB_MANIFEST: [],
        addEventListener: (type: string, handler: (event: unknown) => void) => {
            handlers.set(type, [...(handlers.get(type) ?? []), handler])
        },
        registration: { showNotification },
        clients: { claim: vi.fn(), openWindow: vi.fn() },
        location: { origin: 'https://agentroom.example' },
        skipWaiting: vi.fn(),
    })
    await import('./sw')
    const push = handlers.get('push')?.[0]
    expect(push).toBeDefined()
    const waitUntil = vi.fn()
    push!({ data: { json: () => ({ body: 'Update' }) }, waitUntil })
    expect(showNotification).toHaveBeenLastCalledWith('Agent Room', expect.objectContaining({ body: 'Update' }))
    push!({ data: { json: () => ({ title: 'Specific update', body: 'Details' }) }, waitUntil })
    expect(showNotification).toHaveBeenLastCalledWith('Specific update', expect.objectContaining({ body: 'Details' }))
    expect(waitUntil).toHaveBeenCalledTimes(2)
})
