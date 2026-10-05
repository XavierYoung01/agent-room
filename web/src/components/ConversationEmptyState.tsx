import { useTranslation } from '@/lib/use-translation'

export function ConversationEmptyState({ loaded = true }: { loaded?: boolean }) {
    const { t } = useTranslation()
    return <p role="status" className="py-8 text-center text-sm text-[var(--app-hint)]">
        {loaded ? t('chat.noConversation') : t('misc.loadingMessages')}
    </p>
}
