import type { MessageStatus } from '@/types/api'
import { useTranslation } from '@/lib/use-translation'

function ErrorIcon() {
    return (
        <svg className="block h-[14px] w-[14px]" viewBox="0 0 16 16" fill="none">
            <circle cx="8" cy="8" r="6" stroke="currentColor" strokeWidth="1.5" />
            <path d="M8 5v4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
            <circle cx="8" cy="11" r="0.75" fill="currentColor" />
        </svg>
    )
}

function QueuedIcon() {
    return (
        <svg className="block h-[14px] w-[14px]" viewBox="0 0 16 16" fill="none">
            <circle cx="8" cy="8" r="6" stroke="currentColor" strokeWidth="1.5" />
            <path d="M8 5v3.5l2.5 1.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
    )
}

function SendingIcon() {
    return (
        <svg className="block h-[14px] w-[14px] animate-spin" viewBox="0 0 16 16" fill="none">
            <circle cx="8" cy="8" r="6" stroke="currentColor" strokeWidth="1.5" opacity="0.3" />
            <path d="M14 8a6 6 0 0 0-6-6" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
        </svg>
    )
}

export function MessageStatusIndicator(props: {
    status?: MessageStatus
    onRetry?: () => void
    roomRead?: { source: 'native-input' | 'mcp-result' }
}) {
    const { t } = useTranslation()
    if (props.roomRead && props.status !== 'failed' && props.status !== 'sending' && props.status !== 'uncertain') {
        const queued = props.status === 'queued' && props.roomRead.source === 'mcp-result'
        return <span role="status" aria-label={t('message.roomRead')}
            title={queued ? t('message.roomReadQueued') : t('message.roomRead')}
            className="inline-flex shrink-0 items-center gap-1 text-xs text-[var(--app-hint)]">
            <svg aria-hidden="true" className="h-3.5 w-3.5" viewBox="0 0 16 16" fill="none"><path d="m2 8 3 3 8-8M8 11l6-6" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/></svg>
            {t('message.roomRead')}
        </span>
    }
    if (props.status === 'queued') {
        return (
            <span role="status" aria-label={t("message.queued")} className="inline-flex shrink-0 items-center gap-1 text-xs text-[var(--app-fg-muted)]">
                <QueuedIcon />{t("message.queued")}
            </span>
        )
    }

    if (props.status === 'sending') {
        return (
            <span role="status" aria-label="Sending" className="inline-flex h-4 w-4 items-center justify-center text-[var(--app-fg-muted)]">
                <SendingIcon />
            </span>
        )
    }

    if (props.status === 'uncertain') {
        return <span role="status" aria-label={t('message.uncertain')}
            title={t('message.uncertainDetail')}
            className="inline-flex shrink-0 items-center gap-1 text-xs text-[var(--app-hint)]">
            <ErrorIcon />{t('message.uncertain')}
        </span>
    }

    if (props.status !== 'failed') {
        return null
    }

    return (
        <span className="inline-flex items-center gap-1">
            <span className="text-red-500">
                <ErrorIcon />
            </span>
            {props.onRetry ? (
                <button
                    type="button"
                    onClick={props.onRetry}
                    className="text-xs text-blue-500 hover:underline"
                >
                    Retry
                </button>
            ) : null}
        </span>
    )
}


/** Visible on touch screens too: a queue and an uncertain receipt require different explanations. */
export function MessageDeliveryDetail(props: {
    status?: MessageStatus
    roomRead?: { source: 'native-input' | 'mcp-result' }
}) {
    const { t } = useTranslation()
    const key = props.status === 'uncertain' ? 'message.uncertainDetail'
        : props.status === 'queued' && props.roomRead?.source === 'mcp-result' ? 'message.roomReadQueued'
        : props.status === 'queued' && !props.roomRead ? 'message.queuedDetail' : null
    return key ? <p className="text-xs leading-relaxed text-[var(--app-hint)]">{t(key)}</p> : null
}
