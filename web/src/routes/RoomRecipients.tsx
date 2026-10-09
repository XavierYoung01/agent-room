import { useId, useRef, useState, type KeyboardEvent } from 'react'
import * as Popover from '@radix-ui/react-popover'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { RoomMember } from '@hapi/protocol/rooms'
import { useAppContext } from '@/lib/app-context'
import { useRoomText } from '@/lib/room-ui'
import { CheckIcon, ChevronDownIcon } from '@/components/icons'
import { composerToolClass } from '@/components/ChatInput/ChatComposerSurface'
import { RoomAvatar } from './RoomIdentity'

export const roomRecipientsKey = (roomId: string) => ['room-message-recipients', roomId]

export function useRoomRecipients(roomId: string, enabled: boolean) {
    const { api } = useAppContext()
    return useQuery({ queryKey: roomRecipientsKey(roomId), queryFn: () => api.getRoomMessageRecipients(roomId),
        enabled, retry: false, staleTime: 0, refetchInterval: enabled ? 15_000 : false })
}

export function RoomRecipients({ roomId, members, targets, explicit }: {
    roomId: string; members: RoomMember[]; targets: RoomMember[]; explicit: boolean
}) {
    const rt = useRoomText(), { api } = useAppContext(), cache = useQueryClient()
    const selection = useRoomRecipients(roomId, true)
    const [open, setOpen] = useState(false), [search, setSearch] = useState('')
    const trigger = useRef<HTMLButtonElement>(null), list = useRef<HTMLDivElement>(null), id = useId()
    const eligible = members.filter(member => member.state !== 'removed' && !member.archivedAt)
    const selected = selection.data?.recipients.memberIds.filter(id => eligible.some(member => member.id === id)) ?? []
    const change = useMutation({
        mutationKey: roomRecipientsKey(roomId),
        mutationFn: (memberIds: string[]) => api.updateRoomMessageRecipients(roomId, {
            commandId: crypto.randomUUID(), expectedRevision: selection.data!.recipients.revision, memberIds }),
        onMutate: async () => { await cache.cancelQueries({ queryKey: roomRecipientsKey(roomId) }) },
        onSuccess: result => { cache.setQueryData(roomRecipientsKey(roomId), result) },
        onError: () => { void cache.invalidateQueries({ queryKey: roomRecipientsKey(roomId) }) }
    })
    const busy = change.isPending || !selection.data || selection.isError
    const names = targets.map(member => member.displayName)
    const summary = names.length ? `${explicit ? '@ ' : ''}${names[0]}${names.length > 1 ? ` +${names.length - 1}` : ''}` : rt('Recipients')
    const visible = eligible.filter(member => member.displayName.toLocaleLowerCase().includes(search.toLocaleLowerCase()))
    const move = (event: KeyboardEvent<HTMLDivElement>) => {
        if (event.target instanceof HTMLInputElement) return
        const options = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="option"]:not(:disabled)')]
        if (!options.length) return
        const current = options.indexOf(document.activeElement as HTMLButtonElement)
        const index = event.key === 'Home' ? 0 : event.key === 'End' ? options.length - 1 : event.key === 'ArrowDown' ? (current + 1) % options.length
            : event.key === 'ArrowUp' ? (current - 1 + options.length) % options.length : undefined
        if (index !== undefined) { event.preventDefault(); options[index]?.focus() }
    }
    return <Popover.Root open={open} onOpenChange={value => { setOpen(value); if (value) { setSearch(''); change.reset() } }}>
        <Popover.Trigger asChild><button ref={trigger} type="button" aria-label={rt('Message recipients')} aria-controls={id}
            title={explicit ? rt('Mentions override your saved recipients for this message') : names.join(', ')}
            className={`${composerToolClass} !w-auto max-w-[10rem] gap-1.5 px-2 text-xs`}>
            <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" className="h-5 w-5 shrink-0"><circle cx="9" cy="8" r="3"/><path d="M3 20v-2a6 6 0 0 1 12 0v2M16 5a3 3 0 0 1 0 6m2 3a5 5 0 0 1 3 4v2"/></svg>
            <span className="truncate">{summary}</span><ChevronDownIcon className="h-3 w-3 shrink-0"/>
        </button></Popover.Trigger>
        <Popover.Portal><Popover.Content align="start" side="top" sideOffset={8} collisionPadding={12}
            className="ui-choice-menu z-[80] w-[min(20rem,calc(100vw-1.5rem))]" onKeyDown={move}
            onOpenAutoFocus={event => { event.preventDefault(); list.current?.querySelector<HTMLButtonElement>('[aria-selected="true"], [role="option"]')?.focus() }}>
            <div className="flex items-center justify-between border-b border-[var(--app-border)] px-2 pb-2">
                <span className="text-sm font-semibold">{rt('Recipients')}</span>
                <button type="button" disabled={busy || !eligible.length || eligible.length > 32 || selected.length === eligible.length}
                    onClick={() => change.mutate(eligible.map(member => member.id))} className="ui-button ui-button-ghost !min-h-8 text-xs">{rt('Select all')}</button>
            </div>
            <input type="search" aria-label={rt('Search Agents')} placeholder={rt('Search Agents')} value={search}
                onChange={event => setSearch(event.target.value)} className="ui-field my-2" />
            <div ref={list} id={id} role="listbox" aria-label={rt('Message recipients')} aria-multiselectable="true"
                className="app-scroll-y max-h-[min(45dvh,18rem)] overflow-y-auto overscroll-contain">
                {visible.map(member => {
                    const checked = selected.includes(member.id)
                    return <button key={member.id} type="button" role="option" aria-selected={checked}
                        disabled={busy || (checked && selected.length === 1) || (!checked && selected.length >= 32)}
                        className={`ui-menu-item min-h-11 gap-3 ${checked ? 'bg-[var(--app-subtle-bg)]' : ''}`}
                        onClick={() => change.mutate(checked ? selected.filter(id => id !== member.id) : [...selected, member.id])}>
                        <RoomAvatar member={member} members={members} size={26}/><span className="min-w-0 flex-1 truncate text-sm">{member.displayName}</span>
                        <span aria-hidden="true" className={`flex h-4 w-4 shrink-0 items-center justify-center rounded border ${checked ? 'border-[var(--app-link)] bg-[var(--app-link)] text-white' : 'border-[var(--app-border)]'}`}>
                            {checked ? <CheckIcon className="h-3 w-3"/> : null}
                        </span>
                    </button>
                })}
                {!visible.length ? <p className="px-2 py-3 text-sm text-[var(--app-hint)]">{rt('No matching Agents')}</p> : null}
            </div>
            {explicit ? <p className="px-2 pt-2 text-xs text-[var(--app-hint)]">{rt('Mentions apply to this message only')}</p> : null}
            {selection.isError || change.isError ? <div role="alert" className="flex items-center gap-2 px-2 pt-2 text-xs text-[var(--app-hint)]">
                <span className="min-w-0 flex-1">{rt('Could not save recipients. Review and try again.')}</span>
                <button type="button" className="ui-button ui-button-ghost" onClick={() => { change.reset(); void selection.refetch() }}>{rt('Refresh')}</button>
            </div> : null}
        </Popover.Content></Popover.Portal>
    </Popover.Root>
}
