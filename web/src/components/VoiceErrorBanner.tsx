import { useVoiceOptional } from '@/lib/voice-context'
import { VoiceInputErrorNotice } from '@/components/ChatInput/VoiceInputErrorNotice'

export function VoiceErrorBanner() {
    const voice = useVoiceOptional()
    if (!voice) return null
    return <div className="pointer-events-none fixed inset-x-0 top-[calc(env(safe-area-inset-top)+0.75rem)] z-[80] mx-auto w-full max-w-sm px-3">
        <div className="pointer-events-auto"><VoiceInputErrorNotice
            error={voice.status === 'error' ? voice.errorMessage : null}
            onDismiss={() => voice.setStatus('disconnected')} /></div>
    </div>
}
