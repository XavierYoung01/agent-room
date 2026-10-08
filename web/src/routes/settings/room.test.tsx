import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { I18nProvider } from '@/lib/i18n-context'
import SettingsRoomPage from './room'

const f = vi.hoisted(() => ({ roomId: 'room-a' as string | undefined, get: vi.fn(), put: vi.fn() }))
vi.mock('@tanstack/react-router', () => ({ useLocation: () => f.roomId }))
vi.mock('@/lib/app-context', () => ({ useAppContext: () => ({ api: { getRoomSettings: f.get, updateRoomSettings: f.put } }) }))
afterEach(cleanup)
beforeEach(() => { f.roomId = 'room-a'; f.get.mockReset(); f.put.mockReset(); localStorage.clear() })
function mount() {
    const cache = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
    const element = () => <I18nProvider><QueryClientProvider client={cache}><SettingsRoomPage /></QueryClientProvider></I18nProvider>
    return { cache, ...render(element()), element }
}

test('concise Room switch persists, waits for server success, and recovers server state on conflict', async () => {
    let state = { autoSupervision: true, revision: 0 }
    f.get.mockImplementation(async () => ({ settings: state }))
    f.put.mockImplementation(async (_room: string, input: { autoSupervision: boolean }) => {
        state = { autoSupervision: input.autoSupervision, revision: 12 }; return { settings: state }
    })
    const view = mount()
    const toggle = await screen.findByRole('switch', { name: 'Automatic supervision' })
    expect((toggle as HTMLInputElement).checked).toBe(true)
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull()
    fireEvent.click(toggle)
    await waitFor(() => expect((toggle as HTMLInputElement).checked).toBe(false))
    expect(f.put).toHaveBeenCalledWith('room-a', { commandId: expect.any(String), expectedRevision: 0, autoSupervision: false })
    view.unmount(); mount()
    expect((await screen.findByRole('switch') as HTMLInputElement).checked).toBe(false)
    f.put.mockRejectedValueOnce(new Error('Room settings changed; refresh and try again'))
    fireEvent.click(screen.getByRole('switch'))
    await screen.findByRole('alert')
    await waitFor(() => expect(f.get.mock.calls.length).toBeGreaterThan(2))
    expect((screen.getByRole('switch') as HTMLInputElement).checked).toBe(false)
})

test('Room identity remains bound to an in-flight save when navigating to a different Room', async () => {
    f.get.mockImplementation(async (room: string) => ({ settings: { autoSupervision: room === 'room-a', revision: 0 } }))
    let finish!: (data: { settings: { autoSupervision: boolean; revision: number } }) => void
    f.put.mockImplementation(() => new Promise(resolve => { finish = resolve }))
    const view = mount(); fireEvent.click(await screen.findByRole('switch'))
    await waitFor(() => expect(f.put).toHaveBeenCalledTimes(1))
    f.roomId = 'room-b'; view.rerender(view.element())
    await waitFor(() => expect(f.get).toHaveBeenCalledWith('room-b'))
    finish({ settings: { autoSupervision: true, revision: 42 } })
    await waitFor(() => expect(view.cache.getQueryData(['room-settings', 'room-a'])).toEqual({ settings: { autoSupervision: true, revision: 42 } }))
    expect(view.cache.getQueryData(['room-settings', 'room-b'])).toEqual({ settings: { autoSupervision: false, revision: 0 } })
})

test('no Room context does not request or mutate any Room; language remains shared', async () => {
    f.roomId = undefined; mount()
    expect(screen.getByText('Choose a Room')).toBeTruthy()
    expect(f.get).not.toHaveBeenCalled(); expect(screen.queryByRole('switch')).toBeNull()
    cleanup(); f.roomId = 'room-a'; localStorage.setItem('hapi-lang', 'zh-CN')
    f.get.mockResolvedValue({ settings: { autoSupervision: false, revision: 2 } }); mount()
    expect(await screen.findByRole('switch', { name: '自动监督' })).toBeTruthy()
    expect(screen.getByText('房间设置')).toBeTruthy()
    expect(f.put).not.toHaveBeenCalled()
})
