import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { RoomMember } from '@hapi/protocol/rooms'
import { RoomRecipients } from './RoomRecipients'
const api = vi.hoisted(() => ({ getRoomMessageRecipients: vi.fn(), updateRoomMessageRecipients: vi.fn() }))
vi.mock('@/lib/app-context', () => ({ useAppContext: () => ({ api }) }))
vi.mock('@/lib/room-ui', () => ({ useRoomText: () => (value: string) => value }))
afterEach(() => { cleanup(); vi.resetAllMocks() })
const members = ['Manager', 'Analyst', 'Reviewer'].map((displayName, index) => ({ id: `m${index}`, displayName, kind: index ? 'worker' : 'manager',
    provider: 'codex', state: 'ready', archivedAt: null, createdAt: index }) as RoomMember)
const mount = (explicit = false) => {
    api.getRoomMessageRecipients.mockResolvedValue({ recipients: { memberIds: ['m0'], revision: 0 } })
    api.updateRoomMessageRecipients.mockImplementation(async (_room, input) => ({ recipients: { memberIds: input.memberIds, revision: 7 } }))
    const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(<QueryClientProvider client={cache}><RoomRecipients roomId="private" members={members} targets={[members[0]!]} explicit={explicit}/></QueryClientProvider>)
}
it('styled avatar list saves each change to this Room revision, keeps the last recipient, and searches', async () => {
    mount(); fireEvent.click(screen.getByRole('button', { name: 'Message recipients' }))
    const analyst = await screen.findByRole('option', { name: /Analyst/ })
    await waitFor(() => expect(analyst).not.toBeDisabled())
    expect(screen.getByRole('option', { name: /Manager/ })).toBeDisabled()
    fireEvent.click(analyst)
    await waitFor(() => expect(api.updateRoomMessageRecipients).toHaveBeenCalledWith('private', expect.objectContaining({ expectedRevision: 0, memberIds: ['m0', 'm1'] })))
    await waitFor(() => expect(analyst).toHaveAttribute('aria-selected', 'true'))
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search Agents' }), { target: { value: 'review' } })
    expect(screen.getAllByRole('option')).toHaveLength(1)
    expect(screen.queryByRole('checkbox')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull()
})
it('select all uses the saved revision and explicit mentions stay a temporary override', async () => {
    mount(true); fireEvent.click(screen.getByRole('button', { name: 'Message recipients' }))
    const all = await screen.findByRole('button', { name: 'Select all' })
    await waitFor(() => expect(all).not.toBeDisabled()); fireEvent.click(all)
    await waitFor(() => expect(api.updateRoomMessageRecipients).toHaveBeenCalledWith('private', expect.objectContaining({ memberIds: ['m0', 'm1', 'm2'] })))
    expect(screen.getByText('Mentions apply to this message only')).toBeInTheDocument()
})
it('failed save is visible and never pretends to select the requested recipient', async () => {
    mount(); api.updateRoomMessageRecipients.mockRejectedValueOnce(Error('conflict'))
    fireEvent.click(screen.getByRole('button', { name: 'Message recipients' }))
    const analyst = await screen.findByRole('option', { name: /Analyst/ })
    await waitFor(() => expect(analyst).not.toBeDisabled()); fireEvent.click(analyst)
    await screen.findByRole('alert')
    expect(analyst).toHaveAttribute('aria-selected', 'false')
})
