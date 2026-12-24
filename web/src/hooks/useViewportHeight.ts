import { useEffect } from 'react'
import { isTelegramApp } from '@/hooks/useTelegram'

/** Share the visible (keyboard-safe) rectangle with the app and portal dialogs. */
export function useViewportHeight(): void {
    useEffect(() => {
        if (isTelegramApp()) return
        const viewport = window.visualViewport
        if (!viewport) return
        const root = document.documentElement
        let frame = 0

        function revealInput() {
            const input = document.activeElement
            if (!(input instanceof HTMLElement) || !input.matches('input:not([type="range"]):not([type="checkbox"]):not([type="radio"]):not([type="file"]):not([type="hidden"]), textarea, [contenteditable="true"]')) return
            // Scroll only the containing panels. Scrolling the page back to zero
            // fights Safari's own keyboard pan and makes focus jump repeatedly.
            for (let panel = input.parentElement; panel && panel !== document.body; panel = panel.parentElement) {
                if (!/(auto|scroll)/.test(getComputedStyle(panel).overflowY) || panel.scrollHeight <= panel.clientHeight) continue
                const bounds = panel.getBoundingClientRect()
                const top = Math.max(bounds.top, viewport!.offsetTop) + 8
                const bottom = Math.min(bounds.bottom, viewport!.offsetTop + viewport!.height) - 8
                if (bottom <= top) continue
                const label = input.closest('label')?.getBoundingClientRect()
                const field = label && label.height <= bottom - top ? label : input.getBoundingClientRect()
                if (field.top < top) panel.scrollTop -= top - field.top
                else if (field.bottom > bottom) panel.scrollTop += Math.min(field.bottom - bottom, field.top - top)
            }
        }

        function update() {
            cancelAnimationFrame(frame)
            // Pinch zoom is user-controlled; don't resize/recenter the UI around it.
            if (Math.abs(viewport!.scale - 1) > 0.01) return
            const constrained = window.innerHeight - viewport!.height > 1 || viewport!.offsetTop > 1
            root.style.setProperty('--app-viewport-height', `${viewport!.height}px`)
            root.style.setProperty('--app-viewport-top', `${viewport!.offsetTop}px`)
            root.toggleAttribute('data-keyboard-viewport', constrained)
            frame = requestAnimationFrame(revealInput)
        }

        update()
        viewport.addEventListener('resize', update)
        viewport.addEventListener('scroll', update)
        window.addEventListener('resize', update)
        document.addEventListener('focusin', update, true)
        return () => {
            cancelAnimationFrame(frame)
            viewport.removeEventListener('resize', update)
            viewport.removeEventListener('scroll', update)
            window.removeEventListener('resize', update)
            document.removeEventListener('focusin', update, true)
            root.style.removeProperty('--app-viewport-height')
            root.style.removeProperty('--app-viewport-top')
            root.removeAttribute('data-keyboard-viewport')
        }
    }, [])
}
