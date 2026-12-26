import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { I18nProvider } from '@/lib/i18n-context'
import SettingsRoomPage from './room'

const f = vi.hoisted(() => ({ roomId: 'room-a' as string | undefined, get: vi.fn(), put: vi.fn(), native: vi.fn(), machines: vi.fn() }))
vi.mock('@tanstack/react-router', () => ({ useLocation: () => f.roomId }))
vi.mock('@/lib/app-context', () => ({ useAppContext: () => ({ api: { getRoomSettings: f.get, updateRoomSettings: f.put, nativeRoom: f.native, getMachines: f.machines } }) }))
afterEach(cleanup)
beforeEach(() => {
    f.roomId = 'room-a'
    f.get.mockReset(); f.put.mockReset()
    f.native.mockReset().mockResolvedValue({ members: [], operations: [] })
    f.machines.mockReset().mockResolvedValue({ localRoomRunnerId: 'runner' })
    localStorage.clear()
})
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

test('Room Settings restarts online eligible Agents in order and leaves other members alone', async () => {
    f.get.mockResolvedValue({ settings: { autoSupervision: false, revision: 2 } })
    const agent = (id: string) => ({ id, displayName: id, sessionId: id+'-session', controlEpoch: 4,
        executionBackend: 'native-hapi', state: 'ready', session: { active: true }, profile: { archivedAt: null as number|null } })
    const agents = [
        agent('manager'),
        agent('worker'),
        { ...agent('archived'), profile: { archivedAt: 12 } },
        { ...agent('offline'), state: 'offline', session: { active: false } },
    ]
    f.native.mockImplementation(async (_room: string, path: string) => {
        if (path === 'state') return { members: agents.slice(), operations: [] }
        const [, id, action] = path.split('/')
        const index = agents.findIndex(item => item.id === id)
        if (index < 0) throw new Error('Unexpected target')
        const member = agents[index]!
        if (action === 'stop') {
            agents[index] = { ...member, state: 'offline', controlEpoch: member.controlEpoch + 1, session: { active: false } }
            return { state: 'stopped', action: 'stop' }
        }
        if (action === 'resume') {
            agents[index] = { ...member, state: 'ready', session: { active: true } }
            return { member: agents[index] }
        }
        throw new Error('Unexpected action')
    })
    mount()
    fireEvent.click(await screen.findByRole('button', { name: 'Restart all (2)' }))
    expect(f.native.mock.calls.every(call=>call[1] === 'state')).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Restart all' }))
    await screen.findByText(/Restarted 2.*Skipped 0.*Needs attention 0/)
    expect(f.native.mock.calls.filter(call=>call[1] !== 'state').map(call=>[call[0], call[1], call[2].expectedControlEpoch])).toEqual([
        ['room-a', 'agents/manager/stop', 4],
        ['room-a', 'agents/manager/resume', 5],
        ['room-a', 'agents/worker/stop', 4],
        ['room-a', 'agents/worker/resume', 5],
    ])
})
