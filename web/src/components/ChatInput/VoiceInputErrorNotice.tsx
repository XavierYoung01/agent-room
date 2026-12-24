import { useEffect, useRef, useState } from 'react'
import { useRoomText } from '@/lib/room-ui'

/** In normal flow above the editor: never covers the draft or steals focus. */
export function VoiceInputErrorNotice({ error, onDismiss }: { error: string | null; onDismiss?: () => void }) {
    const rt = useRoomText()
    const [visible, setVisible] = useState(Boolean(error))
    const dismissRef = useRef(onDismiss)
    dismissRef.current = onDismiss
    useEffect(() => {
        setVisible(Boolean(error))
        if (!error) return
        const timer = setTimeout(() => { setVisible(false); dismissRef.current?.() }, 6000)
        return () => clearTimeout(timer)
    }, [error])
    if (!error || !visible) return null
    return <div role="alert" data-voice-input-error className="mb-2 flex min-w-0 shrink-0 items-start gap-1 rounded-lg border border-[var(--app-border)] bg-[var(--app-subtle-bg)] pl-3 text-[var(--app-fg)]">
        <span className="min-w-0 flex-1 break-words py-3 text-[13px] leading-5">{rt(error)}</span>
        <button type="button" aria-label={rt('Dismiss voice error')} className="ui-icon-button h-11 min-h-11 w-11 min-w-11 shrink-0 text-[var(--app-hint)]" onClick={() => { setVisible(false); dismissRef.current?.() }}>
            <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" className="h-4 w-4"><path d="m6 6 12 12M18 6 6 18" /></svg>
        </button>
    </div>
}
