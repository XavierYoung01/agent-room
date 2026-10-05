import { act, renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const routerMocks = vi.hoisted(() => ({
    navigate: vi.fn(),
    historyBack: vi.fn(),
    pathname: '/sessions',
    search: {} as unknown,
}))

vi.mock('@tanstack/react-router', () => ({
    useNavigate: () => routerMocks.navigate,
    useRouter: () => ({ history: { back: routerMocks.historyBack } }),
    useLocation: ({ select }: {
        select: (location: { pathname: string; search: unknown }) => unknown
    }) => select({ pathname: routerMocks.pathname, search: routerMocks.search }),
}))

import { getSettingsBackTarget, useAppGoBack } from './useAppGoBack'

beforeEach(() => {
    routerMocks.navigate.mockReset()
    routerMocks.historyBack.mockReset()
    routerMocks.pathname = '/sessions'
    routerMocks.search = {}
})

describe('getSettingsBackTarget', () => {
    it.each([
        ['/settings', '/rooms'],
        ['/settings/general', '/settings'],
        ['/settings/display', '/settings'],
        ['/settings/voice', '/settings'],
        ['/settings/voice/voices', '/settings/voice'],
        ['/settings/voice/advanced', '/settings/voice'],
        ['/sessions', null],
    ])('maps %s to %s', (pathname, target) => {
        expect(getSettingsBackTarget(pathname)).toBe(target)
    })
})

describe('useAppGoBack settings navigation', () => {
    it('preserves the Room return query while backing through nested Settings', () => {
        routerMocks.pathname = '/settings/voice/advanced'
        const { result } = renderHook(() => useAppGoBack())
        act(() => result.current())
        expect(routerMocks.navigate).toHaveBeenCalledWith({ to: '/settings/voice', search: true })
    })

    it('returns directly opened Settings to Rooms without a hidden return marker', () => {
        routerMocks.pathname = '/settings'
        const { result } = renderHook(() => useAppGoBack())
        act(() => result.current())
        expect(routerMocks.navigate).toHaveBeenCalledWith({ to: '/rooms' })
    })
})

describe('useAppGoBack legacy Session navigation', () => {
    it('returns stale Session paths to Rooms', () => {
        routerMocks.pathname = '/sessions/old-session/file'
        const { result } = renderHook(() => useAppGoBack())
        act(() => result.current())
        expect(routerMocks.navigate).toHaveBeenCalledWith({ to: '/rooms' })
    })
})
