import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/lib/i18n-context'
import { ConfirmDialog } from './ConfirmDialog'

function renderDialog(centerTitle = false) {
    render(
        <I18nProvider>
            <ConfirmDialog
                isOpen={true}
                onClose={vi.fn()}
                title="Archive Session"
                description="Archive this session?"
                confirmLabel="Archive"
                confirmingLabel="Archiving..."
                onConfirm={vi.fn(async () => {})}
                isPending={false}
                centerTitle={centerTitle}
            />
        </I18nProvider>
    )
}

describe('ConfirmDialog', () => {
    it('centers an opted-in title on the close button centerline', () => {
        renderDialog(true)

        const dialog = screen.getByRole('dialog')
        const title = within(dialog).getByRole('heading', { name: 'Archive Session' })
        const description = within(dialog).getByText('Archive this session?')

        expect(title.parentElement).toHaveClass('pr-0')
        expect(title).toHaveClass('min-h-6', 'px-10', 'text-center', 'leading-6')
        expect(description).toHaveClass('mt-2', 'text-left')
        expect(within(dialog).getByRole('button', { name: 'Close' })).toHaveClass('top-3', 'h-8')
    })

    it('keeps the default dialog title layout when centering is not requested', () => {
        renderDialog()

        const title = screen.getByRole('heading', { name: 'Archive Session' })

        expect(title.parentElement).toHaveClass('pr-12')
        expect(title).not.toHaveClass('min-h-6', 'px-10', 'leading-6')
    })
})


describe('ConfirmDialog actions', () => {
    function renderAction(onConfirm = vi.fn(async () => {}), isPending = false) {
        const onClose = vi.fn()
        render(<I18nProvider><ConfirmDialog isOpen onClose={onClose}
            title="Remove Research Agent?" description="Conversation history stays."
            confirmLabel="Remove" confirmingLabel="Removing…" destructive
            onConfirm={onConfirm} isPending={isPending}/></I18nProvider>)
        return { onClose, onConfirm }
    }

    it('cancels without running the destructive action', () => {
        const { onClose, onConfirm } = renderAction()
        fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
        expect(onClose).toHaveBeenCalledOnce()
        expect(onConfirm).not.toHaveBeenCalled()
    })

    it('does not submit twice or close while a request is unsettled', async () => {
        let settle!: () => void
        const onConfirm = vi.fn(() => new Promise<void>(resolve => { settle = resolve }))
        const { onClose } = renderAction(onConfirm)
        fireEvent.click(screen.getByRole('button', { name: 'Remove' }))
        fireEvent.click(screen.getByRole('button', { name: 'Remove' }))
        fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
        fireEvent.click(screen.getByRole('button', { name: 'Close' }))
        expect(onConfirm).toHaveBeenCalledOnce()
        expect(onClose).not.toHaveBeenCalled()
        settle()
        await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
    })

    it('shows failure in the dialog and keeps it open', async () => {
        const { onClose } = renderAction(vi.fn(async () => { throw new Error('Stop not confirmed') }))
        fireEvent.click(screen.getByRole('button', { name: 'Remove' }))
        expect(await screen.findByRole('alert')).toHaveTextContent('Stop not confirmed')
        expect(onClose).not.toHaveBeenCalled()
    })

    it('blocks cancel, close, and confirm while the parent action is pending', () => {
        const { onClose, onConfirm } = renderAction(undefined, true)
        for (const name of ['Cancel', 'Close', 'Removing…']) {
            const button = screen.getByRole('button', { name })
            expect(button).toBeDisabled()
            fireEvent.click(button)
        }
        fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })
        expect(onClose).not.toHaveBeenCalled()
        expect(onConfirm).not.toHaveBeenCalled()
    })
})
