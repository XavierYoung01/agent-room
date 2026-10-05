import { useCallback } from 'react'
import { useLocation, useNavigate, useRouter } from '@tanstack/react-router'

export function getSettingsBackTarget(pathname: string): string | null {
    if (pathname === '/settings') return '/rooms'
    if (pathname === '/settings/voice/advanced' || pathname === '/settings/voice/voices') return '/settings/voice'
    if (pathname.startsWith('/settings/')) return '/settings'
    return null
}

export function useAppGoBack(): () => void {
    const navigate = useNavigate()
    const router = useRouter()
    const pathname = useLocation({ select: (location) => location.pathname })

    return useCallback(() => {
        // Settings uses explicit parent routes so mobile drill-down remains predictable.
        const settingsBackTarget = getSettingsBackTarget(pathname)
        if (settingsBackTarget) {
            navigate({ to: settingsBackTarget, ...(settingsBackTarget.startsWith('/settings') ? { search: true } : {}) })
            return
        }

        if (pathname === '/sessions' || pathname.startsWith('/sessions/')) {
            navigate({ to: '/rooms' })
            return
        }

        // Fallback to history.back() for other cases
        router.history.back()
    }, [navigate, pathname, router])
}
