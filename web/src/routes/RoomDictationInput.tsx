import { composerToolClass } from '@/components/ChatInput/ChatComposerSurface'
import { useRoomText } from '@/lib/room-ui'
import { useState } from 'react'
import { useNavigate } from '@tanstack/react-router'
import type { ApiClient } from '@/api/client'
import { useDictation } from '@/hooks/useDictation'
import { useVoiceInputPreferences } from '@/hooks/useVoiceInputPreferences'
import type { TranscriptionMode, TranscriptionProvider } from '@hapi/protocol/voice'

interface RoomDictationInputProps {
    api: ApiClient | null
    roomId: string
    getCurrentText: () => string
    onTextChange: (text: string) => void
}

function RoomDictationSession(props: RoomDictationInputProps & {
    provider: TranscriptionProvider | null
    mode: TranscriptionMode
    onCancel: () => void
    onConfigure: () => void
}) {
    const rt = useRoomText()
    const navigate = useNavigate()
    const dictation = useDictation(props)
    const recording = dictation.status === 'connected'
    const busy = dictation.status === 'connecting'

    return <div className="flex min-w-0 items-center gap-1">
        {dictation.supported ? <>
            <button type="button" onClick={() => void dictation.toggle()} disabled={busy}
                aria-label={recording ? rt("Finish voice input") : rt("Start voice input")}
                title={recording ? rt("Finish recording and add text to draft") : rt("Dictate a room message")}
                className={composerToolClass}>
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className="h-5 w-5" aria-hidden="true"><rect x="9" y="2" width="6" height="13" rx="3" /><path d="M5 10a7 7 0 0 0 14 0M12 17v5m-4 0h8" /></svg>
            </button>
            {recording || busy ? <button type="button" onClick={props.onCancel} aria-label={rt("Cancel voice input")} className="min-h-11 rounded-lg px-2 text-xs font-semibold text-[var(--app-link)] focus-visible:ring-2 focus-visible:ring-[var(--app-link)]">{rt("Cancel")}</button> : null}
            {recording ? <span role="status" className="text-xs text-[var(--app-hint)]">{rt("Recording")}</span> : null}
            {busy ? <span role="status" className="text-xs text-[var(--app-hint)]">{rt("Processing voice…")}</span> : null}
            {dictation.partialTranscript ? <span role="status" className="max-w-32 truncate text-xs text-[var(--app-hint)]">{dictation.partialTranscript}</span> : null}
        </> : !props.provider ? <button type="button" onClick={() => { props.onConfigure(); void navigate({ to: '/settings/voice', search: { returnRoom: props.roomId } }) }}
            className="min-h-11 rounded-lg px-2 text-xs font-semibold text-[var(--app-link)] focus-visible:ring-2 focus-visible:ring-[var(--app-link)]">{rt("Set up voice input")}</button>
        : <span role="status" className="text-xs text-[var(--app-hint)]">{rt("Voice input is unavailable in this browser.")}</span>}
        {dictation.error ? <span role="alert" className="max-w-48 break-words text-xs text-red-600">{dictation.error}</span> : null}
    </div>
}

/** Remounting cancels any in-flight recording/transcription without sending its result. */
export function RoomDictationInput(props: RoomDictationInputProps) {
    const voice = useVoiceInputPreferences(props.api)
    const [generation, setGeneration] = useState(0)
    return <RoomDictationSession key={`${props.roomId}:${generation}`} {...props}
        provider={voice.provider} mode={voice.transcriptionMode}
        onCancel={() => setGeneration(value => value + 1)}
        onConfigure={() => voice.setVoiceMode('dictation')} />
}
