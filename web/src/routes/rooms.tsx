import { RoomReturnButton } from '@/components/RoomReturnButton'
import { ChatComposerSurface, composerEditorClass, composerToolClass } from '@/components/ChatInput/ChatComposerSurface'
import { useRoomText } from '@/lib/room-ui'
import { useComposerEnterBehavior } from '@/hooks/useComposerEnterBehavior'
import { RoomRecipients, roomRecipientsKey, useRoomRecipients } from './RoomRecipients'
import { RoomComposerToolbar } from './RoomComposerToolbar'
import { RoomComposerControls } from './RoomComposerControls'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import * as Popover from '@radix-ui/react-popover'
import { useIsMutating, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useMatchRoute, useNavigate } from '@tanstack/react-router'
import { isClaudeAwaitingNativeTurn, type RoomAgentInventoryItem, type RoomClaudeQuestion, type RoomDeliveryAttention, type RoomEvent, type RoomImage, type RoomMember, type RoomReachLimitStatus, type RoomCodexQuestion, type RoomCodexQuestionDetail, type RoomNativePrompt, type RoomNativePromptDetail, type RoomRecord, type RoomProcessingState } from '@hapi/protocol/rooms'
import { useAppContext } from '@/lib/app-context'
import { queryKeys } from '@/lib/query-keys'
import { applyRoomMention, resolveRoomMentions, roomMentionHandle, roomMentionQueryAtCursor, type RoomMentionQuery } from '@/lib/roomMentions'
import { RoomReminders } from './RoomReminders'
import { RoomMessageSearch } from './RoomMessageSearch'
import { NativeActivity as AgentActivity, hasNativeTurn as hasRecentTerminalOutput } from './NativeActivity'
import { ConversationEmptyState } from '@/components/ConversationEmptyState'
import { isRoomConversationMessage, isRoomSystemNotice } from '@hapi/protocol/roomMessageReads'
import { RoomMessageReaders } from './RoomMessageReaders'
import { RoomAgentSidebar } from './RoomAgentSidebar'
import { NativeRoomWorkingAgents } from './NativeRoomAgents'
import { RoomDirectoryPicker } from './RoomDirectoryPicker'
import { RoomSupervision } from './RoomSupervision'
import { RoomCompletionNotice } from './RoomCompletionNotice'
import { isOwnerAddressedMessage, parseMessageIntent } from '@/lib/roomMessageIntent'
import { RoomMarkdown } from './RoomMarkdown'
import { RoomImageCard } from './RoomImageCard'
import { RoomDictationInput } from './RoomDictationInput'
import { RoomAvatar, RoomHumanAvatar, RoomSupervisionAvatar } from './RoomIdentity'
import { loadRoomEventHistory, mergeRoomEventHistory, type RoomEventHistory } from '@/lib/roomEventHistory'
import { roomMessageDisplayText } from '@/lib/roomReplies'
import { roomProcessingByEvent, type VisibleProcessing } from '@/lib/roomProcessing'
import { ChoiceSelect } from '@/components/ui/choice-select'
import { Spinner } from '@/components/Spinner'
import { MoreVerticalIcon, SearchIcon, SettingsIcon } from '@/components/icons'

const uuid = () => crypto.randomUUID()
const roomToolbarButton = 'ui-icon-button relative'

function RoomToolbarTooltip({ label, children }: { label: string; children: ReactNode }) {
    return <span className="group relative inline-flex shrink-0">{children}<span role="tooltip" className="pointer-events-none absolute right-0 top-[calc(100%+0.4rem)] z-30 whitespace-nowrap rounded-md bg-slate-900 px-2 py-1 text-xs text-white opacity-0 shadow-lg group-hover:opacity-100 group-focus-within:opacity-100 dark:bg-slate-100 dark:text-slate-900">{label}</span></span>
}

function RoomNavigationActions({ onSettings }: { onSettings: () => void }) {
    const rt = useRoomText()
    return <RoomToolbarTooltip label={rt("Settings")}><button type="button" onClick={onSettings} aria-label={rt("Settings")} className={roomToolbarButton}><SettingsIcon className="h-5 w-5 lg:h-4 lg:w-4" /></button></RoomToolbarTooltip>

}

function RoomSidebar({ rooms, selectedRoomId, selectedMembers, onSelect, onCreate }: {
    rooms: RoomRecord[]
    selectedRoomId: string
    selectedMembers: RoomMember[]
    onSelect: (id: string) => void
    onCreate: () => void
}) {
    const rt = useRoomText()
    const { user } = useAppContext()
    const active = rooms.filter(room => room.lifecycleState === 'active')
    const archived = rooms.filter(room => room.lifecycleState === 'deleted')
    const closed = rooms.filter(room => room.lifecycleState !== 'active' && room.lifecycleState !== 'deleted')
    const row = (room: RoomRecord) => <div key={room.id} className={`room-list-item flex min-w-0 items-center rounded-lg border border-[var(--app-border)] ${room.id === selectedRoomId ? 'bg-[var(--app-subtle-bg)]' : ''}`}>
        <button type="button" aria-current={room.id === selectedRoomId ? 'page' : undefined} onClick={() => onSelect(room.id)}
            className="ui-nav-row min-w-0 flex-1 truncate rounded-lg text-left" title={room.name}>
            {room.name}
        </button>
        {user?.id === room.ownerUserId ? <RoomLifecycleControls room={room} members={room.id === selectedRoomId ? selectedMembers : undefined} compact /> : null}
    </div>
    return <aside aria-label={rt("Rooms")} className="ui-sidebar flex h-full w-full min-h-0 min-w-0 flex-col border-r border-[var(--app-border)]">
        <div className="ui-panel-header shrink-0"><h2 className="text-sm font-semibold">{rt("Rooms")}</h2><div className="flex items-center gap-1"><button type="button" onClick={onCreate} aria-label={rt("New room")} className="ui-button ui-button-ghost"><span aria-hidden="true" className="text-base leading-none">+</span>{rt("New")}</button></div></div>
        <div className="ui-sidebar-scroll app-scroll-y min-h-0 flex-1 space-y-1 overflow-y-auto overflow-x-hidden">
            {active.map(row)}{closed.map(row)}
            {archived.length ? <details className="group pt-2">
                <summary className="ui-nav-row flex cursor-pointer list-none items-center gap-2 rounded-lg text-[var(--app-hint)] [&::-webkit-details-marker]:hidden">
                    <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" className="h-4 w-4 shrink-0 group-open:rotate-90"><path d="m6 4 4 4-4 4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></svg>
                    <span>{rt("Archived")}</span><span className="ml-auto text-xs tabular-nums">{archived.length}</span>
                </summary>
                <div className="space-y-1 pt-1">{archived.map(row)}</div>
            </details> : null}
        </div>
    </aside>
}

export function CreateRoom(props: { onCreated: (roomId: string) => void; onSettings: () => void; onCancel: () => void }) {
    const rt = useRoomText()
    const { api } = useAppContext()
    const queryClient = useQueryClient()
    const [name, setName] = useState('New room')
    const [directory, setDirectory] = useState('')
    const [managerProvider,setManagerProvider] = useState<'codex'|'claude'>('codex')
    const command=useRef(uuid())
    const machines=useQuery({queryKey:['room-native-create-machines'],queryFn:()=>api.getMachines()})
    const selectedMachine=machines.data?.machines.find(machine=>machine.id===machines.data?.localRoomRunnerId)
    const mutation = useMutation({
        mutationFn: () => api.createRoom({ commandId: command.current, name, directory, arrangement: '',
            managerProvider }),
        onSuccess: async ({ snapshot }) => {
            await Promise.all([queryClient.invalidateQueries({ queryKey: queryKeys.rooms }),
                queryClient.invalidateQueries({ queryKey: queryKeys.room(snapshot.room.id) }),
                queryClient.invalidateQueries({ queryKey: queryKeys.roomEvents(snapshot.room.id) })])
            props.onCreated(snapshot.room.id)
        }
    })
    const submit = (event: FormEvent) => {
        event.preventDefault()
        if (!name.trim()||!directory||!selectedMachine) return
        mutation.mutate()
    }
    return (
        <main className="app-scroll-y relative flex min-h-0 flex-1 flex-col overflow-hidden bg-[var(--app-subtle-bg)]">
            <header className="flex justify-end gap-2 border-b border-[var(--app-border)] bg-[var(--app-bg)] px-3 py-2 pt-[calc(0.5rem+env(safe-area-inset-top))] sm:px-4 lg:gap-1 lg:py-1" aria-label={rt("Room navigation")}><RoomNavigationActions onSettings={props.onSettings} /><RoomReturnButton onClick={props.onCancel} disabled={mutation.isPending} /></header>
            <div className="app-scroll-y flex flex-1 items-start justify-center p-4 sm:p-8">
            <div className="ui-dialog w-full max-w-xl overflow-hidden">
                <form onSubmit={submit} className="ui-form space-y-5 p-5 sm:p-6">
                    <div><h2 className="ui-page-title">{rt("New Room")}</h2><p className="mt-1.5 text-sm text-[var(--app-hint)]">{rt("Choose where the Manager works.")}</p></div>
                    <label className="block text-sm font-medium">{rt("Room name")}<input autoFocus value={name} onChange={e => {setName(e.target.value);command.current=uuid()}} className="ui-field" /></label>
                    <div><p className="mb-2 text-sm font-medium">{rt("Manager root")}</p>{selectedMachine?<RoomDirectoryPicker api={api} machineId={selectedMachine.id} home={selectedMachine.metadata?.homeDir} value={directory} onChange={path=>{setDirectory(path);command.current=uuid()}}/>:null}</div>
                    <label className="block text-sm">{rt("Manager provider")}<ChoiceSelect label={rt("Manager provider")} value={managerProvider} onChange={value=>{setManagerProvider(value as 'codex'|'claude');command.current=uuid()}} options={[{value:'codex',label:'Codex'},{value:'claude',label:'Claude'}]}/></label>
                    {!selectedMachine?<p role="status" className="text-sm text-[var(--app-hint)]">{machines.isPending?rt("Connecting to this computer…"):rt("The local Agent service is unavailable or ambiguous.")}</p>:null}
                    {mutation.error ? <p role="alert" className="rounded-xl bg-red-500/10 px-3 py-2 text-sm text-red-600">{mutation.error.message}</p> : null}
                    <button disabled={mutation.isPending || !name.trim()||!directory||!selectedMachine} className="ui-button ui-button-primary w-full sm:w-auto">{mutation.isPending ? rt("Starting Manager…") : rt("Create Room and Manager")}</button>
                </form>
            </div></div>
        </main>
    )
}

export function eventText(event: RoomEvent, members: RoomMember[]): string {
    if (isRoomSystemNotice(event) && event.payload.provider === 'room-supervision') return event.payload.action === 'cancelled' ? 'Supervision ended.' : 'Supervision started.'
    if (event.kind === 'message') return String(event.payload.text ?? '') || (Array.isArray(event.payload.images) ? 'Image message' : '')
    if (event.kind === 'room_created') return 'Room created.'
    if (event.kind === 'room_renamed') return 'Room renamed.'
    if (event.kind === 'room_settings_updated') return event.payload.autoSupervision ? 'Automatic supervision enabled.' : 'Automatic supervision disabled.'
    if (event.kind === 'room_deleted') return 'Room archived. Messages, deliveries and automation are paused; terminal sessions continue running.'
    if (event.kind === 'room_restored') return 'Room restored. Canceled deliveries were not replayed.'
    if (event.kind === 'room_termination_requested') return 'Owner requested Room closure and exact cleanup of Room-created Agents. External Agents remain running.'
    if (event.kind === 'room_termination_updated') return `Room Agent cleanup: ${String(event.payload.state ?? 'updated')}. An unresolved result is not proof that a process stopped.`
    if (event.kind === 'room_termination_completed') return Number(event.payload.unresolvedTargets ?? 0) > 0
        ? `Room closed with ${String(event.payload.unresolvedTargets)} unconfirmed cleanup result(s).`
        : 'Room closed; Room-created Agent cleanup was confirmed.'
    if (event.kind === 'arrangement_amended') return `Arrangement updated to revision ${String(event.payload.revision ?? '')}`
    if (event.kind === 'member_added') return `${String(event.payload.displayName ?? 'A coworker')} joined the room.`
    if (event.kind === 'member_renamed') return `${String(event.payload.from ?? 'A coworker')} is now ${String(event.payload.displayName ?? 'renamed')}.`
    if (event.kind === 'member_removed') return `${String(event.payload.displayName ?? 'A coworker')} was kicked from the room. See the member lifecycle record for its process outcome.`
    if (event.kind === 'member_controlled') return `${String(event.payload.action ?? 'Control')} applied.`
    if (event.kind === 'delivery_updated') {
        const recipient = members.find(member => member.id === event.recipientIds[0])?.displayName ?? 'agent'
        const state = String(event.payload.state ?? 'updated')
        if (state === 'accepted') return String(event.payload.nativeReceipt ?? '').startsWith('claude-hook:')
            ? `Claude native wake acknowledged for ${recipient}. Agent response is still pending.`
            : `Message submitted to ${recipient}'s native session. Agent response is still pending.`
        if (state === 'unknown' && isClaudeAwaitingNativeTurn('unknown', typeof event.payload.reason === 'string' ? event.payload.reason : null))
            return `Claude wake reached ${recipient}; waiting for the bound native turn to finish. This is not a confirmed agent response.`
        if (state === 'unknown') return `Delivery to ${recipient} is uncertain; inspect the conversation before retrying. ${String(event.payload.reason ?? '')}`
        if (state === 'canceled') return `Delivery to ${recipient} was canceled. ${String(event.payload.reason ?? '')}`
        if (state === 'failed') return `Delivery to ${recipient} failed. ${String(event.payload.error ?? '')}`
        return `Delivery to ${recipient} will retry. ${String(event.payload.error ?? '')}`
    }
    if (event.kind === 'assignment_created') return String(event.payload.instruction ?? 'Assignment created.')
    if (event.kind === 'completion_reported') return String(event.payload.outcome ?? 'Assignment completion reported.')
    if (event.kind === 'artifact_submitted') return `Artifact: ${String(event.payload.displayPath ?? 'snapshot')}`
    if (event.kind === 'reminder_received') return String(event.payload.text ?? 'Reminder received.')
    if (event.kind === 'attention_required') return String(event.payload.text ?? 'Agent needs human attention.')
    return event.kind.replaceAll('_', ' ')
}

function eventExcerpt(event: RoomEvent, members: RoomMember[]): string {
    return (eventText(event, members).split('\n').map(line => line.trim()).find(Boolean) ?? '')
        .replace(/^#{1,6}\s+/, '').slice(0, 100)
}

export function roomReceiptPresentation(receipt: RoomEvent, attention: RoomDeliveryAttention = null):
    { tone: 'accepted' | 'awaiting' | 'attention' | 'uncertain'; label: string } {
    if (receipt.payload.state === 'accepted') return { tone: 'accepted',
        label: String(receipt.payload.nativeReceipt ?? '').startsWith('claude-hook:') ? 'wake acknowledged · reply pending' : 'submitted · reply pending' }
    const awaiting = receipt.payload.state === 'unknown' &&
        isClaudeAwaitingNativeTurn('unknown', typeof receipt.payload.reason === 'string' ? receipt.payload.reason : null)
    if (!awaiting) return { tone: 'uncertain', label: String(receipt.payload.state ?? 'updated') }
    if (attention === 'native_prompt' || attention === 'waiting_approval')
        return { tone: 'attention', label: 'needs approval' }
    if (attention === 'waiting_user') return { tone: 'attention', label: 'needs input' }
    if (attention === 'stalled') return { tone: 'attention', label: 'needs review' }
    return { tone: 'awaiting', label: 'awaiting Claude turn' }
}

function NativePromptCard(props: { roomId: string; prompt: RoomNativePrompt }) {
    const rt = useRoomText()
    const { api } = useAppContext()
    const queryClient = useQueryClient()
    const [open, setOpen] = useState(false)
    const [detail, setDetail] = useState<RoomNativePromptDetail | null>(null)
    const [password, setPassword] = useState('')
    const [error, setError] = useState<string | null>(null)
    useEffect(() => {
        if (!open) { setDetail(null); setPassword(''); return }
        let active = true
        void api.getRoomNativePromptDetail(props.roomId, props.prompt.requestId)
            .then(result => { if (active) setDetail(result.prompt) })
            .catch(cause => { if (active) setError(cause instanceof Error ? cause.message : 'Details unavailable') })
        return () => { active = false }
    }, [api, open, props.roomId, props.prompt.requestId])
    const mutation = useMutation({
        mutationFn: (decision: 'allow_once' | 'deny') => api.decideRoomNativePrompt(props.roomId, props.prompt.requestId, decision, password),
        onSuccess: async () => {
            setOpen(false); setDetail(null); setPassword('')
            await Promise.all([
                queryClient.invalidateQueries({ queryKey: ['room-native-prompts', props.roomId] }),
                queryClient.invalidateQueries({ queryKey: queryKeys.roomEvents(props.roomId) })
            ])
        }
    })
    const takeOver = useMutation({
        mutationFn: () => api.returnRoomNativePromptToTerminal(props.roomId, props.prompt.requestId),
        onSuccess: async () => {
            setOpen(false); setDetail(null); setPassword('')
            await Promise.all([
                queryClient.invalidateQueries({ queryKey: ['room-native-prompts', props.roomId] }),
                queryClient.invalidateQueries({ queryKey: queryKeys.roomEvents(props.roomId) })
            ])
        }
    })
    return <div className="mt-2 rounded-xl border border-amber-500/30 bg-amber-500/[.06] p-3 text-xs" aria-label={rt("Native provider request")}>
        <div className="flex flex-wrap items-center gap-2"><strong>{props.prompt.provider === 'claude' ? rt("Claude permission") : rt("Codex approval")}</strong>
            <span className="text-[var(--app-hint)]">{props.prompt.state === 'pending' ? `Waiting until ${new Date(props.prompt.expiresAt).toLocaleTimeString()}` : props.prompt.state === 'fallback' ? rt("Terminal fallback required") : props.prompt.state}</span>
            <button type="button" aria-expanded={open} onClick={() => { setError(null); setOpen(value => !value) }} className="ml-auto rounded-lg border border-[var(--app-border)] px-2 py-1 font-semibold">{open ? rt("Hide details") : rt("Owner: inspect details")}</button></div>
        {open ? <div className="mt-3 space-y-3" aria-live="polite">
            {detail ? <><p>{rt("Provider details for this exact request. Review the full command, paths and changes before deciding.")}</p>
                <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-all rounded-lg border border-[var(--app-border)] bg-[var(--app-bg)] p-3 text-xs" aria-label={rt("Full provider request details")}>{JSON.stringify(detail.detail, null, 2)}</pre>
                {detail.provider === 'claude' && detail.state === 'pending' && detail.availableDecisions.includes('allow_once') && detail.availableDecisions.includes('deny') ? <div className="space-y-2">
                    <button type="button" disabled={takeOver.isPending || mutation.isPending} onClick={() => takeOver.mutate()} className="rounded-lg border border-[var(--app-border)] px-3 py-2 font-semibold disabled:opacity-40">{rt("I’ll handle this in Terminal now")}</button>
                    <label className="block font-medium">{rt("Re-enter account password to decide")}<input type="password" autoComplete="current-password" value={password} onChange={event => setPassword(event.target.value)} className="mt-1 block w-full max-w-sm rounded-lg border border-[var(--app-border)] bg-[var(--app-bg)] px-3 py-2" /></label>
                    <div className="flex flex-wrap gap-2"><button type="button" disabled={!password || mutation.isPending} onClick={() => mutation.mutate('allow_once')} className="rounded-lg border border-red-500/40 px-3 py-2 font-semibold text-red-700 disabled:opacity-40 dark:text-red-300">{rt("Allow this invocation once")}</button>
                        <button type="button" disabled={!password || mutation.isPending} onClick={() => mutation.mutate('deny')} className="rounded-lg border border-[var(--app-border)] px-3 py-2 font-semibold disabled:opacity-40">{rt("Deny")}</button></div>
                    <p className="text-[var(--app-hint)]">Session-wide and permanent approvals are unavailable here. If this card expires, answer in the native terminal.</p>
                </div> : <p className="text-[var(--app-hint)]">{rt("This request can only be handled in the native terminal.")}</p>}
            </> : !error ? <p>{rt("Loading exact provider details…")}</p> : null}
            {(error || mutation.isError || takeOver.isError) ? <p role="alert" className="text-red-600">{error ?? mutation.error?.message ?? takeOver.error?.message}</p> : null}
        </div> : null}
    </div>
}

function CodexQuestionCard(props: { roomId: string; question: RoomCodexQuestion }) {
    const rt = useRoomText()
    const { api } = useAppContext()
    const queryClient = useQueryClient()
    const [expanded, setExpanded] = useState(false)
    const [detail, setDetail] = useState<RoomCodexQuestionDetail | null>(null)
    const [error, setError] = useState<string | null>(null)
    const [selected, setSelected] = useState<string | null>(null)
    const [password, setPassword] = useState('')
    useEffect(() => {
        if (!expanded) { setDetail(null); setPassword(''); setSelected(null); return }
        let active = true
        void api.getRoomCodexQuestionDetail(props.roomId, props.question.requestId)
            .then(result => { if (active) setDetail(result.question) })
            .catch(cause => { if (active) setError(cause instanceof Error ? cause.message : 'Question unavailable') })
        return () => { active = false }
    }, [api, expanded, props.roomId, props.question.requestId])
    const mutation = useMutation({
        mutationFn: () => api.answerRoomCodexQuestion(props.roomId, props.question.requestId, selected!, password),
        onSuccess: async () => {
            setPassword(''); setExpanded(false); setDetail(null)
            await Promise.all([
                queryClient.invalidateQueries({ queryKey: ['room-codex-questions', props.roomId] }),
                queryClient.invalidateQueries({ queryKey: queryKeys.roomEvents(props.roomId) })
            ])
        }
    })
    const actionable = detail?.ownerAnswerable && ['pending', 'human_only'].includes(detail.state) && detail.expiresAt > Date.now()
    return <div className="mt-2 rounded-xl border border-blue-500/25 bg-blue-500/[.05] p-3 text-xs" aria-label={rt("Codex native question")}>
        <div className="flex flex-wrap items-center gap-2"><strong>{rt("Codex question")}</strong><span className="text-[var(--app-hint)]">{props.question.state}</span>
            <button type="button" aria-expanded={expanded} onClick={() => { setError(null); setExpanded(value => !value) }} className="ml-auto rounded-lg border border-[var(--app-border)] px-2 py-1 font-semibold">{expanded ? 'Hide owner view' : rt("Owner: view exact options")}</button></div>
        {expanded ? <div className="mt-3 space-y-3" aria-live="polite">{detail ? <p className="whitespace-pre-wrap break-words font-medium">{detail.question}</p> : !error ? <p>{rt("Loading exact provider options…")}</p> : null}
            {actionable ? <><fieldset className="space-y-2"><legend className="font-semibold">{rt("Choose one provider-listed option")}</legend>
                {detail!.options.map(option => <label key={option.label} className={`flex cursor-pointer items-start gap-2 rounded-lg border p-2 ${selected===option.label?'border-[var(--app-link)] bg-[var(--app-subtle-bg)]':'border-[var(--app-border)]'}`}><input className="peer sr-only" type="radio" name={`codex-${props.question.requestId}`} checked={selected === option.label} onChange={() => setSelected(option.label)} /><span aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0 rounded-full border border-[var(--app-hint)] peer-checked:border-[var(--app-link)] peer-checked:bg-[var(--app-link)] peer-focus-visible:ring-2 peer-focus-visible:ring-[var(--app-link)]"/><span className="break-words"><strong>{option.label}</strong>{option.description ? <span className="mt-1 block text-[var(--app-hint)]">{option.description}</span> : null}</span></label>)}
            </fieldset><label className="block font-medium">{rt("Re-enter account password")}<input type="password" autoComplete="current-password" value={password} onChange={event => setPassword(event.target.value)} className="mt-1 block w-full max-w-sm rounded-lg border border-[var(--app-border)] bg-[var(--app-bg)] px-3 py-2" /></label>
                <button type="button" disabled={!selected || !password || mutation.isPending} onClick={() => mutation.mutate()} className="rounded-lg border border-blue-500/40 px-3 py-2 font-semibold disabled:opacity-40">{rt("Send exact choice once")}</button>
            </> : detail ? <p className="text-[var(--app-hint)]">{rt("This request cannot be answered in Room. Use the native Codex terminal.")}</p> : null}
            {(error || mutation.isError) ? <p role="alert" className="text-red-600">{error ?? mutation.error?.message}</p> : null}
        </div> : null}
    </div>
}

type RoomAttachment = { key: string; file: File; previewUrl: string; status: 'uploading' | 'ready' | 'failed'; image?: RoomImage; error?: string }

const processingLabels: Record<RoomProcessingState, string> = {
    received: 'Saved', queued: 'Queued', processing: 'In progress',
    review: 'Awaiting review', blocked: 'Blocked', completed: 'Completed'
}

function RoomProcessingIndicator({ status }: { status: VisibleProcessing }) {
    const label = processingLabels[status.state]
    const details = status.state === 'received'
        ? 'Saved in Room; this is not an Agent acknowledgment.'
        : `Recorded by ${status.updatedBy.displayName} · ${new Date(status.updatedAt).toLocaleString()}${status.reason ? ` · ${status.reason}` : ''}`
    return <div className="mt-2 text-right text-xs leading-4 text-[var(--app-hint)]">
        <span aria-label={`Recorded progress: ${label}`} title={details}>{label}</span>
    </div>
}

function RoomConversation(props: { roomId: string; members: RoomMember[]; historicalMembers?: import('@hapi/protocol/rooms').RoomMemberIdentity[]; events: RoomEvent[]; questions: RoomClaudeQuestion[]; codexQuestions: RoomCodexQuestion[]; nativePrompts: RoomNativePrompt[]; questionsLoaded: boolean; roomAgents: Array<{ member: RoomMember; agent: RoomAgentInventoryItem | null }>; jumpRequest?: { roomId: string; eventId: string; nonce: string } | null; readOnly?: boolean; canUpdateProcessing?: boolean }) {
    const rt = useRoomText()
    const { api } = useAppContext()
    const queryClient = useQueryClient()
    const avatarMembers=useMemo(()=>[...props.members,...(props.historicalMembers??[])],[props.members,props.historicalMembers])
    const { composerEnterBehavior } = useComposerEnterBehavior()
    const draftKey = `agent-room:draft:${props.roomId}`
    const textarea = useRef<HTMLTextAreaElement>(null)
    const composerForm = useRef<HTMLFormElement>(null)
    const imagePicker = useRef<HTMLInputElement>(null)
    const timeline = useRef<HTMLDivElement>(null)
    const timelineContent = useRef<HTMLDivElement>(null)
    const earlierScroll = useRef<{ height: number; top: number } | null>(null)
    const followedRoom = useRef<string | null>(null)
    const handledJump = useRef<typeof props.jumpRequest>(null)
    const followLatest = useRef(true)
    const observedSeq = useRef(0)
    const [newUpdates, setNewUpdates] = useState(0)
    const [displayLimit, setDisplayLimit] = useState(120)
    const [composerHeight, setComposerHeight] = useState(0)
    const [text, setText] = useState(() => localStorage.getItem(draftKey) ?? '')
    const textRef = useRef(text)
    textRef.current = text
    const [mentionQuery, setMentionQuery] = useState<RoomMentionQuery | null>(null)
    const [mentionIndex, setMentionIndex] = useState(0)
    const [deliveryNotice, setDeliveryNotice] = useState<string | null>(null)
    const [replyToEventId, setReplyToEventId] = useState<string | null>(null)
    const [referenceEventIds, setReferenceEventIds] = useState<string[]>([])
    const [revealEventId, setRevealEventId] = useState<string | null>(null)
    const [highlightedEventId, setHighlightedEventId] = useState<string | null>(null)
    const [referenceError, setReferenceError] = useState<string | null>(null)
    const [attachments, setAttachments] = useState<RoomAttachment[]>([])
    const attachmentsRef = useRef<RoomAttachment[]>([])
    const canceledAttachments = useRef(new Set<string>())
    const dragDepth = useRef(0)
    const [dragging, setDragging] = useState(false)
    const [imageError, setImageError] = useState<string | null>(null)
    const images = attachments.flatMap(item => item.status === 'ready' && item.image ? [item.image] : [])
    const uploading = attachments.some(item => item.status === 'uploading')
    const updateAttachments = (change: (current: RoomAttachment[]) => RoomAttachment[]) => {
        const next = change(attachmentsRef.current)
        attachmentsRef.current = next
        setAttachments(next)
    }
    const currentRoomId = useRef(props.roomId)
    useEffect(() => {
        if (currentRoomId.current === props.roomId) return
        const formerRoom = currentRoomId.current
        currentRoomId.current = props.roomId
        setReplyToEventId(null); setReferenceEventIds([])
        for (const item of attachmentsRef.current) {
            canceledAttachments.current.add(item.key)
            URL.revokeObjectURL(item.previewUrl)
            if (item.image) void api.discardRoomImage(formerRoom, item.image.id).catch(() => {})
        }
        updateAttachments(() => [])
        setImageError(null)
    }, [props.roomId])
    useEffect(() => () => {
        for (const item of attachmentsRef.current) URL.revokeObjectURL(item.previewUrl)
    }, [])
    useEffect(() => { localStorage.setItem(draftKey, text) }, [draftKey, text])
    useEffect(() => { setText(localStorage.getItem(draftKey) ?? ''); setReplyToEventId(null) }, [draftKey])
    useLayoutEffect(() => {
        const input = textarea.current
        if (!input) return
        const resize = () => {
            input.style.height = 'auto'
            const contentHeight = input.scrollHeight
            input.style.height = `${Math.max(24, Math.min(contentHeight, parseFloat(getComputedStyle(input).maxHeight) || 120))}px`
            input.style.overflowY = contentHeight > (parseFloat(getComputedStyle(input).maxHeight) || 120) ? 'auto' : 'hidden'
        }
        resize()
        if (typeof ResizeObserver === 'undefined') return
        let observedWidth = input.getBoundingClientRect().width
        const observer = new ResizeObserver(() => {
            const width = input.getBoundingClientRect().width
            // Setting height also triggers ResizeObserver. Reflow only when the
            // available width changes, so this cannot resize itself in a loop.
            if (Math.abs(width - observedWidth) < 0.5) return
            observedWidth = width
            resize()
        })
        observer.observe(input)
        return () => observer.disconnect()
    }, [props.roomId, text])
    useLayoutEffect(() => {
        const form = composerForm.current
        if (!form) return
        const observer = new ResizeObserver(() => setComposerHeight(Math.ceil(form.getBoundingClientRect().height)))
        observer.observe(form)
        return () => observer.disconnect()
    }, [props.readOnly])
    const eventById = useMemo(() => new Map(props.events.map(event => [event.id, event])), [props.events])
    const visibleEventIds = useMemo(() => new Set(props.events.map(event => event.id)), [props.events])
    const renderableEvents = useMemo(() => props.events.filter(event => event.kind !== 'processing_updated' && event.kind !== 'room_recipients_updated' && event.kind !== 'owner_reply_dismissed'
        && (event.kind !== 'delivery_updated' || ((!event.causeEventId || !visibleEventIds.has(event.causeEventId))
            && (event.payload.state === 'failed' || (event.payload.state === 'unknown' && !isClaudeAwaitingNativeTurn('unknown', typeof event.payload.reason === 'string' ? event.payload.reason : null)))))), [props.events, visibleEventIds])
    const displayedEvents = useMemo(() => renderableEvents.slice(-displayLimit), [renderableEvents, displayLimit])
    const readerEventIds = useMemo(() => displayedEvents.filter(isRoomConversationMessage).map(e => e.id), [displayedEvents])
    const messageReaders = useQuery({
        queryKey: ['room-message-readers', props.roomId, readerEventIds],
        queryFn: async () => {
            const readers: import('@hapi/protocol/roomMessageReads').RoomMessageReader[] = []
            for (let i = 0; i < readerEventIds.length; i += 200) readers.push(...(await api.getRoomMessageReaders(props.roomId, readerEventIds.slice(i, i + 200))).readers)
            return { readers }
        },
        enabled: readerEventIds.length > 0, refetchInterval: 5_000, refetchIntervalInBackground: false
    })
    const readersByEvent = useMemo(() => {
        const result = new Map<string, import('@hapi/protocol/roomMessageReads').RoomMessageReader[]>()
        for (const reader of messageReaders.data?.readers ?? []) result.set(reader.eventId, [...(result.get(reader.eventId) ?? []), reader])
        return result
    }, [messageReaders.data])
    const ownerReadKey = queryKeys.roomOwnerMentionReads(props.roomId)
    const ownerReads = useQuery({ queryKey: ownerReadKey, queryFn: () => api.getRoomMessageReads(props.roomId), staleTime: 30_000 })
    const ownerSeen = useMemo(() => new Set(ownerReads.data?.eventIds ?? []), [ownerReads.data])
    const markRead = useMutation({
        mutationFn: (eventId: string) => api.markRoomMessagesRead(props.roomId, [eventId]),
        onSuccess: async () => {
            await Promise.all([
                queryClient.invalidateQueries({ queryKey: ownerReadKey }),
                queryClient.invalidateQueries({ queryKey: ['room-message-readers', props.roomId] })
            ])
        }
    })
    const windowAnchor = useRef<{ roomId: string; eventId: string } | null>(null)
    useLayoutEffect(() => {
        const previous = windowAnchor.current
        if (previous?.roomId === props.roomId && !followLatest.current &&
            !displayedEvents.some(event => event.id === previous.eventId)) {
            const index = renderableEvents.findIndex(event => event.id === previous.eventId)
            if (index >= 0) {
                const needed = renderableEvents.length - index
                if (needed > displayLimit) {
                    // Keep the first card fixed while unread events arrive below the viewport.
                    setDisplayLimit(needed)
                    return
                }
            }
        }
        const first = displayedEvents[0]
        windowAnchor.current = first ? { roomId: props.roomId, eventId: first.id } : null
    }, [props.roomId, renderableEvents, displayedEvents, displayLimit])
    useEffect(() => { setDisplayLimit(120); earlierScroll.current = null }, [props.roomId])
    useLayoutEffect(() => {
        const previous = earlierScroll.current
        const element = timeline.current
        if (!previous || !element) return
        element.scrollTop = previous.top + element.scrollHeight - previous.height
        earlierScroll.current = null
    }, [displayLimit])
    const processingByEvent = useMemo(() => roomProcessingByEvent(props.events), [props.events])
    const revealEvent = useCallback(async (eventId: string) => {
        setReferenceError(null)
        setRevealEventId(eventId)
        if (eventById.has(eventId)) return
        try {
            const { event } = await api.getRoomEvent(props.roomId, eventId)
            queryClient.setQueryData<RoomEventHistory>(queryKeys.roomEvents(props.roomId), previous => {
                if (!previous || previous.events.some(item => item.id === event.id)) return previous
                return { ...previous, events: [...previous.events, event].sort((a, b) => a.seq - b.seq) }
            })
        } catch {
            setRevealEventId(null)
            setReferenceError('Referenced event is unavailable in this room.')
        }
    }, [api, eventById, props.roomId, queryClient])
    useEffect(() => {
        if (!props.jumpRequest || props.jumpRequest.roomId !== props.roomId || handledJump.current === props.jumpRequest) return
        handledJump.current = props.jumpRequest
        void revealEvent(props.jumpRequest.eventId)
    }, [props.jumpRequest, props.roomId, revealEvent])
    useLayoutEffect(() => {
        if (!revealEventId || !eventById.has(revealEventId)) return
        const element = document.getElementById(`room-event-${revealEventId}`)
        if (!element) {
            const index = renderableEvents.findIndex(event => event.id === revealEventId)
            if (index >= 0) {
                followLatest.current = false
                setDisplayLimit(limit => Math.max(limit, renderableEvents.length - index))
            }
            return
        }
        followLatest.current = false
        element.scrollIntoView({ block: 'center' })
        element.focus({ preventScroll: true })
        history.replaceState(null, '', `#room-event-${revealEventId}`)
        setHighlightedEventId(revealEventId)
        setRevealEventId(null)
    }, [eventById, revealEventId, displayedEvents, renderableEvents])
    useEffect(() => {
        if (!highlightedEventId) return
        const timer = window.setTimeout(() => setHighlightedEventId(null), 3_000)
        return () => window.clearTimeout(timer)
    }, [highlightedEventId])
    useEffect(() => { setRevealEventId(null); setHighlightedEventId(null); setReferenceError(null) }, [props.roomId])
    const recipients = useMemo(() => resolveRoomMentions(text, props.members), [text, props.members])
    const savedRecipients = useRoomRecipients(props.roomId, Boolean(props.canUpdateProcessing) && !props.readOnly)
    const deliveryTargets = recipients.length ? recipients : props.members.filter(member => savedRecipients.data?.recipients.memberIds.includes(member.id) && member.state !== 'removed' && !member.archivedAt)
    const selectionChanging = useIsMutating({ mutationKey: roomRecipientsKey(props.roomId) }) > 0
    const recipientsUnavailable = !recipients.length && (!savedRecipients.data || savedRecipients.isError || !deliveryTargets.length || selectionChanging)
    const mentionCandidates = useMemo(() => {
        if (!mentionQuery) return []
        return props.members.filter(member => member.state !== 'removed' && !member.archivedAt && (
            roomMentionHandle(member).includes(mentionQuery.query)
            || member.displayName.toLocaleLowerCase().includes(mentionQuery.query)
        )).slice(0, 8)
    }, [mentionQuery, props.members])
    const activeAgents = props.roomAgents.filter(item => item.agent && (hasRecentTerminalOutput(item.agent) || (item.agent.activitySource === 'native' && ['working', 'waiting_user', 'waiting_approval'].includes(item.agent.activity ?? ''))))
    const nativeActive = activeAgents.filter(item => item.agent?.activitySource === 'native' && ['working', 'waiting_user', 'waiting_approval'].includes(item.agent.activity ?? '')).length
    const recentOutput = activeAgents.filter(item => item.agent && hasRecentTerminalOutput(item.agent)).length
    const scrollToLatest = () => {
        const element = timeline.current
        if (element) element.scrollTop = element.scrollHeight
    }
    useLayoutEffect(() => {
        const latestSeq = props.events.at(-1)?.seq ?? 0
        if (followedRoom.current !== props.roomId) {
            followedRoom.current = props.roomId
            followLatest.current = true
            observedSeq.current = latestSeq
            setNewUpdates(0)
            scrollToLatest()
            return
        }
        const previousSeq = observedSeq.current
        if (latestSeq > previousSeq) {
            if (followLatest.current) scrollToLatest()
            else setNewUpdates(count => count + props.events.filter(event => event.seq > previousSeq && event.kind !== 'delivery_updated').length)
            observedSeq.current = latestSeq
        }
    }, [props.roomId, props.events])
    useEffect(() => {
        const content = timelineContent.current
        if (!content || typeof ResizeObserver === 'undefined') return
        const observer = new ResizeObserver(() => { if (followLatest.current) scrollToLatest() })
        observer.observe(content)
        return () => observer.disconnect()
    }, [props.roomId])
    const receipts = useMemo(() => {
        const result = new Map<string, Map<string, RoomEvent>>()
        for (const event of props.events) {
            if (event.kind !== 'delivery_updated' || !event.causeEventId || !visibleEventIds.has(event.causeEventId)) continue
            const forMessage = result.get(event.causeEventId) ?? new Map<string, RoomEvent>()
            forMessage.set(String(event.payload.deliveryId ?? event.id), event)
            result.set(event.causeEventId, forMessage)
        }
        return result
    }, [props.events, visibleEventIds])
    const awaitingDeliveryIds = useMemo(() => {
        const ids = new Set<string>()
        for (const event of displayedEvents) for (const receipt of receipts.get(event.id)?.values() ?? []) {
            const reason = typeof receipt.payload.reason === 'string' ? receipt.payload.reason : null
            if (receipt.payload.state === 'unknown' && isClaudeAwaitingNativeTurn('unknown', reason) &&
                typeof receipt.payload.deliveryId === 'string')
                ids.add(receipt.payload.deliveryId)
        }
        return [...ids].slice(-500)
    }, [displayedEvents, receipts])
    const deliveryAttention = useQuery({
        queryKey: ['room-delivery-attention', props.roomId, awaitingDeliveryIds],
        queryFn: () => api.getRoomDeliveryAttention(props.roomId, awaitingDeliveryIds),
        enabled: Boolean(props.canUpdateProcessing) && awaitingDeliveryIds.length > 0,
        refetchInterval: 2_000, retry: false
    })
    const updateComposer = useCallback((value: string, cursor: number) => {
        setText(value); localStorage.setItem(draftKey, value)
        const query = roomMentionQueryAtCursor(value, cursor)
        setMentionQuery(query); setMentionIndex(0)
    }, [draftKey])
    const handOffToEvent = useCallback((eventId: string) => {
        setReplyToEventId(null)
        setReferenceEventIds(current => current.includes(eventId) ? current : current.length < 20 ? [...current,eventId] : current)
        setMentionQuery(null)
        requestAnimationFrame(() => textarea.current?.focus())
    }, [])
    const chooseMention = (member: RoomMember) => {
        if (!mentionQuery) return
        const next = applyRoomMention(text, mentionQuery, member)
        setText(next.text); localStorage.setItem(draftKey, next.text); setMentionQuery(null)
        requestAnimationFrame(() => { textarea.current?.focus(); textarea.current?.setSelectionRange(next.cursor, next.cursor) })
    }
    const uploadAttachment = async (item: RoomAttachment, roomId: string) => {
        updateAttachments(current => current.map(candidate => candidate.key === item.key ? { ...candidate, status: 'uploading', error: undefined } : candidate))
        try {
            const image = await api.uploadRoomImage(roomId, item.file)
            if (currentRoomId.current !== roomId || canceledAttachments.current.has(item.key)) {
                await api.discardRoomImage(roomId, image.id).catch(() => {})
                return
            }
            updateAttachments(current => current.map(candidate => candidate.key === item.key ? { ...candidate, status: 'ready', image } : candidate))
        } catch (error) {
            if (!canceledAttachments.current.has(item.key) && currentRoomId.current === roomId) {
                updateAttachments(current => current.map(candidate => candidate.key === item.key
                    ? { ...candidate, status: 'failed', error: error instanceof Error ? error.message : 'Upload failed' } : candidate))
            }
        }
    }
    const addFiles = (files: FileList | File[]) => {
        setImageError(null)
        const chosen = Array.from(files)
        if (chosen.length + attachmentsRef.current.length > 4) { setImageError('Choose up to four PNG, JPEG or WebP images.'); return }
        if (chosen.some(file => !['image/png', 'image/jpeg', 'image/webp'].includes(file.type))) {
            setImageError('Only PNG, JPEG and WebP images are supported. HEIC and GIF are not supported.')
            return
        }
        if (chosen.some(file => file.size === 0 || file.size > 10 * 1024 * 1024)) {
            setImageError('Each image must be at most 10 MiB and not empty.')
            return
        }
        const items = chosen.map(file => ({ key: uuid(), file, previewUrl: URL.createObjectURL(file), status: 'uploading' as const }))
        updateAttachments(current => [...current, ...items])
        for (const item of items) void uploadAttachment(item, props.roomId)
        if (imagePicker.current) imagePicker.current.value = ''
    }
    const removeImage = async (item: RoomAttachment) => {
        canceledAttachments.current.add(item.key)
        if (!item.image) {
            updateAttachments(current => current.filter(candidate => candidate.key !== item.key))
            URL.revokeObjectURL(item.previewUrl)
            return
        }
        try {
            await api.discardRoomImage(props.roomId, item.image.id)
            updateAttachments(current => current.filter(candidate => candidate.key !== item.key))
            URL.revokeObjectURL(item.previewUrl)
        }
        catch (error) { setImageError(error instanceof Error ? error.message : 'Could not remove image') }
    }
    const mutation = useMutation({
        mutationFn: (input: { text: string; imageIds: string[]; recipientIds: string[]; recipientSelectionRevision?: number; replyToEventId: string | null; referenceEventIds?: string[] }) => api.postRoomMessage(props.roomId, { commandId: uuid(), ...input }),
        onError: () => { void queryClient.invalidateQueries({ queryKey: roomRecipientsKey(props.roomId) }) },
        onSuccess: async (result, submitted) => {
            setText(current => current === submitted.text ? '' : current)
            updateAttachments(current => {
                for (const item of current) if (item.image && submitted.imageIds.includes(item.image.id)) URL.revokeObjectURL(item.previewUrl)
                return current.filter(item => !item.image || !submitted.imageIds.includes(item.image.id))
            })
            setReplyToEventId(current => current === submitted.replyToEventId ? null : current)
            setReferenceEventIds(current => current.filter(id => !submitted.referenceEventIds?.includes(id)))
            setDeliveryNotice(result.warnings.length ? result.warnings.join(' ') : null)
            if (localStorage.getItem(draftKey) === submitted.text) localStorage.removeItem(draftKey)
            await Promise.all([
                queryClient.invalidateQueries({ queryKey: queryKeys.roomEvents(props.roomId) }),
                queryClient.invalidateQueries({ queryKey: queryKeys.room(props.roomId) })
            ])
        }
    })
    const takeOverQuestion = useMutation({
        mutationFn: (requestId: string) => api.takeOverRoomClaudeQuestion(props.roomId, requestId),
        onSuccess: async () => {
            await Promise.all([
                queryClient.invalidateQueries({ queryKey: queryKeys.roomClaudeQuestions(props.roomId) }),
                queryClient.invalidateQueries({ queryKey: queryKeys.roomEvents(props.roomId) })
            ])
        }
    })
    // Keep Markdown and event cards stable while the owner types in the composer.
    const eventItems = useMemo(() => displayedEvents.map(event => { const ownerUnread = Boolean(ownerReads.data) && isOwnerAddressedMessage(event, props.roomId) && !ownerSeen.has(event.id); const intent = parseMessageIntent(String(event.payload.text ?? '')).intent; const actor = avatarMembers.find(member => member.id === event.actor.id); const cited = event.causeEventId ? eventById.get(event.causeEventId) : null; const questionId = typeof event.payload.nativeQuestionRequestId === 'string' && typeof event.payload.humanOnly === 'boolean' ? event.payload.nativeQuestionRequestId : null; const isCodexQuestion = Boolean(questionId && event.payload.nativeProvider === 'codex'); const codexResolved = isCodexQuestion && props.events.some(candidate => candidate.causeEventId === event.id && candidate.actor.id === 'system:codex'); const pendingQuestion = questionId && !isCodexQuestion ? props.questions.find(question => question.requestId === questionId) : null;
        if (event.kind === 'completion_reported') return <article id={`room-event-${event.id}`} tabIndex={-1} key={event.id} className={`mx-auto max-w-3xl scroll-mt-4 outline-none ${highlightedEventId === event.id ? 'ring-2 ring-[var(--app-link)] rounded-md' : ''}`}>
            <RoomCompletionNotice event={event} />
        </article>
        if (isRoomSystemNotice(event)) return <article id={`room-event-${event.id}`} tabIndex={-1} key={event.id} aria-label={rt("Room notice")} className={`mx-auto flex max-w-3xl items-center gap-3 scroll-mt-4 py-1 text-xs text-[var(--app-hint)] outline-none ${highlightedEventId === event.id ? 'ring-2 ring-[var(--app-link)] rounded-md' : ''}`}>
            <span className="h-px min-w-3 flex-1 bg-[var(--app-border)]" /><span className="max-w-[80%] text-center">{rt(eventText(event, props.members))} <time>{new Date(event.createdAt).toLocaleTimeString([], {hour:'2-digit',minute:'2-digit'})}</time> <span>#{event.seq}</span></span><span className="h-px min-w-3 flex-1 bg-[var(--app-border)]" />
        </article>
        return <article id={`room-event-${event.id}`} tabIndex={-1} key={event.id} className={`mx-auto max-w-3xl scroll-mt-4 rounded-xl outline-none ${highlightedEventId === event.id ? 'ring-2 ring-[var(--app-link)]' : ''}`}>
                    <div className="flex items-center gap-2">{event.payload.provider === 'room-supervision' ? <RoomSupervisionAvatar /> : actor ? <RoomAvatar member={actor} members={avatarMembers} size={26} /> : event.actor.kind === 'human' ? <RoomHumanAvatar name={event.actor.displayName} /> : null}<strong className="text-sm">{event.actor.displayName}</strong><time className="text-xs text-[var(--app-hint)]">{new Date(event.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</time><span className="ml-auto text-xs text-[var(--app-hint)]">#{event.seq}</span></div>
                    <div className={`ui-chat-copy relative mt-1 rounded-xl px-4 py-3 border border-[var(--app-border)] ${event.payload.provider === 'room-supervision' ? 'room-message-supervision' : event.actor.kind === 'human' ? 'bg-[var(--app-chat-user-surface-bg)]' : event.actor.kind === 'manager' ? 'room-message-manager' : event.actor.kind === 'worker' ? 'room-message-agent' : 'room-message-system'}`}>{ownerUnread ? <span aria-label={rt("Unread message")} className="absolute right-2 top-2 h-2 w-2 rounded-full bg-red-500" /> : null}{(Array.isArray(event.payload.referenceEventIds) ? event.payload.referenceEventIds.filter((id): id is string => typeof id === 'string').slice(0,20) : event.causeEventId ? [event.causeEventId] : []).map(id => { const source=eventById.get(id); return <a key={id} href={`#room-event-${id}`} onClick={click => { click.preventDefault(); void revealEvent(id) }} className="mb-2 block truncate rounded-md border-l-2 border-[var(--app-border)] pl-2 text-xs text-[var(--app-hint)] hover:text-[var(--app-link)] focus-visible:ring-2 focus-visible:ring-[var(--app-link)]" aria-label={`References event ${id}`}>↳ {source ? `#${source.seq} ${source.actor.displayName}: ${eventExcerpt(source, props.members)}` : rt("Referenced message")}</a> })}{event.kind === 'message' && event.payload.text ? <><RoomMarkdown text={parseMessageIntent(roomMessageDisplayText(event, cited ?? null)).text} />{intent ? <span className="mt-2 inline-block rounded-md bg-[var(--app-subtle-bg)] px-2 py-0.5 text-xs text-[var(--app-hint)]">{intent === 'reply' ? rt("Reply needed") : rt("Notice")}</span> : null}</> : event.kind !== 'message' && event.payload.provider === 'room-supervision' ? <RoomSupervision event={event} events={props.events} onJump={id => { void revealEvent(id) }} /> : event.kind !== 'message' ? <span className="whitespace-pre-wrap">{eventText(event, props.members)}</span> : null}{event.kind === 'message' && Array.isArray(event.payload.images) ? <div className="mt-2 flex flex-wrap gap-2">{(event.payload.images as RoomImage[]).map(image => <RoomImageCard key={image.id} image={image} />)}</div> : null}</div>
                    {questionId && !props.readOnly ? <div className="mt-2 flex flex-wrap items-center gap-2 rounded-xl border border-amber-500/25 bg-amber-500/[.06] px-3 py-2 text-xs" aria-label={isCodexQuestion ? rt("Codex question status") : rt("Claude question controls")}>
                        {isCodexQuestion ? <span className="min-w-0 flex-1 text-[var(--app-fg)]">{codexResolved ? rt("The native Codex request was resolved. See the cited event.") : event.payload.humanOnly === true ? rt("Human choice required. Inspect the owner card when available, or use the Codex terminal.") : Date.now() > Number(event.payload.expiresAt ?? 0) ? "Manager answer window ended. Inspect the native Codex menu." : `Manager may answer until ${new Date(Number(event.payload.expiresAt)).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })}; you can answer in the terminal first.`}</span> : event.payload.humanOnly === true ? <span className="text-amber-800 dark:text-amber-200">{rt("Human choice required. The native Claude menu is available now.")}</span> : pendingQuestion ? <><span className="min-w-0 flex-1 text-[var(--app-fg)]">Waiting for Manager until {new Date(pendingQuestion.expiresAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}. You can take over at any time.</span><button type="button" disabled={takeOverQuestion.isPending} onClick={() => takeOverQuestion.mutate(questionId)} className="rounded-lg border border-amber-500/40 bg-[var(--app-bg)] px-3 py-1.5 font-semibold text-amber-800 transition hover:bg-amber-500/10 disabled:opacity-50 dark:text-amber-200">{takeOverQuestion.isPending && takeOverQuestion.variables === questionId ? rt("Returning…") : rt("I’ll answer in terminal")}</button></> : <span className="text-[var(--app-hint)]">{props.questionsLoaded ? 'Manager wait ended. Check the Claude terminal for the current question.' : rt("Checking question status…")}</span>}
                        {takeOverQuestion.isError && takeOverQuestion.variables === questionId ? <span role="alert" className="w-full text-red-600">{takeOverQuestion.error.message}</span> : null}
                    </div> : null}
                    {props.nativePrompts.find(prompt => prompt.eventId === event.id) ? <NativePromptCard roomId={props.roomId} prompt={props.nativePrompts.find(prompt => prompt.eventId === event.id)!} /> : null}
                    {props.codexQuestions.find(question => question.eventId === event.id) ? <CodexQuestionCard roomId={props.roomId} question={props.codexQuestions.find(question => question.eventId === event.id)!} /> : null}
                    {receipts.get(event.id)?.size ? <div aria-label="Delivery receipts" className="mt-1.5 flex flex-wrap gap-1.5">{[...receipts.get(event.id)!.values()].map(receipt => {
                        const deliveryId = typeof receipt.payload.deliveryId === 'string' ? receipt.payload.deliveryId : ''
                        const presentation = roomReceiptPresentation(receipt, deliveryAttention.data?.attention[deliveryId])
                        if (['pending','sending','canceled'].includes(String(receipt.payload.state))) return null
                        if (presentation.tone === 'accepted' || presentation.tone === 'awaiting') return null
                        const tone = 'border-amber-500/30 text-amber-700 dark:text-amber-300'
                        return <span key={receipt.id} title={eventText(receipt, props.members)} className={`rounded-full border px-2 py-0.5 text-xs ${tone}`}>
                            {props.members.find(member => member.id === receipt.recipientIds[0])?.displayName ?? 'Agent'}: {presentation.label}
                        </span>
                    })}</div> : null}
                    {isRoomConversationMessage(event) ? <div className="mt-1 flex items-center gap-3 text-xs">{!props.readOnly ? <><button type="button" onClick={() => { setReferenceEventIds([]); setReplyToEventId(event.id); textarea.current?.focus() }} className="text-[var(--app-hint)] hover:text-[var(--app-link)]">{rt("Reply")}</button><button type="button" disabled={referenceEventIds.length >= 20 && !referenceEventIds.includes(event.id)} onClick={() => handOffToEvent(event.id)} className="text-[var(--app-hint)] hover:text-[var(--app-link)]">{rt("Hand off…")}</button></> : null}<div className="ml-auto flex min-w-0 items-center justify-end gap-2"><RoomMessageReaders readers={(readersByEvent.get(event.id) ?? []).filter(reader => reader.memberId !== event.actor.id)} members={avatarMembers} />{ownerUnread ? <button type="button" aria-label={`Mark message #${event.seq} as read`} disabled={markRead.isPending} onClick={() => markRead.mutate(event.id)} className="shrink-0 text-[var(--app-hint)] hover:text-[var(--app-link)] disabled:opacity-50">{markRead.isPending && markRead.variables === event.id ? rt("Saving…") : rt("Mark read")}</button> : null}</div></div> : null}
                    {markRead.isError && markRead.variables === event.id ? <p role="alert" className="mt-1 text-right text-xs text-[var(--ui-warning)]">{rt("Could not mark read. Try again.")}</p> : null}
                </article> }), [
        displayedEvents, props.members, avatarMembers, eventById, props.roomId, highlightedEventId,
        processingByEvent, props.readOnly, props.canUpdateProcessing, ownerReads.data, ownerSeen, markRead.isPending, markRead.isError, markRead.variables, markRead.mutate,
        props.questions, props.questionsLoaded, props.roomAgents, props.nativePrompts,
        props.codexQuestions, props.events, receipts, readersByEvent, deliveryAttention.data, revealEvent, handOffToEvent, referenceEventIds,
        takeOverQuestion.isPending, takeOverQuestion.variables, takeOverQuestion.isError,
        takeOverQuestion.error, takeOverQuestion.mutate
    ])
    return (
        <section className="flex min-h-0 flex-1 flex-col" aria-label={rt("Room conversation")}>
            {activeAgents.length ? <div className="border-b border-emerald-500/20 bg-emerald-500/[.06] px-4 py-2 md:px-8" aria-live="polite">
                <div className="mx-auto flex max-w-3xl items-center gap-2 overflow-x-auto text-xs">
                    <span className="relative h-2 w-2 shrink-0 rounded-full bg-emerald-500" />
                    <span className="shrink-0 font-semibold">{[nativeActive ? `${nativeActive} native running or waiting` : '', recentOutput ? `${recentOutput} recent terminal output` : ''].filter(Boolean).join(' · ')}</span>
                    {activeAgents.map(({ member, agent }) => <span key={member.id} className="shrink-0 rounded-full border border-emerald-500/20 bg-[var(--app-bg)] px-2 py-1 font-medium text-emerald-700 dark:text-emerald-300">{member.displayName}{agent?.activitySource === 'native' && agent.activity?.startsWith('waiting') ? rt(" · waiting for you") : agent && hasRecentTerminalOutput(agent) && agent.activity !== 'working' ? ' · native activity' : ''}</span>)}
                </div>
            </div> : null}
            <div className="relative flex min-h-0 flex-1 flex-col">
            <div ref={timeline} onScroll={event => {
                const element = event.currentTarget
                const atLatest = element.scrollHeight - element.scrollTop - element.clientHeight <= 80
                followLatest.current = atLatest
                if (atLatest) setNewUpdates(0)
            }} className="app-scroll-y min-h-0 flex-1 px-4 py-6 md:px-8" aria-label={rt("Room messages")} aria-live="polite">
                {referenceError ? <p role="alert" className="mx-auto mb-3 max-w-3xl text-xs text-red-600">{referenceError}</p> : null}
                <div ref={timelineContent} className="mx-auto w-full max-w-3xl space-y-5">
                {renderableEvents.length > displayedEvents.length ? <button type="button" onClick={() => {
                    const element = timeline.current
                    earlierScroll.current = element ? { height: element.scrollHeight, top: element.scrollTop } : null
                    followLatest.current = false
                    setDisplayLimit(limit => limit + 120)
                }} className="mx-auto block min-h-11 rounded-lg border border-[var(--app-border)] px-4 text-sm font-semibold text-[var(--app-link)] focus-visible:ring-2 focus-visible:ring-[var(--app-link)]">{rt("Show 120 earlier messages")}</button> : null}
                {eventItems}
                {!renderableEvents.some(isRoomConversationMessage) ? <ConversationEmptyState /> : null}
                </div>
            </div>
            </div>
            {newUpdates > 0 && !props.readOnly ? <button type="button" aria-label={rt("Jump to latest messages")} onClick={() => { followLatest.current = true; setNewUpdates(0); scrollToLatest() }} style={{ bottom: composerHeight + 12 }} className="absolute left-1/2 z-10 -translate-x-1/2 rounded-full border border-[var(--app-border)] bg-[var(--app-bg)] px-4 py-2 text-xs font-semibold text-[var(--app-link)] shadow-lg hover:bg-[var(--app-tool-card-hover-bg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)]">{newUpdates} new {newUpdates === 1 ? 'update' : 'updates'} {rt("· Jump to latest")}</button> : null}
            {!props.readOnly ? <form ref={composerForm} aria-busy={mutation.isPending} onSubmit={e => { e.preventDefault(); if ((text.trim() || images.length) && !recipientsUnavailable && !mutation.isPending && !uploading && !attachments.some(item => item.status === 'failed')) mutation.mutate({ text, imageIds: images.map(image => image.id), recipientIds: recipients.map(x => x.id), ...(!recipients.length ? { recipientSelectionRevision: savedRecipients.data!.recipients.revision } : {}), replyToEventId, ...(referenceEventIds.length ? {referenceEventIds} : {}) }) }} onDragEnter={e => { if (e.dataTransfer.types.includes('Files')) { e.preventDefault(); dragDepth.current++; setDragging(true) } }} onDragLeave={e => { if (e.dataTransfer.types.includes('Files')) { dragDepth.current = Math.max(0, dragDepth.current - 1); if (!dragDepth.current) setDragging(false) } }} onDragOver={e => { if (e.dataTransfer.types.includes('Files')) e.preventDefault() }} onDrop={e => { dragDepth.current = 0; setDragging(false); if (e.dataTransfer.files.length) { e.preventDefault(); addFiles(e.dataTransfer.files) } }} className="relative shrink-0 bg-[var(--app-bg)] px-3 pb-[calc(0.5rem+env(safe-area-inset-bottom))] pt-2">
                {dragging ? <div role="status" className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center border-2 border-dashed border-[var(--app-link)] bg-[var(--app-bg)]/95 text-sm font-semibold text-[var(--app-link)]">{rt("Drop PNG, JPEG or WebP images here")}</div> : null}
                <div className="mx-auto w-full max-w-content">
                    {referenceEventIds.length ? <div aria-label={rt("Forwarding messages")} className="mb-1.5 flex max-h-28 flex-wrap gap-1.5 overflow-y-auto rounded-lg border border-[var(--app-border)] bg-[var(--app-subtle-bg)] p-2 text-xs">{referenceEventIds.map(id => { const source=eventById.get(id); return <span key={id} className="flex min-w-0 max-w-full items-center gap-2 rounded-md bg-[var(--app-bg)] px-2 py-1"><span className="truncate">#{source?.seq ?? '?'} {source?.actor.displayName ?? rt("Referenced message")}</span><button type="button" onClick={() => setReferenceEventIds(current=>current.filter(item=>item!==id))} aria-label={`${rt("Remove reference")} #${source?.seq ?? '?'}`} className="ui-icon-button h-6 w-6 shrink-0">×</button></span> })}<button type="button" onClick={()=>setReferenceEventIds([])} className="ml-auto text-[var(--app-link)]">{rt("Cancel")}</button></div> : null}
                    {replyToEventId ? <div className="mb-1.5 flex items-center gap-2 rounded-lg border border-[var(--app-border)] bg-[var(--app-subtle-bg)] px-3 py-1.5 text-xs"><span className="min-w-0 flex-1 truncate">{rt("Replying to")}{eventById.get(replyToEventId)?.actor.displayName ?? 'room event'}: {eventById.has(replyToEventId) ? eventExcerpt(eventById.get(replyToEventId)!, props.members) : replyToEventId}</span><button type="button" onClick={() => setReplyToEventId(null)} aria-label={rt("Cancel reply")} className="font-semibold text-[var(--app-link)]">{rt("Cancel")}</button></div> : null}
                    {attachments.length ? <div className="mb-1.5 flex max-w-full gap-2 overflow-x-auto pb-1" aria-label={rt("Selected room images")}>{attachments.map((item, index) => <div key={item.key} className="relative w-28 shrink-0 rounded-lg border border-[var(--app-border)] bg-[var(--app-subtle-bg)] p-1">
                        <img src={item.previewUrl} alt={`Attachment ${index + 1}: ${item.file.name || 'image'}`} className="h-16 w-16 rounded object-cover" />
                        <button type="button" aria-label={`Remove ${item.file.name || `image ${index + 1}`}`} onClick={() => void removeImage(item)} className="absolute right-0 top-0 flex h-11 w-11 items-center justify-center rounded-lg bg-[var(--app-bg)] text-lg shadow focus-visible:ring-2 focus-visible:ring-[var(--app-link)]">×</button>
                        <div role="status" className={`mt-1 truncate text-xs ${item.status === 'failed' ? 'text-red-600' : 'text-[var(--app-hint)]'}`} title={item.error ?? item.file.name}>{item.status === 'uploading' ? rt("Uploading…") : item.status === 'failed' ? rt("Failed") : rt("Ready")}</div>
                        {item.status === 'failed' ? <button type="button" aria-label={`Retry ${item.file.name || `image ${index + 1}`}`} onClick={() => void uploadAttachment(item, props.roomId)} className="min-h-11 text-xs font-semibold text-[var(--app-link)]">{rt("Retry")}</button> : null}
                    </div>)}</div> : null}
                    <ChatComposerSurface>
                        {mentionQuery && mentionCandidates.length ? <div role="listbox" aria-label={rt("Mention an agent")} className="absolute bottom-[calc(100%+0.5rem)] left-0 z-30 w-[min(30rem,calc(100vw-2rem))] overflow-hidden ui-dialog p-2">
                            <div className="flex items-center justify-between px-2 pb-1.5 pt-0.5 text-xs font-semibold uppercase tracking-wide text-[var(--app-hint)]"><span>{rt("Mention an agent")}</span><span className="normal-case tracking-normal">{rt("↑↓ choose · Enter select")}</span></div>
                            {mentionCandidates.map((member, index) => { const active = index === mentionIndex; const agent = props.roomAgents.find(item => item.member.id === member.id)?.agent; return <button key={member.id} type="button" role="option" aria-selected={active} onMouseDown={e => e.preventDefault()} onClick={() => chooseMention(member)} className={`flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-left text-sm transition ${active ? 'bg-[var(--app-subtle-bg)] text-[var(--app-link)] ring-1 ring-[var(--app-border)]' : 'hover:bg-[var(--app-subtle-bg)]'}`}><RoomAvatar member={member} members={props.members} /><span className="min-w-0 flex-1"><strong className="block truncate">{member.displayName}</strong><span className="text-xs text-[var(--app-hint)]">@{roomMentionHandle(member)} · {member.kind}</span></span>{agent ? <AgentActivity agent={agent} /> : <span className="text-xs text-[var(--app-hint)]">{rt("State unknown")}</span>}</button> })}
                        </div> : null}
                        <div className="chat-composer-editor-row"><textarea ref={textarea} aria-label={rt("Message the room")} rows={1} value={text} onChange={e => updateComposer(e.target.value, e.target.selectionStart)} onPaste={e => { if (e.clipboardData.files.length) { e.preventDefault(); addFiles(e.clipboardData.files); const target = e.currentTarget, pasted = e.clipboardData.getData('text/plain'); if (pasted) { const start = target.selectionStart, end = target.selectionEnd; const next = text.slice(0, start) + pasted + text.slice(end); updateComposer(next, start + pasted.length); requestAnimationFrame(() => target.setSelectionRange(start + pasted.length, start + pasted.length)) } } }} onClick={e => setMentionQuery(roomMentionQueryAtCursor(text, e.currentTarget.selectionStart))} onKeyUp={e => { if (!['ArrowDown', 'ArrowUp', 'Enter', 'Tab', 'Escape'].includes(e.key)) setMentionQuery(roomMentionQueryAtCursor(text, e.currentTarget.selectionStart)) }} onKeyDown={e => {
                            if (e.nativeEvent.isComposing) return
                            if (mentionQuery && mentionCandidates.length && ['ArrowDown', 'ArrowUp', 'Enter', 'Tab', 'Escape'].includes(e.key)) {
                                e.preventDefault()
                                if (e.key === 'Escape') setMentionQuery(null)
                                else if (e.key === 'ArrowDown') setMentionIndex(index => (index + 1) % mentionCandidates.length)
                                else if (e.key === 'ArrowUp') setMentionIndex(index => (index - 1 + mentionCandidates.length) % mentionCandidates.length)
                                else chooseMention(mentionCandidates[mentionIndex] ?? mentionCandidates[0]!)
                                return
                            }
                            if (e.key === 'Enter' && !e.shiftKey && (composerEnterBehavior === 'send' || e.ctrlKey || e.metaKey)) { e.preventDefault(); if ((text.trim() || images.length) && !recipientsUnavailable && !mutation.isPending && !uploading && !attachments.some(item => item.status === 'failed')) mutation.mutate({ text, imageIds: images.map(image => image.id), recipientIds: recipients.map(x => x.id), ...(!recipients.length ? { recipientSelectionRevision: savedRecipients.data!.recipients.revision } : {}), replyToEventId, ...(referenceEventIds.length ? {referenceEventIds} : {}) }) }
                        }} placeholder={rt("Message the room or type @")} className={composerEditorClass} /></div>
                        <div className="chat-composer-toolbar">
                            <input ref={imagePicker} type="file" accept="image/png,image/jpeg,image/webp" multiple className="sr-only" aria-label={rt("Choose room images")} onChange={e => { if (e.target.files) addFiles(e.target.files) }} />
                            <RoomComposerToolbar attachment={<button type="button" onClick={() => imagePicker.current?.click()} disabled={attachments.length >= 4} aria-label={rt("Attach images")} title={rt("Attach PNG, JPEG or WebP images")} className={composerToolClass}><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" className="h-5 w-5" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="M20 11.5 11.5 20a5 5 0 0 1-7-7l9-9a3.5 3.5 0 0 1 5 5l-9 9a2 2 0 0 1-3-3l8-8" /></svg></button>} recipients={<RoomRecipients key={props.roomId} roomId={props.roomId} members={props.members} targets={deliveryTargets} explicit={Boolean(recipients.length)}/>} settings={<RoomComposerControls roomId={props.roomId} recipientIds={deliveryTargets.map(member=>member.id)} owner={Boolean(props.canUpdateProcessing)}/>}/>
                            <RoomDictationInput key={props.roomId} api={api} roomId={props.roomId}
                                canSend={Boolean(text.trim() || attachments.length)}
                                sendDisabled={recipientsUnavailable || (!text.trim() && !images.length) || uploading || attachments.some(item => item.status === 'failed')}
                                isSending={mutation.isPending} onSend={() => composerForm.current?.requestSubmit()}
                                getCurrentText={() => textRef.current}
                                onTextChange={next => { if (currentRoomId.current === props.roomId) { setText(next); setMentionQuery(null); requestAnimationFrame(() => textarea.current?.focus()) } }} />
                        </div>
                    </ChatComposerSurface>
                    {uploading ? <p role="status" className="mt-1 text-xs text-[var(--app-hint)]">{rt("Uploading and checking image…")}</p> : null}
                    {imageError ? <p role="alert" className="mt-1 text-xs text-red-600">{imageError}</p> : null}
                    {mutation.error ? <p role="alert" className="mt-1 text-xs text-red-600">{rt("Message remains in the composer.")}{mutation.error.message}</p> : null}
                    {deliveryNotice ? <p role="status" className="mt-1 text-xs text-[var(--app-hint)]">{deliveryNotice}</p> : null}
                </div>
            </form> : <div className="border-t border-[var(--app-border)] p-3 text-center text-xs text-[var(--app-hint)]">{rt("Archived room · read-only history")}</div>}
        </section>
    )
}

export function RoomPurgeDialog(props: { room: RoomRecord; open: boolean; onOpenChange: (open: boolean) => void }) {
    const rt = useRoomText()
    const { api } = useAppContext()
    const navigate = useNavigate()
    const queryClient = useQueryClient()
    const [started, setStarted] = useState(false)
    const commandId = useRef<string | null>(null)
    const status = useQuery({ queryKey: ['room-purge', props.room.id],
        queryFn: () => api.getRoomPurge(props.room.id), enabled: props.open && (started || props.room.lifecycleState === 'deleting'),
        refetchInterval: 2_000, retry: false })
    const refresh = async (state: string) => {
        setStarted(true)
        await Promise.all([queryClient.invalidateQueries({ queryKey: ['room-purge', props.room.id] }),
            queryClient.invalidateQueries({ queryKey: queryKeys.rooms })])
        if (state === 'complete') void navigate({ to: '/rooms', replace: true })
    }
    const submit = useMutation({ mutationFn: () => api.purgeRoom(props.room.id, props.room.name, commandId.current ??= uuid()),
        onSuccess: result => refresh(result.job.state) })
    const retry = useMutation({ mutationFn: () => api.retryRoomPurge(props.room.id),
        onSuccess: result => refresh(result.job.state) })
    const retain = useMutation({ mutationFn: (target: { memberId: string; commandId: string; hapiSessionId: string; controlEpoch: number }) =>
        api.retainRoomSession(props.room.id, { memberId: target.memberId, stopCommandId: target.commandId,
            hapiSessionId: target.hapiSessionId, expectedControlEpoch: target.controlEpoch, confirmation: props.room.name }),
        onSuccess: result => refresh(result.job.state) })
    const job = status.data?.job ?? submit.data?.job ?? retry.data?.job
    const busy = submit.isPending || retry.isPending || retain.isPending
    return <Dialog.Root open={props.open} onOpenChange={props.onOpenChange}><Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-40 bg-black/40" />
        <Dialog.Content className="fixed left-1/2 top-1/2 z-50 max-h-[90dvh] w-[min(92vw,32rem)] -translate-x-1/2 -translate-y-1/2 overflow-y-auto ui-dialog ui-form p-5">
            <Dialog.Title className="ui-dialog-title break-words">{rt("Delete")}{props.room.name} permanently?</Dialog.Title>
            <Dialog.Description className="mt-2 text-sm text-[var(--app-hint)]">{rt("This stops Room-owned Agents and permanently removes this Room's data and Agent Room's old backups. Claude/Codex history and external Agents remain.")}</Dialog.Description>
            {job ? <p role="status" className="mt-4 rounded-lg border border-[var(--app-border)] p-3 text-sm">{rt("Deletion:")}{job.state}. {job.lastError ?? (job.state==='blocked'?'Could not confirm that an owned Agent stopped. Room data is retained; the uncertain stop is not repeated automatically.':'')} {job.attachedMembersNotStopped ? `${job.attachedMembersNotStopped} external Agent(s) were not stopped.` : ''}</p> : null}
            {status.error && props.room.lifecycleState === 'deleting' ? <p role="alert" className="mt-3 text-sm text-red-600">{rt("Could not read deletion status:")}{status.error.message}</p> : null}
            {submit.error || retry.error || retain.error ? <p role="alert" className="mt-3 text-sm text-red-600">{submit.error?.message ?? retry.error?.message ?? retain.error?.message}</p> : null}
            {job?.state === 'blocked' ? <div className="mt-3 space-y-3 rounded-lg border border-amber-500/30 p-3 text-sm">
                <p>A session could not be confirmed stopped. You may keep that provider session running and delete its Room data. Room access is revoked; this does not stop the session.</p>
                {job.stops.filter(target => target.state === 'unknown' && target.hapiSessionId && target.controlEpoch !== undefined).map(target =>
                    <button key={target.commandId} type="button" className="ui-button ui-button-danger" disabled={busy}
                        onClick={() => retain.mutate({ ...target, hapiSessionId: target.hapiSessionId!, controlEpoch: target.controlEpoch! })}>{rt("Keep session and continue deletion")}</button>)}
            </div> : null}
            <div className="mt-5 flex justify-end gap-2"><Dialog.Close asChild><button type="button" autoFocus className="ui-button ui-button-ghost">{job || props.room.lifecycleState === 'deleting' ? rt("Close") : rt("Cancel")}</button></Dialog.Close>
                {!job && props.room.lifecycleState !== 'deleting' ? <button type="button" disabled={busy} onClick={() => submit.mutate()} className="ui-button ui-button-danger-fill">{submit.isPending ? rt("Deleting…") : rt("Delete Room")}</button> : null}
                {job && job.state !== 'complete' && job.state !== 'blocked' ? <button type="button" disabled={busy} onClick={() => retry.mutate()} className="ui-button">{rt("Retry cleanup")}</button> : null}
            </div>
        </Dialog.Content>
    </Dialog.Portal></Dialog.Root>
}

function RoomLifecycleControls(props: { room: RoomRecord; members?: RoomMember[]; compact?: boolean }) {
    const rt = useRoomText()
    const { api } = useAppContext()
    const queryClient = useQueryClient()
    const [open, setOpen] = useState(false)
    const [renameOpen, setRenameOpen] = useState(false)
    const [newName, setNewName] = useState(props.room.name)
    const [menuOpen, setMenuOpen] = useState(false)
    const [purgeOpen, setPurgeOpen] = useState(false)
    const [confirmation, setConfirmation] = useState('')
    const roomSnapshot = useQuery({ queryKey: queryKeys.room(props.room.id), queryFn: () => api.getRoom(props.room.id), enabled: open && !props.members })
    const members = props.members ?? roomSnapshot.data?.snapshot.members
    const archiveImpact = useQuery({ queryKey: ['room-archive-impact', props.room.id],
        queryFn: () => api.getRoomArchiveImpact(props.room.id), enabled: open && props.room.lifecycleState === 'active', staleTime: 0 })
    const monitorReminders = useQuery({ queryKey: queryKeys.roomReminders(props.room.id),
        queryFn: () => api.getRoomReminders(props.room.id), enabled: open && props.room.lifecycleState === 'active', staleTime: 0 })
    const activeReminders = monitorReminders.data?.reminders.filter(item => item.state === 'armed' || item.state === 'delivering').length ?? 0
    const commandId = useRef<string | null>(null)
    const renameCommandId = useRef<string | null>(null)
    const mutation = useMutation({
        mutationFn: () => props.room.lifecycleState === 'deleted'
            ? api.restoreRoom(props.room.id, commandId.current ??= uuid())
            : api.deleteRoom(props.room.id, confirmation, commandId.current ??= uuid()),
        onSuccess: async () => {
            setOpen(false)
            setConfirmation('')
            commandId.current = null
            await Promise.all([
                queryClient.invalidateQueries({ queryKey: queryKeys.rooms }),
                queryClient.invalidateQueries({ queryKey: queryKeys.room(props.room.id) }),
                queryClient.invalidateQueries({ queryKey: queryKeys.roomEvents(props.room.id) })
            ])
        }
    })
    const renameMutation = useMutation({
        mutationFn: () => api.renameRoom(props.room.id, renameCommandId.current ??= uuid(), newName.trim()),
        onSuccess: async () => {
            setRenameOpen(false)
            renameCommandId.current = null
            await Promise.all([
                queryClient.invalidateQueries({ queryKey: queryKeys.rooms }),
                queryClient.invalidateQueries({ queryKey: queryKeys.room(props.room.id) })
            ])
        }
    })
    if (props.room.lifecycleState === 'deleting') return <><button type="button" onClick={() => setPurgeOpen(true)} className="min-h-10 rounded-lg px-2 text-xs text-amber-700 focus-visible:ring-2 focus-visible:ring-[var(--app-link)]">{rt("Inspect deletion")}</button><RoomPurgeDialog room={props.room} open={purgeOpen} onOpenChange={setPurgeOpen} /></>
    if (props.room.lifecycleState === 'closed') return <><button type="button" aria-label={`Delete ${props.room.name}`} title={rt("Delete")} onClick={() => setPurgeOpen(true)} className="ui-icon-button ui-button-danger"><svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" className="h-4 w-4"><path d="M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7m4-7v7" /></svg></button><RoomPurgeDialog room={props.room} open={purgeOpen} onOpenChange={setPurgeOpen} /></>
    if (props.room.lifecycleState === 'deleted') return <div className="min-w-0"><Popover.Root><Popover.Trigger asChild><button type="button" aria-label={`Actions for ${props.room.name}`} className={props.compact ? 'ui-icon-button' : roomToolbarButton}><MoreVerticalIcon className="h-5 w-5 lg:h-4 lg:w-4" /></button></Popover.Trigger><Popover.Portal><Popover.Content align="end" sideOffset={8} className="ui-action-menu z-50"><Popover.Close asChild><button type="button" disabled={mutation.isPending} onClick={() => mutation.mutate()} className="ui-menu-item">{rt("Restore room")}</button></Popover.Close><Popover.Close asChild><button type="button" onClick={() => setPurgeOpen(true)} className="ui-menu-item ui-button-danger">{rt("Delete")}</button></Popover.Close></Popover.Content></Popover.Portal></Popover.Root>{mutation.error ? <p role="alert" className="mt-1 text-xs text-red-600">{mutation.error.message}</p> : null}<RoomPurgeDialog room={props.room} open={purgeOpen} onOpenChange={setPurgeOpen} /></div>
    return <><Popover.Root open={menuOpen} onOpenChange={setMenuOpen}><RoomToolbarTooltip label="Room actions"><Popover.Trigger asChild><button type="button" aria-label={`Actions for ${props.room.name}`} aria-expanded={menuOpen} className={props.compact ? 'flex h-10 w-10 shrink-0 items-center justify-center rounded-lg focus-visible:ring-2 focus-visible:ring-[var(--app-link)]' : roomToolbarButton}><MoreVerticalIcon className="h-5 w-5 lg:h-4 lg:w-4" /></button></Popover.Trigger></RoomToolbarTooltip><Popover.Portal><Popover.Content align="end" sideOffset={8} className="ui-action-menu z-50"><button type="button" onClick={() => { setMenuOpen(false); setNewName(props.room.name); setRenameOpen(true) }} className="ui-menu-item">{rt("Rename room")}</button><button type="button" onClick={() => { setMenuOpen(false); setOpen(true) }} className="ui-menu-item">{rt("Archive room")}</button><button type="button" onClick={() => { setMenuOpen(false); setPurgeOpen(true) }} className="ui-menu-item ui-button-danger">{rt("Delete")}</button></Popover.Content></Popover.Portal></Popover.Root>
    <Dialog.Root open={renameOpen} onOpenChange={value => { setRenameOpen(value); if (!value) renameCommandId.current = null }}><Dialog.Portal><Dialog.Overlay className="fixed inset-0 z-40 bg-black/40"/><Dialog.Content className="fixed left-1/2 top-1/2 z-50 w-[min(92vw,28rem)] -translate-x-1/2 -translate-y-1/2 ui-dialog ui-form p-5"><Dialog.Title className="font-semibold">{rt("Rename room")}</Dialog.Title><Dialog.Description className="mt-1 text-sm text-[var(--app-hint)]">{rt("Only this Room's display name changes.")}</Dialog.Description><label className="mt-4 block text-sm">{rt("Room name")}<input autoFocus value={newName} onChange={event => { setNewName(event.target.value); renameCommandId.current = null }} maxLength={120} className="ui-field mt-2"/></label>{renameMutation.error ? <p role="alert" className="mt-2 text-xs text-red-600">{renameMutation.error.message}</p> : null}<div className="mt-4 flex justify-end gap-2"><Dialog.Close asChild><button type="button" className="ui-button ui-button-ghost">{rt("Cancel")}</button></Dialog.Close><button type="button" disabled={!newName.trim() || newName.trim() === props.room.name || renameMutation.isPending} onClick={() => renameMutation.mutate()} className="min-h-10 rounded-lg bg-[var(--app-button)] px-4 text-[var(--app-button-text)] disabled:opacity-40">{rt("Save")}</button></div></Dialog.Content></Dialog.Portal></Dialog.Root>
    <Dialog.Root open={open} onOpenChange={value => { setOpen(value); if (!value) { setConfirmation(''); commandId.current = null } }}>
        <Dialog.Portal><Dialog.Overlay className="fixed inset-0 z-40 bg-black/40" /><Dialog.Content className="fixed left-1/2 top-1/2 z-50 w-[min(92vw,32rem)] -translate-x-1/2 -translate-y-1/2 rounded-[22px] border border-[var(--app-border)] bg-[var(--app-dialog-bg)] p-6 shadow-[0_28px_90px_rgba(2,8,23,.32)]">
            <Dialog.Title className="break-words text-lg font-semibold">{rt("Archive")}{props.room.name}?</Dialog.Title>
            <Dialog.Description className="mt-2 text-sm leading-6 text-[var(--app-hint)]">This archives the room and pauses chat, reminders, Manager wake and deliveries. Native sessions keep running. History and members remain available for recovery; canceled deliveries will not be replayed.</Dialog.Description>
            <p className="mt-3 text-xs text-[var(--app-hint)]">{members ? `${members.filter(member => member.origin === 'owned').length} Room-owned members and ${members.filter(member => member.origin === 'attached').length} external members remain linked.` : 'Checking linked members…'} {rt("Owner control remains paused until explicitly released.")}</p>
            {archiveImpact.data?.socketWatchTarget ? <p role="alert" className="mt-3 rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-sm text-amber-900 dark:text-amber-200">This room is the socket-watch alert target. Move the watcher to another active room before archiving; otherwise its incidents cannot appear in chat. A local macOS notification is only a best-effort fallback.</p> : null}
            {activeReminders ? <p role="alert" className="mt-3 rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-sm text-amber-900 dark:text-amber-200">Monitor has {activeReminders} active reminder{activeReminders === 1 ? '' : 's'} targeting this room. Cancel or move them before archiving; a later delivery will receive 409.</p> : null}
            {archiveImpact.error || monitorReminders.error ? <p role="alert" className="mt-3 text-xs text-amber-800 dark:text-amber-200">Could not check every alert target. Review socket-watch and Monitor before archiving.</p> : null}
            <label className="mt-4 block text-sm font-medium">Type the exact room name<input autoFocus aria-label="Confirm room name" value={confirmation} onChange={event => setConfirmation(event.target.value)} className="mt-2 w-full rounded-xl border border-[var(--app-border)] bg-transparent px-3 py-2 outline-none focus:border-red-500" /></label>
            {mutation.error ? <p role="alert" className="mt-2 text-xs text-red-600">{mutation.error.message}</p> : null}
            <div className="mt-5 flex justify-end gap-2"><Dialog.Close asChild><button type="button" className="rounded-lg px-3 py-2 text-sm">{rt("Cancel")}</button></Dialog.Close><button type="button" disabled={confirmation !== props.room.name || mutation.isPending || !members} onClick={() => mutation.mutate()} className="rounded-lg bg-red-600 px-4 py-2 text-sm font-semibold text-white disabled:opacity-40">{mutation.isPending ? rt("Archiving…") : rt("Archive room")}</button></div>
        </Dialog.Content></Dialog.Portal>
    </Dialog.Root><RoomPurgeDialog room={props.room} open={purgeOpen} onOpenChange={setPurgeOpen} /></>
}

function SelectedRoom(props: { roomId: string; rooms: RoomRecord[]; inventory: RoomAgentInventoryItem[]; inventoryError?: string; onSelectRoom: (roomId: string) => void; onCreateRoom: () => void; onSettings: () => void }) {
    const rt = useRoomText()
    const { api, user } = useAppContext()
    const queryClient = useQueryClient()
    const [roomsOpen, setRoomsOpen] = useState(() => typeof window !== 'undefined' && window.matchMedia('(min-width: 1024px)').matches)
    const [agentsOpen, setAgentsOpen] = useState(() => typeof window !== 'undefined' && window.matchMedia('(min-width: 1024px)').matches)
    const latency = useQuery({ queryKey: ['room-hub-latency'], queryFn: async () => { const start = performance.now(); await api.getHealth(); return Math.round(performance.now() - start) }, refetchInterval: 30_000, refetchIntervalInBackground: false, retry: false })
    const [jumpRequest, setJumpRequest] = useState<{ roomId: string; eventId: string; nonce: string } | null>(null)
    const jumpToSearchResult = (eventId: string) => setJumpRequest({ roomId: props.roomId, eventId, nonce: uuid() })
    const snapshot = useQuery({ queryKey: queryKeys.room(props.roomId), queryFn: () => api.getRoom(props.roomId) })
    const events = useQuery({ queryKey: queryKeys.roomEvents(props.roomId), queryFn: async () => {
        const key = queryKeys.roomEvents(props.roomId)
        const loaded = await loadRoomEventHistory(afterSeq => api.getRoomEvents(props.roomId, afterSeq),
            queryClient.getQueryData<RoomEventHistory>(key))
        return mergeRoomEventHistory(loaded, queryClient.getQueryData<RoomEventHistory>(key))
    } })
    const nativeManager = snapshot.data?.snapshot.members.some(member => member.id === snapshot.data?.snapshot.room.managerMemberId && member.executionBackend === 'native-hapi') ?? false
    const questions = useQuery({ queryKey: queryKeys.roomClaudeQuestions(props.roomId), queryFn: () => api.getRoomClaudeQuestions(props.roomId), refetchInterval: 2_000, refetchIntervalInBackground: false, enabled: !nativeManager })
    const nativePrompts = useQuery({ queryKey: ['room-native-prompts', props.roomId], queryFn: () => api.getRoomNativePrompts(props.roomId), refetchInterval: 2_000, retry: false,
        enabled: snapshot.data?.snapshot.room.lifecycleState === 'active' && !nativeManager })
    const codexQuestions = useQuery({ queryKey: ['room-codex-questions', props.roomId], queryFn: () => api.getRoomCodexQuestions(props.roomId), refetchInterval: 2_000, retry: false,
        enabled: snapshot.data?.snapshot.room.lifecycleState === 'active' && !nativeManager })
    if (snapshot.isLoading || events.isLoading) return <div className="flex flex-1 items-center justify-center text-sm text-[var(--app-hint)]">{rt("Loading room…")}</div>
    if (snapshot.error || events.error || !snapshot.data) return <div role="alert" className="m-6 text-sm text-red-600">{snapshot.error?.message ?? events.error?.message ?? 'Room not found'}</div>
    const members = snapshot.data.snapshot.members
    const currentRoom = snapshot.data.snapshot.room
    const selectRoom = (id: string) => { props.onSelectRoom(id); if (typeof window !== 'undefined' && window.matchMedia('(max-width: 1023px)').matches) setRoomsOpen(false) }
    const latencyDot = !latency.isSuccess ? 'bg-[var(--app-hint)]' : latency.data < 250 ? 'bg-emerald-500' : latency.data < 800 ? 'bg-amber-500' : 'bg-rose-500'
    const header = <header className="ui-room-header flex items-center gap-1 border-b border-[var(--app-border)] px-2 pt-[env(safe-area-inset-top)] sm:grid sm:grid-cols-[1fr_minmax(0,auto)_1fr] sm:gap-3 sm:px-4">
        <div className="flex min-w-0 items-center gap-2"><img src="/icon.svg?v=agent-mark-v4" alt="Agent Room" className="h-8 w-8 shrink-0 rounded-lg"/><div className="min-w-0"><span className="hidden text-sm font-semibold leading-5 sm:block">Agent Room</span><span title="Browser to Hub round-trip time" role="status" className="flex items-center gap-1 whitespace-nowrap text-[10px] tabular-nums text-[var(--app-hint)] sm:gap-1.5 sm:text-xs"><span aria-hidden="true" className={`h-1.5 w-1.5 rounded-full ${latencyDot}`}/>{latency.isSuccess?`${latency.data} ms`:'—'}</span></div></div>
        <strong className="min-w-0 flex-1 truncate text-sm sm:max-w-[35vw] sm:text-center" title={currentRoom.name}>{currentRoom.name}</strong>
        <nav aria-label={rt("Room navigation")} className="flex shrink-0 items-center justify-end gap-1">
            <button type="button" onClick={() => setRoomsOpen(value => !value)} aria-label={roomsOpen ? rt("Hide rooms sidebar") : rt("Show rooms sidebar")} aria-expanded={roomsOpen} className={roomToolbarButton}><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" className="h-5 w-5" aria-hidden="true"><rect x="2.5" y="4" width="19" height="16" rx="2"/><path d="M9 4v16"/></svg></button>
            {currentRoom.lifecycleState === 'active' ? <button type="button" onClick={() => setAgentsOpen(value => !value)} aria-label={agentsOpen ? rt("Hide agents sidebar") : rt("Show agents sidebar")} aria-expanded={agentsOpen} className={roomToolbarButton}><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" className="h-5 w-5" aria-hidden="true"><rect x="2.5" y="4" width="19" height="16" rx="2"/><path d="M15 4v16"/></svg></button> : null}
            {user?.id === currentRoom.ownerUserId ? <RoomMessageSearch key={props.roomId} roomId={props.roomId} onJump={jumpToSearchResult} triggerClassName={roomToolbarButton} /> : null}
            {currentRoom.lifecycleState === 'active' ? <RoomToolbarTooltip label={rt("Reminders")}><RoomReminders roomId={props.roomId} members={members} triggerClassName={roomToolbarButton} iconOnly /></RoomToolbarTooltip> : null}
            <RoomNavigationActions onSettings={props.onSettings} />
        </nav>
    </header>
    const roomSidebar = <div className={`${roomsOpen ? 'flex' : 'hidden'} fixed inset-y-0 left-0 z-40 w-[min(20rem,85vw)] bg-[var(--app-bg)] shadow-xl lg:relative lg:inset-auto lg:z-auto lg:w-64 lg:shrink-0 lg:shadow-none`}>
        <RoomSidebar rooms={props.rooms} selectedRoomId={props.roomId} selectedMembers={members} onSelect={selectRoom} onCreate={props.onCreateRoom} />
    </div>
    const mobileBackdrop = roomsOpen || agentsOpen ? <button type="button" aria-label={rt("Close sidebar")} onClick={() => { setRoomsOpen(false); setAgentsOpen(false) }} className="fixed inset-0 z-30 bg-black/40 lg:hidden" /> : null
    if (currentRoom.lifecycleState !== 'active') return <div className="flex min-h-0 flex-1 flex-col">
        {header}
        {mobileBackdrop}
        <div className="flex min-h-0 flex-1">{roomSidebar}<div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <p role="status" className="border-b border-amber-500/20 bg-amber-500/10 px-4 py-3 text-sm text-amber-800 dark:text-amber-200">{currentRoom.lifecycleState === 'deleted' ? 'Archived room. History is read-only. Manager and agents are not stopped; Room messages, wake and automation are paused.' : currentRoom.lifecycleState === 'deleting' ? 'Room deletion is in progress. History remains read-only. Check each Agent result; blocked targets are not confirmed stopped.' : 'Room closed. History is read-only. External Agents and project files were not deleted; unconfirmed cleanup results remain visible.'}</p>
        <RoomConversation roomId={props.roomId} members={members} historicalMembers={snapshot.data.snapshot.historicalMembers} events={events.data?.events ?? []} questions={[]} codexQuestions={[]} nativePrompts={[]} questionsLoaded roomAgents={[]} jumpRequest={jumpRequest} readOnly />
        </div></div>
    </div>
    const roomAgents: Array<{member:RoomMember;agent:RoomAgentInventoryItem|null}> = []
    return (
        <div className="flex min-h-0 flex-1 flex-col">
            {header}
            {mobileBackdrop}
            <div className="flex min-h-0 flex-1">
                {roomSidebar}
                <div className="flex min-h-0 min-w-0 flex-1 flex-col">
                <NativeRoomWorkingAgents room={currentRoom} />
                <RoomConversation roomId={props.roomId} members={members} historicalMembers={snapshot.data.snapshot.historicalMembers} events={events.data?.events ?? []} questions={nativeManager?[]:questions.data?.questions ?? []} codexQuestions={nativeManager?[]:codexQuestions.data?.questions ?? []} nativePrompts={nativeManager?[]:nativePrompts.data?.prompts ?? []} questionsLoaded={nativeManager||questions.isSuccess} roomAgents={roomAgents} jumpRequest={jumpRequest} canUpdateProcessing={user?.id === currentRoom.ownerUserId} />
                </div>
                <div className={`${agentsOpen ? 'flex' : 'hidden'} fixed inset-y-0 right-0 z-40 w-[min(20rem,90vw)] bg-[var(--app-bg)] shadow-xl lg:relative lg:inset-auto lg:z-auto lg:w-64 lg:shrink-0 lg:shadow-none`}><RoomAgentSidebar key={currentRoom.id} room={currentRoom} events={events.data?.events??[]} onJump={jumpToSearchResult} onClose={() => setAgentsOpen(false)} /></div>
            </div>
        </div>
    )
}

export default function RoomsPage() {
    const rt = useRoomText()
    const { api } = useAppContext()
    const navigate = useNavigate()
    const matchRoute = useMatchRoute()
    const match = matchRoute({ to: '/rooms/$roomId' })
    const selectedRoomId = match ? match.roomId : null
    const [creating, setCreating] = useState(false)
    const [emptyCreateDismissed,setEmptyCreateDismissed] = useState(false)
    const rooms = useQuery({ queryKey: queryKeys.rooms, queryFn: () => api.getRooms() })
    const list = [...(rooms.data?.rooms ?? []), ...(rooms.data?.deletedRooms ?? [])]
    const firstRoomId = list[0]?.id
    useEffect(() => {
        if (!creating && !selectedRoomId && firstRoomId) void navigate({ to: '/rooms/$roomId', params: { roomId: firstRoomId }, replace: true })
    }, [creating, firstRoomId, navigate, selectedRoomId])
    if (rooms.isLoading) return <div className="flex h-full items-center justify-center text-sm text-[var(--app-hint)]">{rt("Loading rooms…")}</div>
    if (rooms.error) return <div role="alert" className="p-6 text-sm text-red-600">{rooms.error.message}</div>
    if (creating || (!selectedRoomId && list.length === 0 && !emptyCreateDismissed)) return <CreateRoom onCancel={() => {setCreating(false);setEmptyCreateDismissed(true)}} onCreated={roomId => { setCreating(false); navigate({ to: '/rooms/$roomId', params: { roomId } }) }} onSettings={() => void navigate({ to: '/settings', search: selectedRoomId ? { returnRoom: selectedRoomId } : {} })} />
    if (!selectedRoomId && list.length === 0) return <main className="flex h-full flex-col bg-[var(--app-bg)]">
        <header className="flex justify-end border-b border-[var(--app-border)] p-3"><RoomNavigationActions onSettings={() => void navigate({to:'/settings'})}/></header>
        <div className="flex flex-1 flex-col items-center justify-center gap-3"><p className="text-sm text-[var(--app-hint)]">{rt("No rooms yet")}</p><button type="button" className="ui-button" onClick={() => setCreating(true)}>{rt("New Room")}</button></div>
    </main>
    if (!selectedRoomId && firstRoomId) return <div className="flex h-full items-center justify-center text-sm text-[var(--app-hint)]">{rt("Opening room…")}</div>
    return (
        <div className="flex h-full min-h-0 flex-col bg-[var(--app-bg)] text-[var(--app-fg)]">
            {selectedRoomId ? <SelectedRoom roomId={selectedRoomId} rooms={list} inventory={[]} onSelectRoom={id => void navigate({ to: '/rooms/$roomId', params: { roomId: id }, replace: true })} onCreateRoom={() => setCreating(true)} onSettings={() => void navigate({ to: '/settings', search: { returnRoom: selectedRoomId } })} /> : null}
        </div>
    )
}
