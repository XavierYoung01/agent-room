import { useEffect, useRef } from 'react'

/** Measures the existing recording stream; never opens or plays another one. */
export function DictationLevel({ stream }: { stream: MediaStream | null }) {
    const meter = useRef<HTMLSpanElement>(null)
    useEffect(() => {
        if (!stream) return
        let context: AudioContext | undefined
        let source: MediaStreamAudioSourceNode | undefined
        let frame = 0
        let last = 0
        try {
            context = new AudioContext()
            source = context.createMediaStreamSource(stream)
            const analyser = context.createAnalyser()
            analyser.fftSize = 256
            source.connect(analyser) // No connection to destination: no microphone playback.
            const data = new Uint8Array(analyser.fftSize)
            const sample = (time: number) => {
                if (time - last >= 80) {
                    last = time
                    analyser.getByteTimeDomainData(data)
                    const rms = Math.sqrt(data.reduce((sum, x) => sum + ((x - 128) / 128) ** 2, 0) / data.length)
                    meter.current?.style.setProperty('--dictation-level', String(Math.min(1, rms * 5)))
                }
                frame = requestAnimationFrame(sample)
            }
            void context.resume().catch(() => {})
            frame = requestAnimationFrame(sample)
        } catch {
            // Older browsers can still record without a Web Audio meter.
        }
        return () => {
            cancelAnimationFrame(frame)
            source?.disconnect()
            if (context && context.state !== 'closed') void context.close().catch(() => {})
        }
    }, [stream])
    if (!stream) return null
    return <span ref={meter} aria-hidden="true" data-dictation-level className="dictation-level">
        <i/><i/><i/>
    </span>
}
