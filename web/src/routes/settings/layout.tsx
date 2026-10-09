import { RoomReturnButton } from '@/components/RoomReturnButton'
import { useEffect } from 'react'
import { Outlet, useLocation, useNavigate } from '@tanstack/react-router'
import { useTranslation } from '@/lib/use-translation'
import { useAppContext } from '@/lib/app-context'
import { SettingsNav } from '@/components/settings/SettingsNav'
import { getSettingsCategory } from './categories'

export default function SettingsLayout() {
    const { t } = useTranslation()
    const { api } = useAppContext()
    const navigate = useNavigate()
    const pathname = useLocation({ select: (location) => location.pathname })
    const search = useLocation({ select: (location) => location.search })
    const returnRoom = typeof search === 'object' && search !== null && 'returnRoom' in search && typeof search.returnRoom === 'string'
        ? search.returnRoom : null
    useEffect(() => {
        // Old releases stored this across unrelated visits to Settings.
        try { sessionStorage.removeItem('agent-room:return-room') } catch { /* Storage may be unavailable. */ }
    }, [])
    const category = getSettingsCategory(pathname)
    const mobileTitleKey = pathname === '/settings/voice/voices'
        ? 'settings.voice.voice'
        : pathname === '/settings/voice/advanced'
            ? 'settings.voice.advanced.title'
            : category?.titleKey ?? 'settings.title'
    const mobileTitle = t(mobileTitleKey)
    const back = async () => {
        if (!returnRoom) { await navigate({to:'/rooms',replace:true}); return }
        try {
            const { rooms, deletedRooms } = await api.getRooms()
            if ([...rooms, ...deletedRooms].some(room => room.id === returnRoom)) {
                await navigate({ to: '/rooms/$roomId', params: { roomId: returnRoom }, replace: true })
                return
            }
        } catch {
            // A failed or unauthorized Room lookup must not navigate to that Room.
        }
        await navigate({ to: '/rooms', replace: true })
    }

    return (
        <div className="ui-form flex h-full min-h-0 flex-col bg-[var(--app-bg)]">
            <header className="shrink-0 border-b border-[var(--app-border)] bg-[var(--app-bg)] pt-[env(safe-area-inset-top)]">
                <div className="mx-auto flex w-full max-w-content items-center gap-2 p-3">
                    <div className="min-w-0 flex-1 font-semibold">
                        <h1 className="ui-dialog-title truncate lg:hidden">{mobileTitle}</h1>
                        <h1 className="ui-dialog-title hidden lg:block">{t('settings.title')}</h1>
                    </div>
                    <RoomReturnButton onClick={() => void back()} />
                </div>
            </header>

            <div className="min-h-0 flex-1">
                <div className="mx-auto flex h-full w-full max-w-content min-h-0">
                    <aside className="hidden w-56 shrink-0 border-r border-[var(--app-border)] lg:block">
                        <SettingsNav activeId={category?.id ?? 'display'} />
                    </aside>
                    <main className="app-scroll-y min-w-0 flex-1 lg:[scrollbar-gutter:stable_both-edges]">
                        <Outlet />
                    </main>
                </div>
            </div>
        </div>
    )
}
