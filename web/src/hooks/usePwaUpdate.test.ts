import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
    PWA_UPDATE_CHECK_INTERVAL_MS,
    PWA_UPDATE_RELOAD_FALLBACK_MS,
    requestPwaUpdateReload,
    setupRegistrationUpdateChecks,
    usePwaUpdate,
} from '@/hooks/usePwaUpdate'

function makeWorkers() {
    const active = Object.assign(new EventTarget(), { postMessage: vi.fn(), state: 'activated' })
    const waiting = Object.assign(new EventTarget(), { postMessage: vi.fn(), state: 'installed' })
    const registration = Object.assign(new EventTarget(), {
        active, installing: null, waiting, update: vi.fn().mockResolvedValue(undefined),
    })
    const container = Object.assign(new EventTarget(), {
        controller: active, register: vi.fn().mockResolvedValue(registration),
    })
    Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: container })
    return {
        active, waiting,
        registration: registration as unknown as ServiceWorkerRegistration,
        container: container as unknown as ServiceWorkerContainer,
    }
}

afterEach(() => {
    document.head.querySelectorAll('[data-pwa-test]').forEach(node => node.remove())
    vi.useRealTimers()
    vi.unstubAllGlobals()
})

describe('service worker updates', () => {
    it('checks when the page returns from suspension and stops checking on cleanup', () => {
        vi.useFakeTimers()
        const { registration } = makeWorkers()
        const cleanup = setupRegistrationUpdateChecks(registration)
        window.dispatchEvent(new Event('pageshow'))
        vi.advanceTimersByTime(PWA_UPDATE_CHECK_INTERVAL_MS)
        expect(registration.update).toHaveBeenCalledTimes(2)
        cleanup()
        window.dispatchEvent(new Event('pageshow'))
        vi.advanceTimersByTime(PWA_UPDATE_CHECK_INTERVAL_MS)
        expect(registration.update).toHaveBeenCalledTimes(2)
    })

    it('waits for the requested worker before reloading, even when another worker is controlling', async () => {
        const { registration, waiting, container } = makeWorkers()
        const reload = vi.fn()
        const result = requestPwaUpdateReload(registration, container, reload)
        expect(waiting.postMessage).toHaveBeenCalledExactlyOnceWith({ type: 'SKIP_WAITING' })
        container.dispatchEvent(new Event('controllerchange'))
        expect(reload).not.toHaveBeenCalled()
        Object.assign(container, { controller: waiting })
        container.dispatchEvent(new Event('controllerchange'))
        await expect(result).resolves.toBe(true)
        expect(reload).toHaveBeenCalledOnce()
    })

    it('does not reload the old shell when mobile activation is delayed', async () => {
        vi.useFakeTimers()
        const { registration, container } = makeWorkers()
        const reload = vi.fn()
        const result = requestPwaUpdateReload(registration, container, reload)
        await vi.advanceTimersByTimeAsync(PWA_UPDATE_RELOAD_FALLBACK_MS)
        await expect(result).resolves.toBe(false)
        expect(reload).not.toHaveBeenCalled()
    })

    it('shows a prompt for an installed update and clears the prompt after activation', async () => {
        const { registration, container } = makeWorkers()
        const { result } = renderHook(() => usePwaUpdate())
        await waitFor(() => expect(result.current.needRefresh).toBe(true))
        act(() => {
            Object.assign(registration, { waiting: null })
            container.dispatchEvent(new Event('controllerchange'))
        })
        expect(result.current.needRefresh).toBe(false)
    })

    it('does not show a prompt on a first install', async () => {
        const { registration, container } = makeWorkers()
        Object.assign(registration, { active: null })
        Object.assign(container, { controller: null })
        const { result } = renderHook(() => usePwaUpdate())
        await act(async () => {})
        expect(result.current.needRefresh).toBe(false)
    })

    it('activates a matching worker quietly when the login page already loaded the new app assets', async () => {
        const { waiting } = makeWorkers()
        const port = { onmessage: vi.fn(), close: vi.fn() }
        vi.stubGlobal('MessageChannel', class { port1 = port; port2 = { close: vi.fn() } })
        const script = document.createElement('script')
        script.type = 'module'
        script.src = '/assets/index-current.js'
        script.dataset.pwaTest = '1'
        document.head.append(script)
        waiting.postMessage.mockImplementation(message => {
            if (message.type === 'CHECK_PAGE_ASSETS') port.onmessage({ data: { matches: true } })
        })
        const { result } = renderHook(() => usePwaUpdate())
        await waitFor(() => expect(waiting.postMessage).toHaveBeenCalledWith({ type: 'SKIP_WAITING' }))
        expect(result.current.needRefresh).toBe(false)
    })
})
