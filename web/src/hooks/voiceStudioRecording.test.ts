import { describe, expect, it } from 'vitest'
import { encodeMonoPcmWav } from './voiceStudioRecording'

describe('Voice Studio recording format', () => {
    it('emits accepted 16 kHz mono signed PCM WAV bytes', () => {
        const wav = encodeMonoPcmWav(new Float32Array([-1, 0, 1]))
        const view = new DataView(wav.buffer)
        const ascii = (start: number, length: number) => String.fromCharCode(...wav.slice(start, start + length))
        expect(ascii(0, 4)).toBe('RIFF')
        expect(ascii(8, 4)).toBe('WAVE')
        expect(view.getUint16(20, true)).toBe(1)
        expect(view.getUint16(22, true)).toBe(1)
        expect(view.getUint32(24, true)).toBe(16_000)
        expect(view.getUint16(34, true)).toBe(16)
        expect(ascii(36, 4)).toBe('data')
        expect(view.getInt16(44, true)).toBe(-32768)
        expect(view.getInt16(46, true)).toBe(0)
        expect(view.getInt16(48, true)).toBe(32767)
    })
})
