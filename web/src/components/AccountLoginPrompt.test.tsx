import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { I18nProvider } from '@/lib/i18n-context'
import { AccountLoginPrompt } from './AccountLoginPrompt'

function renderPrompt(onLogin = vi.fn(async () => {}), error?: string) {
    render(<I18nProvider><AccountLoginPrompt onLogin={onLogin} error={error} /></I18nProvider>)
    return onLogin
}

describe('AccountLoginPrompt', () => {
    it('renders a responsive account form and submits trimmed credentials', async () => {
        const onLogin = renderPrompt()
        expect(screen.getByRole('heading', { name: 'Welcome back' })).toBeInTheDocument()
        const submit = screen.getByRole('button', { name: 'Enter the room' })
        expect(submit).toBeDisabled()

        fireEvent.change(screen.getByLabelText('Username'), { target: { value: '  joelyang  ' } })
        fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'secret phrase' } })
        fireEvent.click(submit)

        await waitFor(() => expect(onLogin).toHaveBeenCalledWith('joelyang', 'secret phrase'))
    })

    it('shows authentication failures as an accessible alert', () => {
        renderPrompt(undefined, 'Invalid username, password, or Agent Room access.')
        expect(screen.getByRole('alert')).toHaveTextContent('Invalid username, password, or Agent Room access.')
    })
})


it('uses the current Room icon asset on account login',()=>{
    renderPrompt()
    expect(screen.getByRole('img',{name:'Agent Room'})).toHaveAttribute('src','/icon.svg?v=agent-mark-v4')
})
