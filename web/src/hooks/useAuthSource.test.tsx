import { renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useAuthSource } from './useAuthSource'

afterEach(() => { localStorage.clear(); window.history.replaceState({}, '', '/'); vi.unstubAllGlobals() })
describe('Room website login source', () => {
    it.each(['offline', '503', 'unconfigured'])('keeps account login when discovery is %s', failure => {
        const fetcher = vi.fn(() => failure === 'offline' ? Promise.reject(Error('offline'))
            : Promise.resolve({ ok: failure !== '503', json: async () => ({ accountCenter: false }) }))
        vi.stubGlobal('fetch', fetcher)
        const { result } = renderHook(() => useAuthSource())
        expect(result.current.authSource).toEqual({ type: 'accountSession' })
        expect(fetcher).not.toHaveBeenCalled()
    })
    it('ignores old URL/local tokens, Telegram hints and a cached foreign Hub', () => {
        window.history.replaceState({}, '', '/?token=old-private-token&hub=https://other.example&initData=old')
        localStorage.setItem('hapi_access_token::' + window.location.origin, 'old-private-token')
        localStorage.setItem('hapi_hub_url', 'https://other.example')
        const { result, rerender } = renderHook(() => useAuthSource())
        const source = result.current.authSource
        expect(source).toEqual({ type: 'accountSession' })
        rerender(); expect(result.current.authSource).toBe(source)
    })
})
