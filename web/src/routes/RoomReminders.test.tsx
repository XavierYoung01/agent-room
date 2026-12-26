import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { CLAUDE_AWAITING_NATIVE_TURN_REASON, type RoomMember } from '@hapi/protocol/rooms'
import { RoomReminders } from './RoomReminders'

const api = { getRoomReminders: vi.fn(async () => ({ reminders: [] })), getRoomManagerSupervisionSummary: vi.fn(async () => ({ supervision: null })),
    cancelRoomManagerSupervision: vi.fn(), createRoomReminder: vi.fn() }
let currentUserId = 1
vi.mock('@/lib/app-context', () => ({ useAppContext: () => ({ api, user: { id: currentUserId } }) }))

beforeEach(() => {
    api.getRoomReminders.mockResolvedValue({ reminders: [] })
    api.getRoomManagerSupervisionSummary.mockResolvedValue({ supervision: null })
})
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.resetAllMocks(); localStorage.clear(); currentUserId = 1 })

function member(id: string, kind: RoomMember['kind'], displayName: string, machineId: string | null, state: RoomMember['state'] = 'ready'): RoomMember {
    return { id, kind, displayName, machineId, state, executionBackend:'native-hapi',sessionId:machineId?`native-${id}`:null } as RoomMember
}

describe('room reminder target list', () => {
    it('offers this room\'s native Manager after the workers, keeping a worker as the default', () => {
        const members = [
            member('manager-1', 'manager', 'Manager', 'web-terminal:tab-manager', 'offline'),
            member('worker-1', 'worker', 'Forecast Agent', 'web-terminal:forecast'),
            member('worker-2', 'worker', 'Detached Agent', null),
            member('worker-3', 'worker', 'Removed Agent', 'web-terminal:gone', 'removed')
        ]
        render(<QueryClientProvider client={new QueryClient()}><RoomReminders roomId="room-1" members={members} /></QueryClientProvider>)
        fireEvent.click(screen.getByRole('button', { name: 'Reminders' }))
        const picker = screen.getByRole('combobox', { name: 'Reminder agent' })
        expect(picker.textContent).toContain('Forecast Agent')
        fireEvent.click(picker)
        const options = screen.getAllByRole('option')
        expect(options.map(option => option.textContent)).toEqual(['Forecast AgentWorker', 'ManagerManager'])
        expect(options[0]!.getAttribute('aria-selected')).toBe('true')
    })

    it('still offers a Manager with a native session when it is the only target', () => {
        render(<QueryClientProvider client={new QueryClient()}><RoomReminders roomId="room-1" members={[member('manager-1', 'manager', 'Manager', 'web-terminal:tab-manager')]} /></QueryClientProvider>)
        fireEvent.click(screen.getByRole('button', { name: 'Reminders' }))
        const picker = screen.getByRole('combobox', { name: 'Reminder agent' }) as HTMLButtonElement
        expect(picker.textContent).toContain('Manager')
        expect(picker.disabled).toBe(false)
    })
})

describe('room reminder delivery and retry', () => {
    it('shows Hub acceptance separately from a pending terminal delivery', async () => {
        api.getRoomReminders.mockResolvedValueOnce({ reminders: [{
            id: 'a'.repeat(32), room_id: 'room-1', member_id: 'worker-1', message: 'Check task',
            state: 'delivered', terminal_delivery_state: 'pending', due_at: 1, created_at: 1,
            updated_at: 1, prompt_count: 1, waiting_for: null, kind: 'timer'
        }] } as never)
        render(<QueryClientProvider client={new QueryClient()}><RoomReminders roomId="room-1" members={[member('worker-1', 'worker', 'Agent', 'web-terminal:one')]} /></QueryClientProvider>)
        fireEvent.click(screen.getByRole('button', { name: 'Reminders' }))
        expect(await screen.findByText('Queued for native session')).toBeTruthy()
        expect(screen.queryByText('Queued to native session')).toBeNull()
    })

    it('keeps an uncertain terminal delivery visible without opening finished reminders', async () => {
        api.getRoomReminders.mockResolvedValueOnce({ reminders: [{
            id: 'b'.repeat(32), room_id: 'room-1', member_id: 'worker-1', message: 'Review task',
            state: 'delivered', terminal_delivery_state: 'unknown', due_at: 1, created_at: 1,
            updated_at: 1, prompt_count: 1, waiting_for: null, kind: 'timer'
        }] } as never)
        render(<QueryClientProvider client={new QueryClient()}><RoomReminders roomId="room-1" members={[member('worker-1', 'worker', 'Agent', 'web-terminal:one')]} /></QueryClientProvider>)
        fireEvent.click(screen.getByRole('button', { name: 'Reminders' }))
        expect(await screen.findByText('Native delivery needs review')).toBeTruthy()
        expect(screen.getByText('Review task')).toBeTruthy()
        expect(screen.getByText('1 active or needing review · 1 total · updates every 5 seconds')).toBeTruthy()
    })

    it('shows a bound Claude turn as waiting, then completed, without an attention badge', async () => {
        const reminder = { id: 'e'.repeat(32), room_id: 'room-1', member_id: 'worker-1',
            message: 'Continue task', state: 'delivered', terminal_delivery_state: 'unknown',
            terminal_delivery_reason: CLAUDE_AWAITING_NATIVE_TURN_REASON,
            due_at: 1, created_at: 1, updated_at: 1, prompt_count: 1, waiting_for: null, kind: 'timer' }
        api.getRoomReminders.mockResolvedValue({ reminders: [reminder] } as never)
        const queryClient = new QueryClient()
        render(<QueryClientProvider client={queryClient}><RoomReminders roomId="room-1" members={[member('worker-1', 'worker', 'Claude', 'web-terminal:one')]} /></QueryClientProvider>)
        fireEvent.click(screen.getByRole('button', { name: 'Reminders' }))
        expect(await screen.findByText('Waiting for Claude turn to finish')).toBeTruthy()
        expect(document.querySelector('button[aria-label="Reminders"]')).toBeTruthy()
        expect(screen.queryByText('Native delivery needs review')).toBeNull()
        const card = screen.getByText('Continue task').closest('article')!
        expect(card.querySelector('.text-amber-700')).toBeNull()
        api.getRoomReminders.mockResolvedValue({ reminders: [{ ...reminder, terminal_delivery_state: 'accepted', terminal_delivery_reason: null }] } as never)
        await queryClient.invalidateQueries({ queryKey: ['room-reminders', 'room-1'] })
        expect(await screen.findByText('No active reminders. 1 finished reminder is hidden.')).toBeTruthy()
        expect(screen.queryByText('Continue task')).toBeNull()
    })

    it('shows a same-turn Claude permission prompt as needing review without changing delivery state', async () => {
        api.getRoomReminders.mockResolvedValue({ reminders: [{ id: 'd'.repeat(32), room_id: 'room-1', member_id: 'worker-1',
            message: 'Continue task', state: 'delivered', terminal_delivery_state: 'unknown',
            terminal_delivery_reason: CLAUDE_AWAITING_NATIVE_TURN_REASON, terminal_delivery_attention: 'native_prompt',
            due_at: 1, created_at: 1, updated_at: 1, prompt_count: 1, waiting_for: null, kind: 'timer' }] } as never)
        render(<QueryClientProvider client={new QueryClient()}><RoomReminders roomId="room-1" members={[member('worker-1', 'worker', 'Claude', 'web-terminal:one')]} /></QueryClientProvider>)
        expect(await screen.findByRole('button', { name: 'Reminders, 1 active or needing review' })).toBeTruthy()
        fireEvent.click(screen.getByRole('button', { name: 'Reminders, 1 active or needing review' }))
        expect(await screen.findByText('Claude needs approval; inspect the native prompt')).toBeTruthy()
        expect(screen.getByText('Continue task').closest('article')?.querySelector('.text-amber-700')).toBeTruthy()
    })

    it('keeps a Claude approval-stalled wake unknown and requiring review', async () => {
        api.getRoomReminders.mockResolvedValue({ reminders: [{ id: 'f'.repeat(32), room_id: 'room-1', member_id: 'worker-1',
            message: 'Needs approval', state: 'delivered', terminal_delivery_state: 'unknown',
            terminal_delivery_reason: 'Hub restarted while native acceptance was unresolved',
            due_at: 1, created_at: 1, updated_at: 1, prompt_count: 1, waiting_for: null, kind: 'timer' }] } as never)
        render(<QueryClientProvider client={new QueryClient()}><RoomReminders roomId="room-1" members={[member('worker-1', 'worker', 'Claude', 'web-terminal:one')]} /></QueryClientProvider>)
        fireEvent.click(screen.getByRole('button', { name: 'Reminders' }))
        expect(await screen.findByText('Native delivery needs review')).toBeTruthy()
    })

    it('reuses the command ID when the same form is retried after a lost response', async () => {
        api.createRoomReminder.mockRejectedValueOnce(new Error('response lost')).mockResolvedValueOnce({ reminder: { id: 'a' } })
        render(<QueryClientProvider client={new QueryClient()}><RoomReminders roomId="room-1" members={[member('worker-1', 'worker', 'Agent', 'web-terminal:one')]} /></QueryClientProvider>)
        fireEvent.click(screen.getByRole('button', { name: 'Reminders' }))
        fireEvent.change(screen.getByLabelText('Reminder message'), { target: { value: 'Check task' } })
        fireEvent.click(screen.getByRole('button', { name: 'Schedule' }))
        await screen.findByRole('alert')
        fireEvent.click(screen.getByRole('button', { name: 'Schedule' }))
        await waitFor(() => expect(api.createRoomReminder).toHaveBeenCalledTimes(2))
        const first = api.createRoomReminder.mock.calls[0]![1]
        const second = api.createRoomReminder.mock.calls[1]![1]
        expect(first.commandId).toMatch(/^[0-9a-f-]{36}$/)
        expect(second.commandId).toBe(first.commandId)
    })
})

describe('room reminder visibility (#2219)', () => {
    const delivered = (id: string, message: string) => ({
        id: id.repeat(32), room_id: 'room-1', member_id: 'worker-1', message,
        state: 'delivered', terminal_delivery_state: 'accepted', due_at: 1, created_at: 1,
        updated_at: 1, prompt_count: 1, waiting_for: null, kind: 'timer'
    })

    it('shows a condition waiting for its script and allows cancellation', async () => {
        api.getRoomReminders.mockResolvedValue({ reminders: [{
            ...delivered('a', 'Check watched process'), kind: 'condition',
            state: 'waiting', due_at: 0, prompt_count: 0, terminal_delivery_state: null
        }] } as never)
        render(<QueryClientProvider client={new QueryClient()}><RoomReminders roomId="room-1" members={[member('worker-1', 'worker', 'Agent', 'web-terminal:one')]} /></QueryClientProvider>)
        fireEvent.click(screen.getByRole('button', { name: /Reminders/ }))
        expect(await screen.findByText('Check watched process')).toBeTruthy()
        expect(screen.getAllByText('Waiting for script signal').length).toBeGreaterThan(0)
        expect(screen.getByRole('button', { name: 'Cancel' })).toBeTruthy()
    })

    it('keeps an explicitly saved visible choice and hiding says how many are hidden', async () => {
        localStorage.setItem('agent-room.hide-finished.v1.1.room-1','0')
        // The live room had only delivered reminders, so the old default showed an empty queue.
        api.getRoomReminders.mockResolvedValue({ reminders: [delivered('c', 'Smoke reminder'), delivered('d', 'Owner reminder')] } as never)
        render(<QueryClientProvider client={new QueryClient()}><RoomReminders roomId="room-1" members={[member('worker-1', 'worker', 'Agent', 'web-terminal:one')]} /></QueryClientProvider>)
        fireEvent.click(screen.getByRole('button', { name: 'Reminders' }))
        expect(await screen.findByText('Smoke reminder')).toBeTruthy()
        expect(screen.getByText('Owner reminder')).toBeTruthy()
        expect(screen.getAllByText('Queued to native session')).toHaveLength(2)
        expect(screen.queryByText(/No active reminders/)).toBeNull()
        fireEvent.click(screen.getByRole('switch', { name: 'Hide finished' }))
        expect(screen.queryByText('Smoke reminder')).toBeNull()
        expect(screen.getByText('No active reminders. 2 finished reminders are hidden.')).toBeTruthy()
    })

    it('says plainly when the room has no reminders at all', async () => {
        api.getRoomReminders.mockResolvedValue({ reminders: [] } as never)
        render(<QueryClientProvider client={new QueryClient()}><RoomReminders roomId="room-1" members={[member('worker-1', 'worker', 'Agent', 'web-terminal:one')]} /></QueryClientProvider>)
        fireEvent.click(screen.getByRole('button', { name: 'Reminders' }))
        expect(await screen.findByText('No reminders in this room yet.')).toBeTruthy()
    })
})

describe('Manager supervision and scoped reminder preference (#2651)', () => {
    const delivered = { id: 'c'.repeat(32), room_id: 'room-1', member_id: 'worker-1', message: 'Finished reminder',
        state: 'delivered', terminal_delivery_state: 'accepted', due_at: 1, created_at: 1, updated_at: 1,
        prompt_count: 1, waiting_for: null, kind: 'timer' }
    const active = { id: 'a'.repeat(32), state: 'active', cycle: 3, nextWakeAt: Date.now() + 60_000,
        lastRoundAt: Date.now(), lastWakeState: 'queued', lastDeliveryState: 'accepted', endedAt: null, endReason: null }
    const mount = (roomId = 'room-1') => render(<QueryClientProvider client={new QueryClient()}>
        <RoomReminders roomId={roomId} members={[member('worker-1', 'worker', 'Agent', 'web-terminal:one')]} />
    </QueryClientProvider>)

    it('shows one active task after several rounds; terminal acceptance never marks it finished', async () => {
        api.getRoomManagerSupervisionSummary.mockResolvedValue({ supervision: active } as never)
        mount()
        fireEvent.click(screen.getByRole('button', { name: /Reminders/ }))
        expect(await screen.findByText('One continuing task; a delivered round does not finish supervision.')).toBeTruthy()
        expect(screen.getByText(/Latest round #3/).textContent).toContain('Native session accepted the wake')
        expect(screen.getByText(/Next round:/)).toBeTruthy()
        expect(screen.getAllByText('Manager supervision')).toHaveLength(1)
        expect(document.querySelector('button[aria-expanded="true"][aria-label^="Reminders"]')?.getAttribute('aria-label')).toBe('Reminders')
        expect(screen.getByRole('button', { name: 'Cancel supervision' })).toBeTruthy()
        fireEvent.click(screen.getByRole('switch', { name: 'Hide finished' }))
        expect(screen.getByText('One continuing task; a delivered round does not finish supervision.')).toBeTruthy()
    })

    it('shows cancellation under explicit visible preference, without creating a Monitor reminder', async () => {
        localStorage.setItem('agent-room.hide-finished.v1.1.room-1','0')
        api.getRoomManagerSupervisionSummary.mockResolvedValue({ supervision: { ...active, state: 'cancelled', nextWakeAt: null, endedAt: Date.now(), endReason: 'cancelled' } } as never)
        mount()
        fireEvent.click(screen.getByRole('button', { name: 'Reminders' }))
        expect(await screen.findByText(/Cancelled ·/)).toBeTruthy()
        expect(screen.getByText('No reminders in this room yet.')).toBeTruthy()
        fireEvent.click(screen.getByRole('switch', { name: 'Hide finished' }))
        expect(screen.getByText('Finished Manager supervision is hidden.')).toBeTruthy()
    })

    it('cancels the exact supervision and keeps command identity on retry', async () => {
        api.getRoomManagerSupervisionSummary.mockResolvedValue({ supervision: active } as never)
        mount()
        fireEvent.click(screen.getByRole('button', { name: /Reminders/ }))
        expect(await screen.findByText('One continuing task; a delivered round does not finish supervision.')).toBeTruthy()
        api.cancelRoomManagerSupervision.mockRejectedValueOnce(new Error('Temporary failure')).mockResolvedValueOnce({})
        fireEvent.click(screen.getByRole('button', { name: 'Cancel supervision' }))
        expect(await screen.findByRole('alert')).toHaveProperty('textContent', 'Temporary failure')
        fireEvent.click(screen.getByRole('button', { name: 'Cancel supervision' }))
        await waitFor(() => expect(api.cancelRoomManagerSupervision).toHaveBeenCalledTimes(2))
        const args = api.cancelRoomManagerSupervision.mock.calls[0]!
        expect(args.slice(0, 2)).toEqual(['room-1', active.id])
        expect(args[2]).toMatch(/^[0-9a-f-]{36}$/)
        expect(api.cancelRoomManagerSupervision.mock.calls[1]).toEqual(args)

    })

    it('defaults on and preserves an explicit off across remounts while isolating room and user', async () => {
        api.getRoomReminders.mockResolvedValue({ reminders: [delivered] } as never)
        const first=mount();fireEvent.click(screen.getByRole('button',{name:'Reminders'}))
        expect(await screen.findByText('No active reminders. 1 finished reminder is hidden.')).toBeTruthy()
        expect(screen.getByRole('switch',{name:'Hide finished'}).getAttribute('aria-checked')).toBe('true')
        fireEvent.click(screen.getByRole('switch',{name:'Hide finished'}));expect(await screen.findByText('Finished reminder')).toBeTruthy()
        first.unmount();const same=mount();fireEvent.click(screen.getByRole('button',{name:'Reminders'}))
        expect(screen.getByRole('switch',{name:'Hide finished'}).getAttribute('aria-checked')).toBe('false')
        expect(await screen.findByText('Finished reminder')).toBeTruthy();same.unmount()
        const otherRoom=mount('room-2');fireEvent.click(screen.getByRole('button',{name:'Reminders'}));expect(screen.getByRole('switch',{name:'Hide finished'}).getAttribute('aria-checked')).toBe('true');otherRoom.unmount()
        currentUserId=2;mount();fireEvent.click(screen.getByRole('button',{name:'Reminders'}));expect(screen.getByRole('switch',{name:'Hide finished'}).getAttribute('aria-checked')).toBe('true')
    })

    it('defaults on when storage is unavailable and allows an in-memory change',async()=>{
        vi.spyOn(Storage.prototype,'getItem').mockImplementation(()=>{throw new Error('Storage blocked')})
        vi.spyOn(Storage.prototype,'setItem').mockImplementation(()=>{throw new Error('Storage blocked')})
        mount();fireEvent.click(screen.getByRole('button',{name:'Reminders'}));expect(screen.getByRole('switch',{name:'Hide finished'}).getAttribute('aria-checked')).toBe('true')
        fireEvent.click(screen.getByRole('switch',{name:'Hide finished'}));expect(screen.getByRole('switch',{name:'Hide finished'}).getAttribute('aria-checked')).toBe('false')
    })
})
