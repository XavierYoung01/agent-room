import { Navigate, createRootRoute, createRoute, createRouter, redirect } from '@tanstack/react-router'
import { App } from '@/App'
import { getScrollRestorationKey } from '@/lib/scrollRestorationKey'
import SettingsLayout from '@/routes/settings/layout'
import SettingsHubPage from '@/routes/settings'
import SettingsGeneralPage from '@/routes/settings/general'
import SettingsRoomPage from '@/routes/settings/room'
import SettingsModelApisPage from '@/routes/settings/model-apis'
import SettingsDisplayPage from '@/routes/settings/display'
import SettingsChatPage from '@/routes/settings/chat'
import SettingsVoicePage from '@/routes/settings/voice'
import SettingsVoiceVoicesPage from '@/routes/settings/voice-voices'
import SettingsVoiceAdvancedPage from '@/routes/settings/voice-advanced'
import SettingsAboutPage from '@/routes/settings/about'
import SettingsStoragePage from '@/routes/settings/storage'
import SettingsUsagePage from '@/routes/settings/usage'
import SharePage from '@/routes/share'
import { parseShareSearch } from '@/lib/shareTransfer'

const rootRoute = createRootRoute({
    component: App,
})

const indexRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/',
    component: () => <Navigate to="/rooms" replace />,
})

const roomsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/rooms',
    component: () => null,
})

const roomDetailRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/rooms/$roomId',
    component: () => null,
})

const sessionsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/sessions',
    beforeLoad: () => { throw redirect({ to: '/rooms', replace: true }) },
    component: () => <Navigate to="/rooms" replace />,
})

const legacySessionPathRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/sessions/$',
    beforeLoad: () => { throw redirect({ to: '/rooms', replace: true }) },
    component: () => <Navigate to="/rooms" replace />,
})

const browseRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/browse',
    beforeLoad: () => { throw redirect({ to: '/rooms', replace: true }) },
    component: () => <Navigate to="/rooms" replace />,
})

const settingsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/settings',
    validateSearch: (search: Record<string, unknown>): { returnRoom?: string } =>
        typeof search.returnRoom === 'string' && search.returnRoom.length > 0 && search.returnRoom.length <= 128
            ? { returnRoom: search.returnRoom }
            : {},
    component: SettingsLayout,
})

const settingsIndexRoute = createRoute({
    getParentRoute: () => settingsRoute,
    path: '/',
    component: SettingsHubPage,
})

const settingsGeneralRoute = createRoute({
    getParentRoute: () => settingsRoute,
    path: 'general',
    component: SettingsGeneralPage,
})

const settingsRoomRoute = createRoute({
    getParentRoute: () => settingsRoute,
    path: 'room',
    component: SettingsRoomPage,
})

const settingsModelApisRoute = createRoute({
    getParentRoute: () => settingsRoute,
    path: 'model-apis',
    component: SettingsModelApisPage,
})

const settingsDisplayRoute = createRoute({
    getParentRoute: () => settingsRoute,
    path: 'display',
    component: SettingsDisplayPage,
})

const settingsChatRoute = createRoute({
    getParentRoute: () => settingsRoute,
    path: 'chat',
    component: SettingsChatPage,
})

const settingsVoiceRoute = createRoute({
    getParentRoute: () => settingsRoute,
    path: 'voice',
    component: SettingsVoicePage,
})

const settingsVoiceVoicesRoute = createRoute({
    getParentRoute: () => settingsRoute,
    path: 'voice/voices',
    component: SettingsVoiceVoicesPage,
})

const settingsVoiceAdvancedRoute = createRoute({
    getParentRoute: () => settingsRoute,
    path: 'voice/advanced',
    component: SettingsVoiceAdvancedPage,
})

const settingsMachinesRoute = createRoute({
    getParentRoute: () => settingsRoute,
    path: 'machines',
    beforeLoad: () => { throw redirect({ to: '/settings/general', search: true }) },
})

const settingsAboutRoute = createRoute({
    getParentRoute: () => settingsRoute,
    path: 'about',
    component: SettingsAboutPage,
})

const settingsStorageRoute = createRoute({
    getParentRoute: () => settingsRoute,
    path: 'storage',
    component: SettingsStoragePage,
})

const settingsUsageRoute = createRoute({
    getParentRoute: () => settingsRoute,
    path: 'usage',
    component: SettingsUsagePage,
})

const shareRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/share',
    validateSearch: (search: Record<string, unknown>) => parseShareSearch(search),
    component: SharePage,
})

export const routeTree = rootRoute.addChildren([
    indexRoute,
    roomsRoute,
    roomDetailRoute,
    sessionsRoute,
    legacySessionPathRoute,
    browseRoute,
    settingsRoute.addChildren([
        settingsRoomRoute,
        settingsModelApisRoute,
        settingsIndexRoute,
        settingsGeneralRoute,
        settingsDisplayRoute,
        settingsChatRoute,
        settingsVoiceRoute,
        settingsVoiceVoicesRoute,
        settingsVoiceAdvancedRoute,
        settingsMachinesRoute,
        settingsStorageRoute,
        settingsUsageRoute,
        settingsAboutRoute,
    ]),
    shareRoute,
])

type RouterHistory = Parameters<typeof createRouter>[0]['history']

export function createAppRouter(history?: RouterHistory) {
    return createRouter({
        routeTree,
        history,
        scrollRestoration: true,
        getScrollRestorationKey,
    })
}

export type AppRouter = ReturnType<typeof createAppRouter>

declare module '@tanstack/react-router' {
    interface Register {
        router: AppRouter
    }
}
