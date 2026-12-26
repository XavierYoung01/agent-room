import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// Mock the network layer so we can drive token refreshes deterministically.
// The real ApiClient reads the live token via `getToken`, so the mock records the
// constructor options (including onUnauthorized) and hands out incrementing tokens.
const h = vi.hoisted(() => {
    let idSeq = 0
    let authCount = 0
    let logoutShouldFail = false
    let authFailure: unknown = null
    class MockApiClient {
        token: string
        options: { getToken?: () => string | null; onUnauthorized?: () => unknown; baseUrl?: string } | undefined
        readonly id: number
        constructor(token: string, options?: MockApiClient['options']) {
            this.token = token
            this.options = options
            this.id = ++idSeq
        }
        async authenticate(): Promise<{ token: string; user: { id: string } }> {
            if (authFailure) throw authFailure
            authCount += 1
            return { token: `token-${authCount}`, user: { id: 'u1' } }
        }
        async logoutAccount(): Promise<void> {
            if (logoutShouldFail) throw new Error('network failure')
        }
    }
    class MockApiError extends Error {
        status: number
        code?: string
        constructor(message: string, status = 401, code?: string) {
            super(message)
            this.status = status
            this.code = code
        }
    }
    return { MockApiClient, MockApiError, reset: () => { idSeq = 0; authCount = 0; logoutShouldFail = false; authFailure = null }, setLogoutFailure: (value: boolean) => { logoutShouldFail = value }, setAuthFailure: (value: unknown) => { authFailure = value } }
})

vi.mock('@/api/client', () => ({ ApiClient: h.MockApiClient, ApiError: h.MockApiError }))

// Imported after the mock is registered (vi.mock is hoisted).
import { useAuth } from '@/hooks/useAuth'

beforeEach(() => h.reset())

type ApiWithOptions = {
    id: number
    options?: { getToken?: () => string | null; onUnauthorized?: () => unknown }
}

describe('useAuth — api identity stability across token refresh (issue #927)', () => {
    it('keeps the same ApiClient instance when the token refreshes', async () => {
        // Stable authSource reference, exactly like the real caller (useAuthSource holds it in
        // useState). This isolates the bug under test: a *token* refresh, not a source change.
        const authSource = { type: 'accessToken' as const, token: 'seed' }
        const { result } = renderHook(() => useAuth(authSource, 'http://hub.test'))

        // Initial authenticate resolves and sets the first token.
        await waitFor(() => expect(result.current.api).not.toBeNull())
        const api1 = result.current.api as unknown as ApiWithOptions
        const token1 = result.current.token
        expect(token1).toBe('token-1')

        // Drive the exact real-world trigger: a 401 invokes onUnauthorized,
        // which force-refreshes the token (this is what the flaky remote network does).
        await act(async () => {
            await api1.options?.onUnauthorized?.()
        })

        // The token did advance...
        expect(result.current.token).toBe('token-2')
        expect(result.current.token).not.toBe(token1)

        // ...but recreating the client was unnecessary: the OLD instance already serves
        // the fresh token via getToken, so nothing downstream needed a new `api` reference.
        expect(api1.options?.getToken?.()).toBe(result.current.token)

        // DESIRED: `api` stays referentially stable across a refresh, so effects keyed on
        // `api` (VoiceBackendSession `[props.api]`, GeneratedImageCard `[ctx.api, ...]`) do
        // NOT re-run / remount. On current code `api` is rebuilt because `token` is a useMemo
        // dep, which drives the Voice-remount spam + per-image refetch storm. This fails today.
        expect(result.current.api).toBe(api1 as unknown as typeof result.current.api)
    })
})

describe('useAuth account logout', () => {
    it('keeps the user signed in if logout fails, then clears local auth only after success', async () => {
        const authSource = { type: 'accountSession' as const }
        const { result } = renderHook(() => useAuth(authSource, 'http://hub.test'))
        await waitFor(() => expect(result.current.token).toBe('token-1'))

        h.setLogoutFailure(true)
        await act(async () => {
            await expect(result.current.logoutAccount()).rejects.toThrow('network failure')
        })
        expect(result.current.token).toBe('token-1')
        expect(result.current.needsAccountLogin).toBe(false)

        h.setLogoutFailure(false)
        await act(async () => { await result.current.logoutAccount() })
        expect(result.current.token).toBeNull()
        expect(result.current.needsAccountLogin).toBe(true)
    })

    it('clears another tab when the shared logout event arrives', async () => {
        const authSource = { type: 'accountSession' as const }
        const { result } = renderHook(() => useAuth(authSource, 'http://hub.test'))
        await waitFor(() => expect(result.current.token).toBe('token-1'))
        act(() => {
            window.dispatchEvent(new StorageEvent('storage', { key: 'agent_room_account_logout', newValue: 'logout' }))
        })
        expect(result.current.token).toBeNull()
        expect(result.current.needsAccountLogin).toBe(true)
    })
})

describe('useAuth account login errors', () => {
    it('shows web access recovery immediately when a cached page cannot refresh its session', async () => {
        h.setAuthFailure(new h.MockApiError('access redirect', 0, 'web_access_required'))
        const { result } = renderHook(() => useAuth({ type: 'accountSession' }, 'https://room.example'))
        await waitFor(() => expect(result.current.needsAccountLogin).toBe(true))
        expect(result.current.error).toBe('account_access_required')
    })

    it.each([
        [new h.MockApiError('access redirect', 0, 'web_access_required'), 'account_access_required'],
        [new h.MockApiError('invalid', 401), 'account_invalid'],
        [new h.MockApiError('rate limit', 429), 'account_rate_limited'],
        [new TypeError('Failed to fetch'), 'account_connection_failed']
    ])('keeps %s distinct from account credentials', async (failure, expected) => {
        const { result } = renderHook(() => useAuth(null, 'https://room.example'))
        h.setAuthFailure(failure)
        await act(async () => {
            await expect(result.current.loginWithAccount('owner', 'fixture')).rejects.toBe(failure)
        })
        expect(result.current.error).toBe(expected)
    })
})
