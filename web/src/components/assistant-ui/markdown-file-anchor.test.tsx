import { fireEvent, render, screen } from '@testing-library/react'
import React from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { defaultComponents, UriConfirmProvider } from '@/components/assistant-ui/markdown-text'
import { I18nProvider } from '@/lib/i18n-context'
import { encodeBase64 } from '@/lib/utils'
import { RoomFilePreviewProvider } from '@/lib/roomFilePreview'

const mocks = vi.hoisted(() => ({
    navigate: vi.fn(),
}))

vi.mock('@tanstack/react-router', () => ({
    useNavigate: () => mocks.navigate,
}))

vi.mock('@/components/AssistantChat/context', () => ({
    useOptionalHappyChatContext: () => ({ sessionId: 'session-1' }),
}))

const AnchorComponent = (defaultComponents as Record<string, unknown>).a as React.ComponentType<
    React.ComponentPropsWithoutRef<'a'>
>

function renderFileAnchor(filePath: string, open?: (path: string) => void) {
    const anchor = <AnchorComponent href={`hapi-file:${encodeURIComponent(filePath)}`}>{filePath}</AnchorComponent>
    return render(
        <I18nProvider>
            <UriConfirmProvider>
                {open ? <RoomFilePreviewProvider open={open}>{anchor}</RoomFilePreviewProvider> : anchor}
            </UriConfirmProvider>
        </I18nProvider>
    )
}

beforeEach(() => {
    mocks.navigate.mockReset()
})

describe('chat file anchors', () => {
    it('opens a file preview inside the exact Room conversation', () => {
        const filePath = 'docs/guide.md'
        const open = vi.fn()
        renderFileAnchor(filePath, open)
        const link = screen.getByRole('link', { name: filePath })
        fireEvent.click(link)
        expect(open).toHaveBeenCalledWith(filePath)
        expect(mocks.navigate).not.toHaveBeenCalled()
    })

    it('falls back to the Room list outside a Room conversation', () => {
        renderFileAnchor('docs/guide.md')
        fireEvent.click(screen.getByRole('link', { name: 'docs/guide.md' }))
        expect(mocks.navigate).toHaveBeenCalledWith({ to: '/rooms' })
    })
})
