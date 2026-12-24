import { act, render } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { DictationLevel } from './DictationLevel'
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })
it('measures the existing stream and cleans up without stopping or opening the microphone', () => {
    vi.useFakeTimers()
    let signal = 150
    const disconnect = vi.fn(), close = vi.fn().mockResolvedValue(undefined), stop = vi.fn()
    const analyser = { fftSize: 256, getByteTimeDomainData: (data: Uint8Array) => data.fill(signal) }
    const stream = { getTracks: () => [{ stop }] } as unknown as MediaStream
    const fromStream = vi.fn(() => ({ connect: vi.fn(), disconnect }))
    vi.stubGlobal('AudioContext', class { state = 'running'; createMediaStreamSource = fromStream; createAnalyser = () => analyser; resume = () => Promise.resolve(); close = close })
    const { container, rerender } = render(<DictationLevel stream={stream}/>)
    act(() => vi.advanceTimersByTime(160))
    expect(Number((container.firstChild as HTMLElement).style.getPropertyValue('--dictation-level'))).toBeGreaterThan(.1)
    signal = 128
    act(() => vi.advanceTimersByTime(160))
    expect(Number((container.firstChild as HTMLElement).style.getPropertyValue('--dictation-level'))).toBe(0)
    expect(fromStream).toHaveBeenCalledWith(stream)
    rerender(<DictationLevel stream={null}/>)
    expect(container.firstChild).toBeNull()
    expect(disconnect).toHaveBeenCalledOnce(); expect(close).toHaveBeenCalledOnce(); expect(stop).not.toHaveBeenCalled()
})
it('does not block recording when Web Audio is unavailable', () => {
    vi.stubGlobal('AudioContext', undefined)
    const { unmount } = render(<DictationLevel stream={{} as MediaStream}/>)
    expect(() => unmount()).not.toThrow()
})
