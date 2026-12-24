import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useViewportHeight } from './useViewportHeight'

vi.mock('@/hooks/useTelegram', () => ({ isTelegramApp: () => false }))

describe('useViewportHeight', () => {
    let viewport: EventTarget & { height: number; offsetTop: number; scale: number }
    const original = Object.getOwnPropertyDescriptor(window, 'visualViewport')
    beforeEach(() => {
        vi.useFakeTimers()
        viewport = Object.assign(new EventTarget(), { height: window.innerHeight, offsetTop: 0, scale: 1 })
        Object.defineProperty(window, 'visualViewport', { configurable: true, value: viewport })
    })
    afterEach(() => {
        vi.useRealTimers()
        vi.restoreAllMocks()
        if (original) Object.defineProperty(window, 'visualViewport', original)
        else Reflect.deleteProperty(window, 'visualViewport')
    })
    const root = document.documentElement
    function change(height: number, offsetTop = 0) {
        act(() => {
            Object.assign(viewport, { height, offsetTop })
            viewport.dispatchEvent(new Event('resize'))
            vi.advanceTimersByTime(20)
        })
    }

    it('initializes before resize and restores geometry on close/unmount', () => {
        viewport.height = 400
        const hook = renderHook(useViewportHeight)
        expect(root.style.getPropertyValue('--app-viewport-height')).toBe('400px')
        expect(root.hasAttribute('data-keyboard-viewport')).toBe(true)
        change(window.innerHeight)
        expect(root.hasAttribute('data-keyboard-viewport')).toBe(false)
        hook.unmount()
        expect(root.style.getPropertyValue('--app-viewport-height')).toBe('')
        expect(root.style.getPropertyValue('--app-viewport-top')).toBe('')
        change(300)
        expect(root.hasAttribute('data-keyboard-viewport')).toBe(false)
    })

    it('tracks Safari keyboard pan without fighting page scroll', () => {
        const scroll = vi.spyOn(window, 'scrollTo').mockImplementation(() => {})
        renderHook(useViewportHeight)
        change(400, 72)
        expect(root.style.getPropertyValue('--app-viewport-top')).toBe('72px')
        expect(root.style.getPropertyValue('--app-viewport-height')).toBe('400px')
        expect(scroll).not.toHaveBeenCalled()
        act(() => { viewport.offsetTop = 96; viewport.dispatchEvent(new Event('scroll')) })
        expect(root.style.getPropertyValue('--app-viewport-top')).toBe('96px')
    })

    it('reveals the focused field by scrolling its panel, preserving focus and draft', () => {
        const panel = document.createElement('div'), input = document.createElement('input')
        panel.style.overflowY = 'auto'
        panel.append(input); document.body.append(panel)
        input.value = 'Unsent draft'
        Object.defineProperties(panel, { scrollHeight: { value: 900 }, clientHeight: { value: 300 } })
        panel.getBoundingClientRect = () => ({ top: 50, bottom: 350 } as DOMRect)
        input.getBoundingClientRect = () => ({ top: 390, bottom: 430 } as DOMRect)
        const hook = renderHook(useViewportHeight)
        input.focus()
        change(400)
        expect(panel.scrollTop).toBe(88)
        expect(document.activeElement).toBe(input)
        expect(input.value).toBe('Unsent draft')
        hook.unmount(); panel.remove()
    })

    it('leaves pinch zoom to the browser', () => {
        renderHook(useViewportHeight)
        const height = root.style.getPropertyValue('--app-viewport-height')
        viewport.scale = 2
        change(250, 100)
        expect(root.style.getPropertyValue('--app-viewport-height')).toBe(height)
        expect(root.hasAttribute('data-keyboard-viewport')).toBe(false)
    })
})
