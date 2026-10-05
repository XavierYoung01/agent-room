const SAMPLE_RATE = 16_000
const MAX_SAMPLES = SAMPLE_RATE * 12 * 60 // 12 minutes, under the Hub's 25 MiB upload limit.

export function encodeMonoPcmWav(samples: Float32Array, sampleRate = SAMPLE_RATE): Uint8Array<ArrayBuffer> {
    if (!samples.length || samples.length > MAX_SAMPLES) throw new Error('Recording must be shorter than 12 minutes')
    const bytes = new Uint8Array(new ArrayBuffer(44 + samples.length * 2))
    const view = new DataView(bytes.buffer)
    const chunk = (offset: number, value: string) => {
        for (let i = 0; i < value.length; i++) view.setUint8(offset + i, value.charCodeAt(i))
    }
    chunk(0, 'RIFF')
    view.setUint32(4, bytes.length - 8, true)
    chunk(8, 'WAVE')
    chunk(12, 'fmt ')
    view.setUint32(16, 16, true)
    view.setUint16(20, 1, true)
    view.setUint16(22, 1, true)
    view.setUint32(24, sampleRate, true)
    view.setUint32(28, sampleRate * 2, true)
    view.setUint16(32, 2, true)
    view.setUint16(34, 16, true)
    chunk(36, 'data')
    view.setUint32(40, samples.length * 2, true)
    for (let i = 0; i < samples.length; i++) {
        const value = Math.max(-1, Math.min(1, samples[i] ?? 0))
        view.setInt16(44 + i * 2, value < 0 ? Math.round(value * 32768) : Math.round(value * 32767), true)
    }
    return bytes
}

/** Voice Studio accepts WAV/M4A; normalize browser WebM/MP4 recordings to 16 kHz mono WAV. */
export async function voiceStudioRecording(blob: Blob): Promise<File> {
    if (blob.size > 25 * 1024 * 1024) throw new Error('Recording is too large')
    const decoder = new AudioContext()
    try {
        const decoded = await decoder.decodeAudioData(await blob.arrayBuffer())
        const length = Math.ceil(decoded.duration * SAMPLE_RATE)
        if (!Number.isFinite(length) || length < 1 || length > MAX_SAMPLES) {
            throw new Error('Recording must be shorter than 12 minutes')
        }
        const offline = new OfflineAudioContext(1, length, SAMPLE_RATE)
        const source = offline.createBufferSource()
        source.buffer = decoded
        source.connect(offline.destination)
        source.start()
        const rendered = await offline.startRendering()
        const wav = encodeMonoPcmWav(rendered.getChannelData(0))
        return new File([wav], 'speech.wav', { type: 'audio/wav' })
    } finally {
        await decoder.close()
    }
}
