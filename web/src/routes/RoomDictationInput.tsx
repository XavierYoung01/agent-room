import { DictationLevel } from '@/components/ChatInput/DictationLevel'
import { DictationButton, UnifiedButton } from '@/components/AssistantChat/ComposerButtons'
import { useRoomText } from '@/lib/room-ui'
import { useEffect, useRef, useState } from 'react'
import { useNavigate } from '@tanstack/react-router'
import type { ApiClient } from '@/api/client'
import { useDictation } from '@/hooks/useDictation'
import { useVoiceInputPreferences } from '@/hooks/useVoiceInputPreferences'
import { useTranslation } from '@/lib/use-translation'
import { isDictateToggleHotkey } from '@/lib/composerDictateShortcut'
import type { TranscriptionMode, TranscriptionProvider } from '@hapi/protocol/voice'

interface RoomDictationInputProps {
    api: ApiClient | null
    roomId: string
    getCurrentText: () => string
    onTextChange: (text: string) => void
    canSend: boolean
    sendDisabled: boolean
    isSending: boolean
    onErrorChange: (error: string | null) => void
    onSend: () => void
}

function RoomDictationSession(props: RoomDictationInputProps & {
    provider: TranscriptionProvider | null
    mode: TranscriptionMode
    onCancel: () => void
    onConfigure: () => void
}) {
    const rt = useRoomText()
    const { t } = useTranslation()
    const navigate = useNavigate()
    const dictation = useDictation(props)
    useEffect(() => {
        props.onErrorChange(dictation.error)
        return () => props.onErrorChange(null)
    }, [dictation.error, props.onErrorChange])
    const action = useRef<HTMLDivElement>(null)
    const recording = dictation.status === 'connected'
    const busy = dictation.status === 'connecting'

    const active = recording || busy
    const unavailable = Boolean(props.provider) && !dictation.supported
    const toggle = () => {
        if (!props.provider) {
            props.onConfigure()
            void navigate({ to: '/settings/voice', search: { returnRoom: props.roomId } })
        } else {
            void dictation.toggle()
        }
    }

    useEffect(() => {
        const onKeyDown = (event: KeyboardEvent) => {
            const form = action.current?.closest('form')
            if (event.repeat || event.isComposing || !isDictateToggleHotkey(event)
                || !(event.target instanceof HTMLElement) || !form?.contains(event.target)
                || props.isSending || busy || !dictation.supported) return
            event.preventDefault()
            void dictation.toggle()
        }
        window.addEventListener('keydown', onKeyDown)
        return () => window.removeEventListener('keydown', onKeyDown)
    }, [props.isSending, busy, dictation.supported, dictation.toggle])

    return <div ref={action} className="relative flex min-w-0 shrink-0 items-center gap-1" data-room-composer-action>
        <DictationLevel stream={dictation.recordingStream}/>
        {active ? <button type="button" onClick={props.onCancel} aria-label={rt("Cancel voice input")} className="min-h-11 rounded-lg px-2 text-xs font-semibold text-[var(--app-link)] focus-visible:ring-2 focus-visible:ring-[var(--app-link)]">{rt("Cancel")}</button> : null}
        <DictationButton enabled={dictation.supported} canSend={props.canSend}
            voiceEnabled={dictation.supported} voiceStatus={dictation.status}
            controlsDisabled={props.isSending} onVoiceToggle={toggle} />
        <UnifiedButton canSend={props.canSend} voiceStatus={dictation.status} voiceEnabled
            controlsDisabled={props.isSending || busy || (!active && (props.canSend ? props.sendDisabled : unavailable))}
            onSend={props.onSend} onVoiceToggle={toggle}
            voiceLabel={unavailable ? rt("Voice input is unavailable in this browser.") : !props.provider ? rt("Set up voice input") : t('composer.dictate')} />
        <span role="status" aria-live="polite" className="sr-only">{props.isSending ? rt("Sending message") : busy ? rt("Processing voice…") : recording ? rt("Recording") : ''}</span>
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
