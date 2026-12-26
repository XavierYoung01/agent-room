import { useRoomText } from '@/lib/room-ui'
import { useRef, useState, type FormEvent, type KeyboardEvent } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import * as Popover from '@radix-ui/react-popover'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { isClaudeAwaitingNativeTurn, type RoomManagerSupervisionSummary, type RoomMember, type RoomReminder, type RoomScheduledReminder } from '@hapi/protocol/rooms'
import { useAppContext } from '@/lib/app-context'
import { queryKeys } from '@/lib/query-keys'
import { CheckIcon, ChevronDownIcon, ScheduleIcon } from '@/components/icons'

const activeStates = new Set(['waiting', 'armed', 'delivering'])
const unsettledTerminalStates = new Set(['pending', 'sending', 'unknown', 'failed', 'unavailable'])
const hideFinishedKey = (userId: number | undefined, roomId: string) => userId == null ? null : `agent-room.hide-finished.v1.${userId}.${roomId}`
function readHideFinished(key: string | null): boolean {
    if (!key || typeof window === 'undefined') return true
    try { return window.localStorage.getItem(key) !== '0' } catch { return true }
}
function writeHideFinished(key: string | null, value: boolean): void {
    if (!key || typeof window === 'undefined') return
    try { window.localStorage.setItem(key, value ? '1' : '0') } catch { /* Private mode still permits the in-memory choice. */ }
}

function needsAttention(reminder: RoomReminder): boolean {
    if (isClaudeAwaitingNativeTurn(reminder.terminal_delivery_state, reminder.terminal_delivery_reason))
        return reminder.terminal_delivery_attention != null
    return activeStates.has(reminder.state) || (reminder.terminal_delivery_state != null && unsettledTerminalStates.has(reminder.terminal_delivery_state))
}

/** Styled single choice of the reminder's target agent (replaces the native select). */
function ReminderAgentPicker({ targets, value, onChange }: { targets: RoomMember[]; value: string; onChange: (memberId: string) => void }) {
    const rt = useRoomText()
    const [open, setOpen] = useState(false)
    const trigger = useRef<HTMLButtonElement>(null)
    const list = useRef<HTMLDivElement>(null)
    const selected = targets.find(member => member.id === value)
    const role = (member: RoomMember) => member.kind === 'manager' ? 'Manager' : 'Worker'
    const choose = (memberId: string) => { onChange(memberId); setOpen(false); trigger.current?.focus() }
    const move = (event: KeyboardEvent<HTMLDivElement>) => {
        if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
        const options = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="option"]')]
        if (!options.length) return
        event.preventDefault()
        const current = options.indexOf(document.activeElement as HTMLButtonElement)
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? options.length - 1
            : event.key === 'ArrowDown' ? (current + 1) % options.length : (current - 1 + options.length) % options.length
        options[next]?.focus()
    }
    return <Popover.Root open={open} onOpenChange={setOpen}>
        <Popover.Trigger asChild><button ref={trigger} type="button" role="combobox" aria-label={rt("Reminder agent")} aria-haspopup="listbox" aria-expanded={open} disabled={!targets.length}
            className="ui-field mt-2 flex items-center gap-2 text-left">
            <span className="min-w-0 flex-1 truncate">{selected?.displayName ?? 'No agent available'}</span>
            {selected ? <span className="shrink-0 rounded-full bg-[var(--app-subtle-bg)] px-2 py-0.5 text-xs font-medium text-[var(--app-hint)]">{role(selected)}</span> : null}
            <ChevronDownIcon className={`h-4 w-4 shrink-0 text-[var(--app-hint)] transition ${open ? 'rotate-180' : ''}`} />
        </button></Popover.Trigger>
        <Popover.Portal><Popover.Content ref={list} align="start" sideOffset={6} onKeyDown={move}
            onOpenAutoFocus={event => { event.preventDefault(); (list.current?.querySelector<HTMLButtonElement>('[aria-selected="true"]') ?? list.current?.querySelector<HTMLButtonElement>('[role="option"]'))?.focus() }}
            onCloseAutoFocus={event => { event.preventDefault(); trigger.current?.focus() }}
            className="z-[60] w-[var(--radix-popover-trigger-width)] max-w-[calc(100vw-2rem)] overflow-hidden ui-dialog p-1">
            <div role="listbox" aria-label={rt("Reminder agent")} className="app-scroll-y max-h-[50vh] overflow-y-auto">
                {targets.map(member => <button key={member.id} type="button" role="option" aria-selected={member.id === value} onClick={() => choose(member.id)}
                    className={`flex min-h-11 w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-sm transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)] ${member.id === value ? 'bg-[var(--app-subtle-bg)] font-semibold text-[var(--app-fg)]' : 'hover:bg-[var(--app-subtle-bg)]'}`}>
                    <span className="flex h-4 w-4 shrink-0 items-center justify-center text-[var(--app-fg)]">{member.id === value ? <CheckIcon className="h-4 w-4" /> : null}</span>
                    <span className="min-w-0 flex-1 truncate">{member.displayName}</span>
                    <span className="shrink-0 text-[11px] font-medium text-[var(--app-hint)]">{role(member)}</span>
                </button>)}
            </div>
        </Popover.Content></Popover.Portal>
    </Popover.Root>
}

/** Styled on/off switch that keeps checkbox semantics for assistive technology. */
function HideFinishedSwitch({ checked, onChange }: { checked: boolean; onChange: (checked: boolean) => void }) {
    const rt = useRoomText()
    return <button type="button" role="switch" aria-checked={checked} aria-label={rt("Hide finished")} onClick={() => onChange(!checked)}
        className="group flex min-h-9 shrink-0 items-center gap-2 whitespace-nowrap rounded-lg px-1 text-xs font-medium text-[var(--app-hint)] outline-none transition hover:text-[var(--app-fg)] focus-visible:ring-2 focus-visible:ring-[var(--app-link)]">
        <span aria-hidden="true" className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition ${checked ? 'border-[var(--app-button)] bg-[var(--app-button)]' : 'border-[var(--app-border)] bg-[var(--app-subtle-bg)] group-hover:border-[var(--app-hint)]'}`}>
            <span className={`absolute h-4 w-4 rounded-full bg-[var(--app-button-text)] shadow-sm transition-transform ${checked ? 'translate-x-4' : 'translate-x-0.5'}`} />
        </span>
        {rt("Hide finished")}</button>
}

function reminderTime(seconds: number): string {
    return new Date(seconds * 1000).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })
}

function SupervisionRow({ supervision, roomId, members }: { supervision: RoomManagerSupervisionSummary; roomId: string; members: RoomMember[] }) {
    const rt = useRoomText()
    const { api } = useAppContext()
    const cache = useQueryClient()
    const commandId = useRef(crypto.randomUUID())
    const cancel = useMutation({ mutationFn: () => api.cancelRoomManagerSupervision(roomId, supervision.id, commandId.current),
        onSuccess: async () => { await Promise.all([
            cache.invalidateQueries({ queryKey: queryKeys.roomManagerSupervision(roomId) }),
            cache.invalidateQueries({ queryKey: queryKeys.room(roomId) })
        ]) } })
    const held = members.find(member => member.kind === 'manager' && member.state !== 'removed')?.automationHeld

    const delivery = supervision.lastWakeState === 'deferred' ? (held ? 'Manager is under your control; release control to receive Room messages' : 'Manager wake deferred') :
        supervision.lastDeliveryState === 'accepted' ? 'Native session accepted the wake' :
        supervision.lastDeliveryState === 'pending' || supervision.lastDeliveryState === 'sending' ? 'Manager wake queued for native session' :
        supervision.lastDeliveryState ? `Manager wake ${supervision.lastDeliveryState}` : 'No Manager wake recorded'
    return <article data-supervision-state={supervision.state} className="rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] p-4">
        <div className="flex flex-wrap items-start justify-between gap-2"><h4 className="text-sm font-semibold">{rt("Manager supervision")}</h4><span className="rounded-full bg-[var(--app-subtle-bg)] px-2.5 py-1 text-[11px] font-semibold capitalize">{supervision.state}</span></div>
        <p className="mt-2 text-xs text-[var(--app-hint)]">{rt("One continuing task; a delivered round does not finish supervision.")}</p>
        {supervision.state === 'active' && supervision.nextWakeAt != null ? <p className="mt-2 text-xs">{rt("Next round:")}<time>{new Date(supervision.nextWakeAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}</time></p> : null}
        <p className="mt-1 text-xs">{supervision.cycle ? `Latest round #${supervision.cycle}` : rt("No round yet")}{supervision.lastRoundAt ? ` · ${new Date(supervision.lastRoundAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })} · ${delivery}` : ''}</p>
        {supervision.state !== 'active' ? <p className="mt-1 text-xs text-[var(--app-hint)]">{supervision.state === 'cancelled' ? rt("Cancelled") : rt("Stopped")}{supervision.endedAt ? ` · ${new Date(supervision.endedAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}` : ''}{supervision.endReason ? ` · ${supervision.endReason}` : ''}</p> : null}
        {supervision.state === 'active' ? <div className="mt-3 flex justify-end"><button type="button" className="ui-button" disabled={cancel.isPending} onClick={() => cancel.mutate()}>{rt("Cancel supervision")}</button></div> : null}
        {cancel.error ? <p role="alert" className="mt-2 text-xs text-red-600">{cancel.error.message}</p> : null}
    </article>
}

function ReminderRow({ reminder, roomId, members }: { reminder: RoomReminder; roomId: string; members: RoomMember[] }) {
    const rt = useRoomText()
    const { api } = useAppContext()
    const queryClient = useQueryClient()
    const [expanded, setExpanded] = useState(false)
    const detail = useQuery({ queryKey: ['room-reminder-detail', roomId, reminder.id], queryFn: () => api.getRoomReminder(roomId, reminder.id), enabled: expanded })
    const cancel = useMutation({
        mutationFn: () => api.cancelRoomReminder(roomId, reminder.id),
        onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKeys.roomReminders(roomId) })
    })
    const member = members.find(item => item.id === reminder.member_id)
    const terminal = reminder.terminal_delivery_state
    const awaitingNativeTurn = isClaudeAwaitingNativeTurn(terminal, reminder.terminal_delivery_reason)
    const nativeAttention = awaitingNativeTurn ? reminder.terminal_delivery_attention : null
    const label = terminal === 'accepted' ? 'Queued to native session' :
        terminal === 'pending' || terminal === 'sending' ? 'Queued for native session' :
        terminal === 'canceled' ? 'Session delivery canceled' :
        nativeAttention === 'native_prompt' || nativeAttention === 'waiting_approval' ? 'Claude needs approval; inspect the native prompt' :
        nativeAttention === 'waiting_user' ? 'Claude needs input; open its conversation' :
        nativeAttention === 'stalled' ? 'Claude turn has not completed; open its conversation' :
        awaitingNativeTurn ? 'Waiting for Claude turn to finish' :
        terminal === 'unknown' || terminal === 'failed' || terminal === 'unavailable' ? 'Native delivery needs review' :
        reminder.state === 'waiting' ? 'Waiting for script signal' :
        reminder.state === 'delivered' ? 'Accepted by Room' : reminder.state
    const statusColor = terminal === 'accepted' ? 'text-emerald-700 bg-emerald-500/10 dark:text-emerald-300' :
        reminder.state === 'stale' || nativeAttention || (terminal === 'unknown' && !awaitingNativeTurn) || terminal === 'failed' || terminal === 'unavailable' ? 'text-amber-700 bg-amber-500/10 dark:text-amber-300' :
        reminder.state === 'cancelled' ? 'text-[var(--app-hint)] bg-[var(--app-subtle-bg)]' :
        'text-blue-700 bg-blue-500/10 dark:text-blue-300'
    return <article data-reminder-state={reminder.state} className={`rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] p-4${needsAttention(reminder) ? '' : ' opacity-75'}`}>
        <div className="flex items-start justify-between gap-3"><div className="min-w-0"><p className="whitespace-pre-wrap break-words text-sm font-semibold leading-6">{reminder.message}</p><p className="mt-1 text-xs text-[var(--app-hint)]">{rt("To")}{member?.displayName ?? 'Former member'} · {reminder.state === 'waiting' ? 'Waiting for script signal' : `Not before ${reminderTime(reminder.due_at)}`}</p></div><span className={`shrink-0 rounded-full px-2.5 py-1 text-[11px] font-semibold ${statusColor}`}>{label}</span></div>
        {reminder.waiting_for ? <p className="mt-3 rounded-lg bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-200">{reminder.waiting_for}</p> : null}
        <div className="mt-3 flex items-center gap-3 text-xs"><button type="button" onClick={() => setExpanded(value => !value)} className="font-semibold text-[var(--app-link)] hover:underline">{expanded ? rt("Hide timeline") : rt("View timeline")}</button>{activeStates.has(reminder.state) ? <button type="button" onClick={() => cancel.mutate()} disabled={cancel.isPending} className="font-semibold text-red-600 hover:underline disabled:opacity-50">{rt("Cancel")}</button> : null}</div>
        {cancel.error ? <p role="alert" className="mt-2 text-xs text-red-600">{cancel.error.message}</p> : null}
        {expanded ? <div className="mt-4 border-t border-[var(--app-border)] pt-3">{detail.isLoading ? <p className="text-xs text-[var(--app-hint)]">{rt("Loading timeline…")}</p> : detail.error ? <p role="alert" className="text-xs text-red-600">{detail.error.message}</p> : <ol className="space-y-2">{detail.data?.reminder.events?.map((event, index) => <li key={`${event.at}-${index}`} className="flex gap-3 text-xs"><time className="shrink-0 text-[var(--app-hint)]">{reminderTime(event.at)}</time><span className="min-w-0"><strong className="capitalize">{event.type}</strong>{event.detail?.reason ? ` · ${String(event.detail.reason)}` : null}{event.detail?.error ? ` · ${String(event.detail.error)}` : null}</span></li>)}</ol>}</div> : null}
    </article>
}

export function RoomReminders({ roomId, members, triggerClassName, iconOnly = false }: { roomId: string; members: RoomMember[]; triggerClassName?: string; iconOnly?: boolean }) {
    const rt = useRoomText()
    const { api, user } = useAppContext()
    const queryClient = useQueryClient()
    const [open, setOpen] = useState(false)
    const [memberId, setMemberId] = useState('')
    const [message, setMessage] = useState('')
    const [delay, setDelay] = useState('30')
    // The preference belongs to this signed-in user in this room, including across remounts.
    const preferenceKey = hideFinishedKey(user?.id, roomId)
    const [hideChoice, setHideChoice] = useState<{ key: string | null; value: boolean }>({ key: preferenceKey, value: readHideFinished(preferenceKey) })
    const hideFinished = hideChoice.key === preferenceKey ? hideChoice.value : readHideFinished(preferenceKey)
    const setHideFinished = (value: boolean) => { writeHideFinished(preferenceKey, value); setHideChoice({ key: preferenceKey, value }) }
    const retry = useRef<{ signature: string; commandId: string } | null>(null)
    // Workers first so the default choice is unchanged; this room's Manager is listed last.
    const reachable = members.filter(member => member.state !== 'removed' && member.executionBackend === 'native-hapi' && !!member.sessionId)
    const targets = [...reachable.filter(member => member.kind === 'worker'), ...reachable.filter(member => member.kind === 'manager')]
    const selectedMember = targets.some(member => member.id === memberId) ? memberId : targets[0]?.id ?? ''
    const reminders = useQuery({ queryKey: queryKeys.roomReminders(roomId), queryFn: () => api.getRoomReminders(roomId), refetchInterval: open ? 5_000 : 15_000 })
    const supervision = useQuery({ queryKey: queryKeys.roomManagerSupervision(roomId), queryFn: () => api.getRoomManagerSupervisionSummary(roomId), refetchInterval: open ? 5_000 : 15_000 })
    const create = useMutation({
        mutationFn: (request: RoomScheduledReminder) => api.createRoomReminder(roomId, request),
        onSuccess: () => { retry.current = null; setMessage(''); void queryClient.invalidateQueries({ queryKey: queryKeys.roomReminders(roomId) }) }
    })
    const submit = (event: FormEvent) => {
        event.preventDefault()
        if (!selectedMember || !message.trim() || !Number(delay)) return
        const request = { memberId: selectedMember, message: message.trim(), afterSeconds: Math.round(Number(delay) * 60) }
        const signature = JSON.stringify({ roomId, ...request })
        if (retry.current?.signature !== signature) retry.current = { signature, commandId: crypto.randomUUID() }
        create.mutate({ ...request, commandId: retry.current.commandId })
    }
    const all = reminders.data?.reminders ?? []
    const visible = all.filter(reminder => !hideFinished || needsAttention(reminder) || isClaudeAwaitingNativeTurn(reminder.terminal_delivery_state, reminder.terminal_delivery_reason))
    const activeCount = (reminders.data?.reminders ?? []).filter(needsAttention).length
    return <Dialog.Root open={open} onOpenChange={setOpen}>
        <Dialog.Trigger asChild><button type="button" aria-label={activeCount ? `Reminders, ${activeCount} active or needing review` : rt("Reminders")} aria-expanded={open} className={triggerClassName ?? 'ui-button relative'}>{iconOnly ? <ScheduleIcon className="h-5 w-5" /> : rt("Reminders")}{activeCount ? <span aria-hidden={iconOnly ? 'true' : undefined} className={`${iconOnly ? 'absolute -right-1 -top-1 min-w-4 text-center' : 'ml-2'} rounded-full bg-[var(--app-secondary-bg)] px-1 py-0.5 text-xs font-medium text-[var(--app-fg)]`}>{activeCount}</span> : null}</button></Dialog.Trigger>
        <Dialog.Portal>
            <Dialog.Overlay className="fixed inset-0 z-40 bg-slate-950/60 backdrop-blur-[3px]" />
            <Dialog.Content className="ui-inset-dialog fixed inset-x-3 bottom-3 top-3 z-50 mx-auto flex max-w-[760px] flex-col overflow-hidden ui-dialog sm:inset-y-[7vh]">
                <header className="flex shrink-0 items-start justify-between gap-4 border-b border-[var(--app-border)] p-5"><div><Dialog.Title className="ui-dialog-title">{rt("Room reminders")}</Dialog.Title><Dialog.Description className="mt-1 text-xs text-[var(--app-hint)]">{rt("Reminders and Manager supervision for this Room.")}</Dialog.Description></div><Dialog.Close className="ui-icon-button" aria-label={rt("Close reminders")}>×</Dialog.Close></header>
                <div className="app-scroll-y ui-form flex-1 overflow-y-auto p-5"><form onSubmit={submit} className="rounded-xl border border-[var(--app-border)] p-4"><h3 className="text-sm font-semibold">{rt("Schedule a reminder")}</h3><div className="mt-4 grid gap-3 sm:grid-cols-[minmax(0,1fr)_11rem]"><div className="text-xs font-medium text-[var(--app-hint)]">Agent<ReminderAgentPicker targets={targets} value={selectedMember} onChange={setMemberId} /></div><label className="text-xs font-medium text-[var(--app-hint)]">{rt("In minutes")}<input aria-label={rt("Reminder delay in minutes")} type="number" inputMode="numeric" min="1" max="525600" step="1" value={delay} onChange={event => setDelay(event.target.value)} className="ui-field mt-2" /></label></div><label className="mt-3 block text-xs font-medium text-[var(--app-hint)]">{rt("Message")}<input aria-label={rt("Reminder message")} type="text" maxLength={2000} value={message} onChange={event => setMessage(event.target.value)} placeholder={rt("What should this agent do when the reminder arrives?")} className="ui-field mt-2" /></label><div className="mt-3 flex items-center justify-between gap-3"><span className="text-xs text-[var(--app-hint)]">{targets.length ? rt("The reminder and any reply will be visible in this room.") : rt("Add a running agent to schedule a reminder.")}</span><button disabled={!targets.length || !message.trim() || !Number(delay) || create.isPending} className="ui-button ui-button-primary shrink-0">{create.isPending ? rt("Scheduling…") : rt("Schedule")}</button></div>{create.error ? <p role="alert" className="mt-2 text-xs text-red-600">{create.error.message}</p> : null}</form>
                    <div className="mt-7 flex items-center justify-between gap-3"><h3 className="text-sm font-semibold">{rt("Tasks")}</h3><HideFinishedSwitch checked={hideFinished} onChange={setHideFinished} /></div>
                    <div className="mt-4"><h3 className="mb-3 text-sm font-semibold">{rt("Supervision")}</h3>{supervision.isLoading ? <p className="text-sm text-[var(--app-hint)]">{rt("Loading supervision…")}</p> : supervision.error ? <p role="alert" className="text-sm text-red-600">{supervision.error.message}</p> : supervision.data?.supervision && (!hideFinished || supervision.data.supervision.state === 'active') ? <SupervisionRow key={supervision.data.supervision.id} supervision={supervision.data.supervision} roomId={roomId} members={members} /> : <p className="rounded-xl border border-dashed border-[var(--app-border)] p-4 text-sm text-[var(--app-hint)]">{supervision.data?.supervision ? rt("Finished Manager supervision is hidden.") : rt("No Manager supervision in this room yet.")}</p>}</div>
                    <div className="mb-3 mt-7"><h3 className="text-sm font-semibold">Monitor queue</h3><p className="mt-0.5 text-xs text-[var(--app-hint)]">{all.filter(needsAttention).length} active or needing review · {all.length} total · updates every 5 seconds</p></div>
                    {reminders.isLoading ? <p className="rounded-xl border border-dashed border-[var(--app-border)] p-6 text-center text-sm text-[var(--app-hint)]">{rt("Loading reminders…")}</p> : reminders.error ? <p role="alert" className="rounded-xl border border-red-500/25 p-4 text-sm text-red-600">{reminders.error.message}</p> : visible.length ? <div className="space-y-3">{visible.map(reminder => <ReminderRow key={reminder.id} reminder={reminder} roomId={roomId} members={members} />)}</div> : <p className="rounded-xl border border-dashed border-[var(--app-border)] p-6 text-center text-sm text-[var(--app-hint)]">{all.length ? `No active reminders. ${all.length} finished ${all.length === 1 ? 'reminder is' : 'reminders are'} hidden.` : rt("No reminders in this room yet.")}</p>}
                </div>
            </Dialog.Content>
        </Dialog.Portal>
    </Dialog.Root>
}
