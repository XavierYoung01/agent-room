import * as Dialog from '@radix-ui/react-dialog'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/lib/i18n-context'
import { PwaUpdateBanner, PwaUpdateBannerWithStatusOffset } from '@/components/PwaUpdateBanner'

const usePwaUpdateMock = vi.fn()
const useVoiceOptionalMock = vi.fn()

vi.mock('@/lib/pwa-update-context', () => ({
    usePwaUpdateContext: () => usePwaUpdateMock(),
}))

vi.mock('@/lib/voice-context', () => ({
    useVoiceOptional: () => useVoiceOptionalMock(),
}))

vi.mock('@/hooks/useOnlineStatus', () => ({
    useOnlineStatus: () => true,
}))

vi.mock('@/hooks/usePlatform', () => ({
    usePlatform: () => ({
        haptic: {
            impact: vi.fn(),
            notification: vi.fn(),
        },
    }),
}))

function renderBanner() {
    return render(
        <I18nProvider>
            <PwaUpdateBanner />
        </I18nProvider>,
    )
}

describe('PwaUpdateBanner', () => {
    beforeEach(() => {
        vi.clearAllMocks()
        useVoiceOptionalMock.mockReturnValue(null)
        Object.defineProperty(window, 'localStorage', {
            value: {
                getItem: vi.fn(() => 'en'),
                setItem: vi.fn(),
                removeItem: vi.fn(),
                clear: vi.fn(),
                key: vi.fn(() => null),
                length: 0,
            },
            configurable: true,
        })
    })

    afterEach(() => {
        cleanup()
    })

    it('does not render when no update is available', () => {
        usePwaUpdateMock.mockReturnValue({
            needRefresh: false,
            reload: vi.fn(),
        })

        renderBanner()

        expect(screen.queryByTestId('pwa-update-banner')).not.toBeInTheDocument()
    })

    it('renders a reload-only banner with no dismiss action', () => {
        const reload = vi.fn()

        usePwaUpdateMock.mockReturnValue({
            needRefresh: true,
            reload,
        })

        renderBanner()

        expect(screen.getByTestId('pwa-update-banner')).toBeInTheDocument()
        expect(screen.getByText('New version available')).toBeInTheDocument()
        expect(screen.getByText('Reload to get the latest Agent Room')).toBeInTheDocument()
        expect(screen.getAllByRole('button')).toHaveLength(1)

        fireEvent.click(screen.getByRole('button', { name: 'Reload' }))
        expect(reload).toHaveBeenCalledTimes(1)
    })

    it('keeps Reload clickable and focusable inside a real Radix modal, then returns to its app location', async () => {
        const reload = vi.fn()
        usePwaUpdateMock.mockReturnValue({ needRefresh: true, reload })
        const bannerView = renderBanner()
        const modal = render(<Dialog.Root defaultOpen><Dialog.Portal>
            <Dialog.Overlay />
            <Dialog.Content aria-describedby={undefined}><Dialog.Title>Native conversation</Dialog.Title><button>Native input</button></Dialog.Content>
        </Dialog.Portal></Dialog.Root>)
        const dialog = screen.getByRole('dialog', { name: 'Native conversation' })
        await waitFor(() => expect(dialog).toContainElement(screen.getByTestId('pwa-update-banner')))
        const button = within(dialog).getByRole('button', { name: 'Reload' })
        button.focus()
        expect(document.activeElement).toBe(button)
        fireEvent.click(button)
        expect(reload).toHaveBeenCalledTimes(1)
        expect(dialog).toBeInTheDocument()
        modal.unmount()
        await waitFor(() => expect(bannerView.container).toContainElement(screen.getByTestId('pwa-update-banner')))
    })

    it('tracks a nested modal and restores the banner to its parent after the top modal closes', async () => {
        usePwaUpdateMock.mockReturnValue({ needRefresh: true, reload: vi.fn() })
        renderBanner()
        const native = render(<Dialog.Root defaultOpen><Dialog.Portal>
            <Dialog.Overlay /><Dialog.Content aria-describedby={undefined}><Dialog.Title>Native chat</Dialog.Title></Dialog.Content>
        </Dialog.Portal></Dialog.Root>)
        const nativeDialog = screen.getByRole('dialog', { name: 'Native chat' })
        await waitFor(() => expect(nativeDialog).toContainElement(screen.getByTestId('pwa-update-banner')))
        const preview = render(<Dialog.Root defaultOpen><Dialog.Portal>
            <Dialog.Overlay /><Dialog.Content aria-describedby={undefined}><Dialog.Title>File preview</Dialog.Title></Dialog.Content>
        </Dialog.Portal></Dialog.Root>)
        const previewDialog = screen.getByRole('dialog', { name: 'File preview' })
        await waitFor(() => expect(previewDialog).toContainElement(screen.getByTestId('pwa-update-banner')))
        expect(screen.getAllByTestId('pwa-update-banner')).toHaveLength(1)
        preview.unmount()
        await waitFor(() => expect(nativeDialog).toContainElement(screen.getByTestId('pwa-update-banner')))
        native.unmount()
    })

    it('honors a custom top offset when provided', () => {
        usePwaUpdateMock.mockReturnValue({
            needRefresh: true,
            reload: vi.fn(),
        })

        render(
            <I18nProvider>
                <PwaUpdateBanner topClassName="top-12" />
            </I18nProvider>,
        )

        expect(screen.getByTestId('pwa-update-banner')).toHaveClass('top-12')
    })

    it('offsets below voice error banners when shown inside the voice provider', () => {
        usePwaUpdateMock.mockReturnValue({
            needRefresh: true,
            reload: vi.fn(),
        })
        useVoiceOptionalMock.mockReturnValue({
            status: 'error',
            errorMessage: 'Mic failed',
        })

        render(
            <I18nProvider>
                <PwaUpdateBannerWithStatusOffset isSyncing={false} isReconnecting={false} />
            </I18nProvider>,
        )

        expect(screen.getByTestId('pwa-update-banner')).toHaveClass(
            'top-[calc(env(safe-area-inset-top)+3rem)]'
        )
    })

    it('expands the rationale section when the disclosure is opened', () => {
        usePwaUpdateMock.mockReturnValue({
            needRefresh: true,
            reload: vi.fn(),
        })

        renderBanner()

        const disclosure = screen.getByText("Why can't I dismiss this?")
        expect(screen.queryByText(/agent running/i)).not.toBeVisible()

        fireEvent.click(disclosure)

        expect(screen.getByText(/agent running/i)).toBeVisible()
        expect(screen.getByText(/finish what you are doing first/i)).toBeVisible()
    })
})
