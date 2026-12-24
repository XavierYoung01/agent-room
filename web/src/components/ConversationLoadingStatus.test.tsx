import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, render, screen } from '@testing-library/react'
import { I18nProvider } from '@/lib/i18n-context'
import { ConversationLoadingStatus } from './ConversationLoadingStatus'
afterEach(() => { cleanup(); vi.useRealTimers() })
const status = (syncing: boolean, loaded = true, loadingMore = false) => <I18nProvider>
    <ConversationLoadingStatus syncing={syncing} loaded={loaded} loadingMore={loadingMore} pullState="idle"/>
    <p>Existing conversation</p>
</I18nProvider>
it('shows initial loading even if queued messages already exist, then clears', () => {
    const view = render(status(true, false))
    expect(screen.getByRole('status')).toHaveTextContent(/Loading|加载/)
    expect(screen.getByText('Existing conversation')).toBeInTheDocument()
    view.rerender(status(false))
    expect(screen.queryByRole('status')).toBeNull()
})
it('avoids flashing for fast polls but shows slow sync until completion', () => {
    vi.useFakeTimers()
    const view = render(status(true))
    act(() => vi.advanceTimersByTime(300))
    expect(screen.queryByRole('status')).toBeNull()
    view.rerender(status(false))
    act(() => vi.advanceTimersByTime(800))
    expect(screen.queryByRole('status')).toBeNull()
    view.rerender(status(true))
    act(() => vi.advanceTimersByTime(600))
    expect(screen.getByRole('status')).toBeInTheDocument()
    view.rerender(status(false))
    expect(screen.queryByRole('status')).toBeNull()
})
it('shows older page loading independently of tail sync', () => {
    render(status(false, true, true))
    expect(screen.getByRole('status')).toBeInTheDocument()
})
it('keeps initial loading visible after first paint while recent context is still loading', () => {
    vi.useFakeTimers()
    const view = render(status(true, false))
    expect(screen.getByRole('status')).toBeInTheDocument()
    view.rerender(status(true, true))
    act(() => vi.advanceTimersByTime(200))
    expect(screen.getByRole('status')).toBeInTheDocument()
    view.rerender(status(false))
    expect(screen.queryByRole('status')).toBeNull()
    view.rerender(status(true))
    expect(screen.queryByRole('status')).toBeNull()
})
it('bridges adjacent history pages without flashing and clears after completion', () => {
    vi.useFakeTimers()
    const view = render(status(false, true, true))
    expect(screen.getByRole('status')).toHaveTextContent(/earlier|更早/)
    act(() => vi.advanceTimersByTime(50))
    view.rerender(status(false))
    act(() => vi.advanceTimersByTime(100))
    expect(screen.getByRole('status')).toBeInTheDocument()
    view.rerender(status(false, true, true))
    act(() => vi.advanceTimersByTime(1500))
    expect(screen.getByRole('status')).toBeInTheDocument()
    view.rerender(status(false))
    act(() => vi.advanceTimersByTime(200))
    expect(screen.queryByRole('status')).toBeNull()
})
