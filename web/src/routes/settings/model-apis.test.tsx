import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { I18nProvider } from '@/lib/i18n-context'
import SettingsModelApisPage from './model-apis'
const f = vi.hoisted(() => ({ getModelApis: vi.fn(), saveModelApi: vi.fn(), deleteModelApi: vi.fn() }))
vi.mock('@/lib/app-context', () => ({ useAppContext: () => ({ api: f }) }))
afterEach(() => { cleanup(); vi.clearAllMocks(); localStorage.clear() })
function mount() {
    const cache = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
    return render(<QueryClientProvider client={cache}><I18nProvider><SettingsModelApisPage/></I18nProvider></QueryClientProvider>)
}
it('adds, edits without revealing/replacing a saved key, and explicitly removes it', async () => {
    let apis: any[] = []
    f.getModelApis.mockImplementation(async () => ({ apis }))
    f.saveModelApi.mockImplementation(async (_id, input) => { apis = [{ id: 'saved', ...input, apiKey: undefined, keySaved: input.apiKey === '' ? false : true }] })
    mount(); await screen.findByText('No saved APIs')
    fireEvent.click(screen.getByRole('button', { name: '+ Add' }))
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Qwen' } })
    fireEvent.change(screen.getByLabelText('Base URL'), { target: { value: 'https://example.com/v1' } })
    fireEvent.change(screen.getByLabelText('API Token'), { target: { value: 'private-key' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(screen.queryByText('Add API')).toBeNull())
    expect(f.saveModelApi).toHaveBeenCalledWith(null, { name: 'Qwen', baseUrl: 'https://example.com/v1', apiKey: 'private-key' })
    fireEvent.click(await screen.findByRole('button', { name: /Qwen.*Token saved/ }))
    expect(screen.getByLabelText('API Token')).toHaveValue('')
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Renamed' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(f.saveModelApi).toHaveBeenLastCalledWith('saved', { name: 'Renamed', baseUrl: 'https://example.com/v1' }))
    fireEvent.click(await screen.findByRole('button', { name: /Renamed.*Token saved/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Remove Token' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(f.saveModelApi).toHaveBeenLastCalledWith('saved', { name: 'Renamed', baseUrl: 'https://example.com/v1', apiKey: '' }))
})
it('requires confirmation for deletion and keeps a failed edit open', async () => {
    f.getModelApis.mockResolvedValue({ apis: [{ id: 'saved', name: 'Qwen', baseUrl: 'https://example.com/v1', keySaved: true }] })
    f.deleteModelApi.mockResolvedValue({ deleted: true }); f.saveModelApi.mockRejectedValue(new Error('connection failed'))
    mount(); fireEvent.click(await screen.findByRole('button', { name: /Qwen.*Token saved/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Save' })); await screen.findByRole('alert')
    expect(screen.getByText('Edit API')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    fireEvent.click(screen.getByRole('button', { name: 'Delete Qwen' }))
    expect(f.deleteModelApi).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(f.deleteModelApi).toHaveBeenCalledWith('saved'))
})
