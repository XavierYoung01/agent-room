import { useEffect, useRef, useState } from 'react'
import { Spinner } from '@/components/Spinner'
import { useTranslation } from '@/lib/use-translation'

/** Keep cached messages visible; only prolonged background sync gets a badge. */
export function ConversationLoadingStatus({ syncing, loaded, loadingMore, pullState }: {
    syncing: boolean; loaded: boolean; loadingMore: boolean; pullState: 'idle' | 'pulling' | 'ready'
}) {
    const { t } = useTranslation()
    const [slow, setSlow] = useState(false)
    const [startedEmpty, setStartedEmpty] = useState(syncing && !loaded)
    const [historyVisible, setHistoryVisible] = useState(loadingMore)
    const historyStartedAt = useRef(0)
    useEffect(() => {
        if (loadingMore) {
            historyStartedAt.current = Date.now()
            setHistoryVisible(true)
            return
        }
        // Bridge adjacent page requests and allow a fast request to be seen.
        // Network, retry and scroll restoration are owned by the caller.
        const timer = setTimeout(() => setHistoryVisible(false), Math.max(180, 450 - (Date.now() - historyStartedAt.current)))
        return () => clearTimeout(timer)
    }, [loadingMore])
    useEffect(() => {
        if (!syncing) setStartedEmpty(false)
        else if (!loaded) setStartedEmpty(true)
    }, [syncing, loaded])
    useEffect(() => {
        setSlow(false)
        if (!syncing) return
        const timer = setTimeout(() => setSlow(true), 600)
        return () => clearTimeout(timer)
    }, [syncing])
    const tail = syncing && (!loaded || startedEmpty || slow)
    const history = loadingMore || historyVisible
    if (!tail && !history && pullState === 'idle') return null
    return <div role="status" aria-live="polite"
        className="pointer-events-none absolute left-1/2 top-3 z-20 flex -translate-x-1/2 items-center gap-2 whitespace-nowrap rounded-full border border-[var(--app-border)] bg-[var(--app-bg)]/95 px-3 py-2 text-xs font-medium text-[var(--app-fg)] shadow-sm backdrop-blur">
        {tail || history ? <Spinner size="sm" label={null} className="text-[var(--app-link)]" /> : null}
        <span>{history ? t('misc.loadingEarlierMessages') : tail ? t('misc.loadingMessages') :
            pullState === 'ready' ? t('misc.releaseToLoadOlder') : t('misc.pullToLoadOlder')}</span>
    </div>
}
