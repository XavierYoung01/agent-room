import { RoomReturnButton } from '@/components/RoomReturnButton'
import { useEffect, useRef, useState } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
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
    const closingRef=useRef(false),[closing,setClosing]=useState(false)
    const back = async () => {
        if(closingRef.current)return
        closingRef.current=true;setClosing(true)
        try {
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
        } finally {closingRef.current=false;setClosing(false)}
    }

    return (
        <Dialog.Root open onOpenChange={open=>{if(!open)void back()}}><Dialog.Portal>
            <Dialog.Overlay className="fixed inset-0 z-40 bg-black/50"/>
            <Dialog.Content aria-describedby={undefined} className="ui-form fixed inset-0 z-50 flex min-h-0 flex-col bg-[var(--app-bg)] sm:inset-4 sm:rounded-xl">
            <header className="shrink-0 border-b border-[var(--app-border)] bg-[var(--app-bg)] pt-[env(safe-area-inset-top)]">
                <div className="mx-auto flex w-full max-w-content items-center gap-2 p-3">
                    <div className="min-w-0 flex-1 font-semibold">
                        <Dialog.Title className="ui-dialog-title"><span className="block truncate lg:hidden">{mobileTitle}</span><span className="hidden lg:block">{t('settings.title')}</span></Dialog.Title>
                    </div>
                    <RoomReturnButton onClick={() => void back()} disabled={closing} />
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
            </Dialog.Content>
        </Dialog.Portal></Dialog.Root>
    )
}
