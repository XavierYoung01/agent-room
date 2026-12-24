import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { I18nProvider } from '@/lib/i18n-context'
import type { ApiClient, TranscriptionCredentialStatus } from '@/api/client'
import { TranscriptionProviderOnboard } from './TranscriptionProviderOnboard'
function status(saved = true): TranscriptionCredentialStatus {
    const empty = { configured: false, source: 'none' as const, hint: null, editable: true }
    return { openai: empty, elevenlabs: empty, deepgram: empty, groq: empty,
        openaiCompatible: { configured: true, source: 'settings', baseUrl: 'https://private.invalid/v1', model: 'test-asr', baseUrlEditable: true, modelEditable: true,
            apiKey: { ...empty, configured: saved, source: saved ? 'settings' : 'none', hint: saved ? 'masked' : null } },
        voiceStudio: { configured: false, source: 'none', baseUrl: null, baseUrlEditable: true, apiKey: empty },
        voiceBackends: { elevenlabs: empty, geminiLive: empty, qwenRealtime: empty } }
}
function fixture() {
    const fetch = vi.fn().mockResolvedValue(status()), update = vi.fn().mockResolvedValue(status(false))
    const api = { fetchTranscriptionCredentials: fetch, updateTranscriptionCredentials: update } as unknown as ApiClient
    const view = () => <I18nProvider><TranscriptionProviderOnboard api={api} mode="dictation" initialProvider="openai-compatible" onConfigured={() => {}}/></I18nProvider>
    return { fetch, update, view }
}
it('shows persisted current-provider key on reopening, never its value', async () => {
    const { view, fetch } = fixture(), first = render(view())
    await screen.findByText('Key saved')
    expect(screen.getByLabelText(/API key/)).toHaveValue('')
    expect(screen.queryByText('masked')).toBeNull()
    await waitFor(() => expect(screen.getByLabelText('Base URL')).toHaveValue('https://private.invalid/v1'))
    first.unmount(); render(view()); await screen.findByText('Key saved')
    expect(fetch).toHaveBeenCalledTimes(2)
})
it('deletes only key and permits replacing it without clearing URL/model', async () => {
    const { view, update } = fixture()
    render(view()); await screen.findByText('Key saved')
    fireEvent.click(screen.getByRole('button', { name: 'Delete key' }))
    await screen.findByText('No key saved')
    expect(update).toHaveBeenCalledWith({ openaiCompatible: { apiKey: null } })
    await waitFor(() => expect(screen.getByLabelText('Base URL')).toHaveValue('https://private.invalid/v1'))
    fireEvent.change(screen.getByLabelText(/API key/), { target: { value: 'private-fixture-key' } })
    update.mockResolvedValue(status())
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await screen.findByText('Key saved')
    expect(update).toHaveBeenLastCalledWith({ openaiCompatible: { apiKey: 'private-fixture-key', baseUrl: 'https://private.invalid/v1', model: 'test-asr' } })
    expect(screen.getByLabelText(/API key/)).toHaveValue('')
})
it('reports status failure separately and prevents blind edits until retry', async () => {
    const { view, fetch, update } = fixture()
    fetch.mockRejectedValue(new Error('offline'))
    render(view()); await screen.findByText('Key status unavailable')
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
    expect(screen.queryByText('No key saved')).toBeNull()
    expect(update).not.toHaveBeenCalled()
    fetch.mockResolvedValue(status(false))
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await screen.findByText('No key saved')
})
