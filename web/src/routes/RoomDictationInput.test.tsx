import { useState } from 'react'
import { VoiceInputErrorNotice } from '@/components/ChatInput/VoiceInputErrorNotice'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import type { ApiClient } from '@/api/client'
import { I18nProvider } from '@/lib/i18n-context'
import { RoomDictationInput } from './RoomDictationInput'

const mocks = vi.hoisted(() => ({
    toggle: vi.fn(), navigate: vi.fn(), configure: vi.fn(),
    provider: 'openai' as string | null, supported: true,
    status: 'disconnected', error: null as string | null,
}))
vi.mock('@tanstack/react-router', () => ({ useNavigate: () => mocks.navigate }))
vi.mock('@/hooks/useVoiceInputPreferences', () => ({ useVoiceInputPreferences: () => ({
    provider: mocks.provider, transcriptionMode: 'standard', setVoiceMode: mocks.configure,
}) }))
vi.mock('@/hooks/useDictation', () => ({ useDictation: () => ({
    supported: mocks.supported, status: mocks.status, error: mocks.error,
    partialTranscript: '', toggle: mocks.toggle,
}) }))

function FixtureContent({ props }: { props: Omit<Parameters<typeof RoomDictationInput>[0], 'onErrorChange'> }) {
    const [error, setError] = useState<string | null>(null)
    return <I18nProvider><form><VoiceInputErrorNotice error={error} /><textarea aria-label="Private Room draft" /><RoomDictationInput {...props} onErrorChange={setError} /></form></I18nProvider>
}

function fixture(overrides: Partial<Parameters<typeof RoomDictationInput>[0]> = {}) {
    const onSend = vi.fn()
    const props = { api: {} as ApiClient, roomId: 'private-room', getCurrentText: () => '',
        onTextChange: vi.fn(), canSend: false, sendDisabled: true, isSending: false, onSend, ...overrides }
    const content = () => <FixtureContent props={props} />
    const view = render(content())
    return { ...view, onSend, update: (changes: typeof overrides) => {
        Object.assign(props, changes)
        view.rerender(content())
    } }
}

beforeEach(() => {
    vi.clearAllMocks()
    localStorage.clear()
    mocks.provider = 'openai'; mocks.supported = true
    mocks.status = 'disconnected'; mocks.error = null
})
afterEach(cleanup)

describe('Room reuses native chat voice/send controls', () => {
    it('has one primary voice button when empty, switches to send and switches back after clearing', () => {
        const view = fixture()
        const primary = screen.getByRole('button', { name: /^Dictate/ })
        expect(primary).toHaveClass('chat-composer-send')
        expect(screen.getAllByRole('button')).toHaveLength(1)
        fireEvent.click(primary)
        expect(mocks.toggle).toHaveBeenCalledOnce()
        expect(view.onSend).not.toHaveBeenCalled()
        view.update({ canSend: true, sendDisabled: false })
        fireEvent.click(screen.getByRole('button', { name: 'Send' }))
        expect(view.onSend).toHaveBeenCalledOnce()
        expect(screen.getByRole('button', { name: /^Dictate/ })).toHaveClass('chat-composer-tool')
        view.update({ canSend: false, sendDisabled: true })
        expect(screen.getAllByRole('button')).toHaveLength(1)
        expect(screen.getByRole('button', { name: /^Dictate/ })).toHaveClass('chat-composer-send')
    })

    it('keeps image-only sending and blocks uploading or failed attachment submission', () => {
        const view = fixture({ canSend: true, sendDisabled: true })
        expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled()
        view.update({ sendDisabled: false })
        fireEvent.click(screen.getByRole('button', { name: 'Send' }))
        expect(view.onSend).toHaveBeenCalledOnce()
    })

    it('prioritizes finishing recording over sending text produced during recording', () => {
        mocks.status = 'connected'
        const view = fixture({ canSend: true, sendDisabled: false })
        expect(screen.queryByRole('button', { name: 'Send' })).toBeNull()
        fireEvent.click(screen.getByRole('button', { name: 'Stop' }))
        expect(mocks.toggle).toHaveBeenCalledOnce()
        expect(view.onSend).not.toHaveBeenCalled()
        mocks.status = 'disconnected'
        view.update({})
        expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled()
    })

    it('does not send during transcription or message submission and leaves cancellation available', () => {
        mocks.status = 'connecting'
        const view = fixture({ canSend: true, sendDisabled: false })
        const container = view.container.querySelector('[data-room-composer-action]')!
        expect(container.querySelector('.chat-composer-send')).toBeDisabled()
        expect(within(container as HTMLElement).getByRole('button', { name: 'Cancel voice input' })).toBeEnabled()
        mocks.status = 'disconnected'
        view.update({ isSending: true })
        expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled()
        expect(view.onSend).not.toHaveBeenCalled()
    })

    it('offers voice configuration in the primary icon when no provider is configured', () => {
        mocks.provider = null; mocks.supported = false
        const view = fixture()
        const button = screen.getByRole('button', { name: 'Set up voice input' })
        expect(button).toHaveClass('chat-composer-send')
        fireEvent.click(button)
        expect(mocks.configure).toHaveBeenCalledWith('dictation')
        expect(mocks.navigate).toHaveBeenCalledWith({ to: '/settings/voice', search: { returnRoom: 'private-room' } })
        expect(view.onSend).not.toHaveBeenCalled()
    })

    it('keeps text sending available in browsers without recording support and exposes voice failure', () => {
        mocks.supported = false
        const view = fixture()
        expect(screen.getByRole('button', { name: 'Voice input is unavailable in this browser.' })).toBeDisabled()
        mocks.error = 'Private transcription failure'
        view.update({ canSend: true, sendDisabled: false })
        expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled()
        expect(screen.getByRole('alert')).toHaveTextContent('Private transcription failure')
        expect(screen.getByRole('alert').parentElement).not.toHaveAttribute('data-room-composer-action')
        fireEvent.click(screen.getByRole('button', { name: 'Dismiss voice error' }))
        expect(screen.queryByRole('alert')).toBeNull()
        expect(screen.getByRole('textbox')).toBeEnabled()
        expect(view.onSend).not.toHaveBeenCalled()
    })

    it('keeps the native dictate shortcut scoped to this Room composer, not other dialogs or fields', () => {
        const view = fixture()
        fireEvent.keyDown(screen.getByRole('textbox'), { key: 'D', ctrlKey: true, shiftKey: true })
        expect(mocks.toggle).toHaveBeenCalledOnce()
        fireEvent.keyDown(document.body, { key: 'D', ctrlKey: true, shiftKey: true })
        expect(mocks.toggle).toHaveBeenCalledOnce()
        view.update({ isSending: true })
        fireEvent.keyDown(screen.getByRole('textbox'), { key: 'D', ctrlKey: true, shiftKey: true })
        expect(mocks.toggle).toHaveBeenCalledOnce()
        expect(view.onSend).not.toHaveBeenCalled()
    })
})
