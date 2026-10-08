import { useRoomText } from '@/lib/room-ui'
import { nativeMemberStatus, compactMemberStatus } from '@/lib/nativeRoomStatus'
import { stopNativeTurn } from '@/lib/nativeTurnStop'
export { nativeMemberStatus } from '@/lib/nativeRoomStatus'
import { NativeAgentSettings } from './NativeAgentSettings'
import { NativeAgentSkills } from './NativeAgentSkills'
import { NativeAgentRuntimeSettings } from './NativeAgentRuntimeSettings'
import { useEffect, useMemo, useRef, useState } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import * as Popover from '@radix-ui/react-popover'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { RoomMember, RoomRecord } from '@hapi/protocol/rooms'
import type { Session } from '@/types/api'
import { useAppContext } from '@/lib/app-context'
import { queryKeys } from '@/lib/query-keys'
import { useSession } from '@/hooks/queries/useSession'
import { useMessages } from '@/hooks/queries/useMessages'
import { SessionChat } from '@/components/SessionChat'
import { NativeConversationDetails } from '@/components/NativeConversationDetails'
import { ChoiceSelect } from '@/components/ui/choice-select'
import { RoomDirectoryPicker } from './RoomDirectoryPicker'
import { RoomAvatar } from './RoomIdentity'
import { MoreVerticalIcon } from '@/components/icons'
import { RoomFilePreviewProvider } from '@/lib/roomFilePreview'
import { decodeBase64 } from '@/lib/utils'
import { RoomMarkdown } from './RoomMarkdown'
import { downloadBase64File } from '@/lib/file-download'
import { RoomAgentSection } from './RoomAgentSection'

type ContextPolicy={mode:'off'}|{mode:'automatic';triggerPercent:number;reserveTokens:number}|{mode:'notify-only';triggerPercent:number}
export type NativeRoomMember=RoomMember & {profile:{lifecycle:'permanent'|'task';revision:number;contextPolicy:ContextPolicy;archivedAt:number|null}|null;session:Session|null}
type Launch={commandId:string;memberId:string;assignmentId:string;objective:string;state:string;nativeSessionKey:string|null;provider:string;workspace:string}
export type NativeRoomState={historicalMembers?:import('@hapi/protocol/rooms').RoomMemberIdentity[];fallback?:boolean;members:Member[];launches:Launch[];operations:Array<{memberId:string;state:string;commandId:string;controlEpoch:number;action:'stop'|'archive'|'remove'}>;delegation:{revision:number;policy:{managerMayCreateTaskAgents:boolean;allowUnknownProviderResource?:boolean;allowedProviders:Array<'claude'|'codex'>;allowedWorkspaceRoots:string[];maxConcurrent:number;maxPerAssignment:number;maxTotal:number;maxTokensPerTask:number}}}
type Member=NativeRoomMember
type State=NativeRoomState
const button='ui-button'
const field='ui-field'
const uuid=()=>crypto.randomUUID()
/** Only trusted active native turns produce a working avatar, never mere connectivity. */
export function NativeRoomWorkingAgents({room}:{room:RoomRecord}) {
    const rt = useRoomText()
    const {api,user}=useAppContext()
    const owner=user?.id===room.ownerUserId
    const state=useQuery({queryKey:['native-room',room.id],queryFn:()=>api.nativeRoom<State>(room.id,'state'),
        enabled:owner,refetchInterval:2000,refetchIntervalInBackground:false})
    const members=state.data?.members??[]
    const working=members.filter(member=>member.executionBackend==='native-hapi'&&member.state!=='removed'&&!member.profile?.archivedAt&&member.session?.active&&member.session.thinking&&!Object.keys(member.session.agentState?.requests??{}).length)
    if(!owner||!working.length)return null
    return <div aria-label={rt("Working Agents")} className="flex shrink-0 flex-wrap items-center gap-2 border-b border-[var(--app-border)] px-4 py-1.5">
        {working.map(member=><span key={member.id} className="room-working-avatar" title={`${member.displayName}: working`} aria-label={`${member.displayName}: working`}><RoomAvatar member={member} members={members} size={24}/></span>)}
    </div>
}

export function NativeRoomFilePreview({roomId,memberId,path,onClose}:{roomId:string;memberId:string;path:string|null;onClose:()=>void}) {
    const rt = useRoomText()
    const {api}=useAppContext()
    const [source,setSource]=useState(false)
    useEffect(()=>setSource(false),[path])
    const file=useQuery({queryKey:['native-room-file',roomId,memberId,path],
        queryFn:()=>api.readNativeRoomFile(roomId,memberId,path!),enabled:Boolean(path)})
    const result=file.data
    const decoded=typeof result?.content==='string'?decodeBase64(result.content):null
    const extension=path?.split('.').pop()?.toLowerCase()
    const imageMime:Record<string,string>={png:'image/png',jpg:'image/jpeg',jpeg:'image/jpeg',gif:'image/gif',webp:'image/webp',svg:'image/svg+xml'}
    const markdown=extension==='md'||extension==='markdown'
    const mime=extension?imageMime[extension]:undefined
    const filename=path?.split(/[/\\]/).pop()||'file'
    return <Dialog.Root open={Boolean(path)} onOpenChange={open=>{if(!open)onClose()}}><Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-[60] bg-black/60"/>
        <Dialog.Content aria-describedby={undefined} className="fixed inset-4 z-[70] flex min-h-0 flex-col rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] p-4 shadow-xl sm:inset-12">
            <div className="flex shrink-0 items-center justify-between gap-3"><Dialog.Title className="min-w-0 truncate text-sm font-semibold">{path}</Dialog.Title><div className="flex shrink-0 gap-2">
                {markdown&&decoded?.ok?<button type="button" className={button} aria-pressed={source} onClick={()=>setSource(value=>!value)}>{source?rt("Preview"):rt("Source")}</button>:null}
                {result?.success&&typeof result.content==='string'?<button type="button" className={button} onClick={()=>downloadBase64File(filename,result.content!,mime)}>{rt("Download")}</button>:null}
                <Dialog.Close className={button}>{rt("Close")}</Dialog.Close></div></div>
            <div className="mt-3 min-h-0 flex-1 overflow-auto rounded-md border border-[var(--app-border)] p-3">
                {file.isLoading?<p role="status">{rt("Loading file…")}</p>:file.error?<p role="alert">{file.error.message}</p>:!result?.success?<p role="alert">{result?.error??'File unavailable'}</p>
                    :mime&&result.content?<img src={`data:${mime};base64,${result.content}`} alt={filename} className="max-h-full max-w-full object-contain"/>
                    :decoded?.ok&&!decoded.text.includes('\0')?markdown&&!source?<div className="ui-chat-copy"><RoomMarkdown text={decoded.text}/></div>:<pre className="whitespace-pre-wrap break-words font-mono text-xs">{decoded.text}</pre>
                    :<p>{rt("Binary file. Use Download to open it.")}</p>}
            </div>
        </Dialog.Content>
    </Dialog.Portal></Dialog.Root>
}

export function NativeConversation({roomId,member,onClose,restoreFocus,onSettings}:{roomId:string;member:Member;onClose:()=>void;restoreFocus:()=>void;onSettings?:()=>void}) {
    const rt = useRoomText()
    const {api}=useAppContext(),cache=useQueryClient()
    const readApi=useMemo(()=>api.forRoomAgent(roomId,member.id,member.sessionId!,member.controlEpoch),
        [api,roomId,member.id,member.sessionId,member.controlEpoch])
    const detail=useSession(readApi,member.sessionId),messages=useMessages(readApi,member.sessionId)
    const [error,setError]=useState<string|null>(null),[sending,setSending]=useState(false),sendInFlight=useRef(false)
    const [controlRequired,setControlRequired]=useState(false)
    const [closing,setClosing]=useState(false),closeInFlight=useRef(false)
    const knownControl=useRef({epoch:member.controlEpoch,held:member.automationHeld})
    useEffect(()=>{knownControl.current={epoch:member.controlEpoch,held:member.automationHeld}},[member.controlEpoch,member.automationHeld])
    const [stopping,setStopping]=useState(false),stopInFlight=useRef(false)
    const [settlement,setSettlement]=useState<{attemptId:string;status:'success'|'error'}|null>(null)
    const [filePath,setFilePath]=useState<string|null>(null)
    useEffect(()=>{const id=setInterval(()=>{void messages.refetch();void detail.refetch()},2000);return ()=>clearInterval(id)},[member.sessionId])
    const control=useMutation({mutationFn:(held:boolean)=>api.nativeRoom(roomId,`agents/${member.id}/control`,{held,expectedControlEpoch:member.controlEpoch}),onSuccess:(_result,held)=>{if(knownControl.current.epoch===member.controlEpoch)knownControl.current={epoch:member.controlEpoch,held};return cache.invalidateQueries({queryKey:['native-room',roomId]})}})
    const closeConversation=async()=>{
        if(closeInFlight.current)return
        if(sendInFlight.current||stopInFlight.current||control.isPending){setError('Wait for the current request to finish before closing.');return}
        closeInFlight.current=true;setClosing(true);setError(null)
        try {
            if(knownControl.current.epoch===member.controlEpoch&&knownControl.current.held)
                await control.mutateAsync(false)
            // Composer unmount persists its draft under the immutable HAPI ID.
            // Closing never submits input or answers a pending question.
            onClose()
        } catch(reason) {
            setError(`Could not release control. Chat remains open. ${reason instanceof Error?reason.message:String(reason)}`)
        } finally {closeInFlight.current=false;setClosing(false)}
    }
    const session=detail.session
    useEffect(()=>{if(member.automationHeld)setControlRequired(false)},[member.automationHeld])
    const roomApi=useMemo(()=>{
        const scoped=Object.create(readApi) as typeof api
        const answer=async(requestId:string,choice:Record<string,unknown>)=>{
            if(closeInFlight.current)throw new Error('Chat is closing; wait for control to be released.')
            if(!member.automationHeld){setControlRequired(true);throw new Error('Take control to answer this request.')}
            try { await api.nativeRoom(roomId,`agents/${member.id}/requests/${encodeURIComponent(requestId)}/answer`,{
                expectedControlEpoch:member.controlEpoch,...choice
            }) } catch(reason) {
                if(reason instanceof Error&&/take control before answering/i.test(reason.message))setControlRequired(true)
                throw reason
            }
        }
        scoped.approvePermission=async(sessionId,requestId,options)=>{
            if(sessionId!==member.sessionId)throw new Error('Native session changed')
            const choice=typeof options==='object'?options:undefined
            if(typeof options==='string'||choice?.mode||choice?.allowTools?.length||choice?.decision==='approved_for_session')
                throw new Error('Only a single request can be approved from this Room')
            await answer(requestId,{decision:choice?.decision??'approved',...(choice?.answers?{answers:choice.answers}:{})})
        }
        scoped.denyPermission=async(sessionId,requestId,options)=>{
            if(sessionId!==member.sessionId)throw new Error('Native session changed')
            await answer(requestId,{decision:options?.decision??'denied'})
        }
        scoped.abortSession=async sessionId=>{
            if(closeInFlight.current)throw new Error('Chat is closing; wait for control to be released.')
            if(sessionId!==member.sessionId||!detail.session?.thinking)throw new Error('No active native turn to stop')
            if(!member.automationHeld)throw new Error('Take control before stopping output.')
            if(stopInFlight.current)throw new Error('A stop request is already being checked.')
            const observedAt=detail.session.activeTurnStartedAt??detail.session.thinkingAt
            stopInFlight.current=true;setStopping(true);setError(null)
            try { await stopNativeTurn({sessionId,thinkingAt:observedAt,
                request:()=>api.nativeRoom(roomId,`agents/${member.id}/turn/abort`,{
                    expectedControlEpoch:member.controlEpoch,expectedThinkingAt:observedAt
                }),
                inspect:async()=>{const result=await readApi.getSession(sessionId);if(!result.session)throw new Error('Session is unavailable');return result.session}
            })
            await detail.refetch()
            } finally { stopInFlight.current=false;setStopping(false) }
        }
        return scoped
    },[api,readApi,roomId,member.id,member.sessionId,member.controlEpoch,member.automationHeld,detail.session?.thinking,detail.session?.thinkingAt,detail.session?.activeTurnStartedAt])
    return <Dialog.Root open onOpenChange={open=>{if(!open)void closeConversation()}}><Dialog.Portal><Dialog.Overlay className="fixed inset-0 z-40 bg-black/50"/><Dialog.Content aria-describedby={undefined} onCloseAutoFocus={event=>{event.preventDefault();restoreFocus()}} className="fixed inset-0 z-50 flex min-h-0 flex-col bg-[var(--app-bg)] sm:inset-4 sm:rounded-xl"><Dialog.Title className="sr-only">{member.displayName} {rt("native conversation")}</Dialog.Title>
        {controlRequired?<div role="alert" className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--app-border)] bg-[var(--app-subtle-bg)] px-4 py-3 text-sm"><p>{rt("Take control to answer this request. Then choose Allow or Deny again.")}</p><button type="button" className={button} disabled={closing||control.isPending||!session?.active} onClick={()=>control.mutate(true)}>{control.isPending?rt("Taking control…"):rt("Take control")}</button></div>:null}
        {error||control.error?<p role="alert" className="p-2 text-sm text-amber-700">{error??control.error?.message}</p>:null}
        {session?<RoomFilePreviewProvider open={setFilePath}><SessionChat roomMode api={roomApi} session={session} messages={messages.messages} messagesWarning={messages.warning} hasMoreMessages={messages.hasMore} isSyncingTail={messages.isSyncingTail} hasLoadedMessages={messages.hasLoadedMessages} isLoadingMoreMessages={messages.isLoadingMore} isSending={sending||closing} sendSettlement={settlement} viewMode={messages.viewMode} messagesVersion={messages.messagesVersion} historyVersion={messages.historyVersion} tailRevision={messages.tailRevision} onBack={()=>void closeConversation()} onRefresh={messages.refetch} onLoadMore={messages.loadMore} onCancelLoadMore={messages.cancelLoadMore} onViewModeChange={messages.setViewMode}
            roomHeader={<div className="shrink-0 border-b border-[var(--app-border)]"><header className="flex flex-wrap items-center justify-between gap-2 p-3"><div><strong>{member.displayName}</strong><p className="text-xs">{rt(nativeMemberStatus({...member,session}))}{member.automationHeld?rt(" · Your control"):''}</p></div><div className="flex gap-2">{onSettings?<button type="button" className={button} onClick={onSettings}>{rt("Settings")}</button>:null}<button className={button} disabled={closing||control.isPending||!session.active} onClick={()=>control.mutate(!member.automationHeld)}>{member.automationHeld?rt("Release control"):rt("Take control")}</button><button className={button} disabled={closing||stopping||!member.automationHeld||!session.thinking} onClick={()=>void roomApi.abortSession(session.id).catch(reason=>setError(reason instanceof Error?reason.message:String(reason)))}>{stopping?rt("Stopping…"):rt("Stop output")}</button><Dialog.Close disabled={closing||sending||stopping||control.isPending} className={button}>{closing?rt("Releasing…"):rt("Back to Room")}</Dialog.Close></div></header><NativeConversationDetails session={session}/></div>}
            onSend={async(text,attachments,scheduledAt)=>{
                if(closeInFlight.current){setError('Chat is closing; wait for control to be released.');return false}
                if(!member.automationHeld){setError('Take control before sending directly. Room automation remains paused until you release it.');return false}
                if(attachments?.length||scheduledAt){setError('Send images or scheduled messages through the Room. Direct native input is text only.');return false}
                if(sendInFlight.current){setError('The current message is still being checked.');return false}
                const id=uuid();sendInFlight.current=true;setSending(true);setError(null)
                try{const result=await api.nativeRoom<{state:string}>(roomId,`agents/${member.id}/input`,{commandId:id,expectedControlEpoch:member.controlEpoch,text});if(result.state!=='accepted')throw new Error('Input is uncertain. Inspect the conversation; do not resend automatically.');setSettlement({attemptId:id,status:'success'});await messages.refetch();return {attemptId:id}}
                catch(e){setError(e instanceof Error?e.message:String(e));setSettlement({attemptId:id,status:'error'});return false}finally{sendInFlight.current=false;setSending(false)}
            }}/></RoomFilePreviewProvider>:<p role="status" className="p-4">{detail.error??'Loading native conversation…'} <button className={button} disabled={closing||control.isPending} onClick={()=>void closeConversation()}>{closing?rt("Releasing…"):rt("Back to Room")}</button></p>}
        <NativeRoomFilePreview roomId={roomId} memberId={member.id} path={filePath} onClose={()=>setFilePath(null)}/>
    </Dialog.Content></Dialog.Portal></Dialog.Root>
}

export function NativeRoomAgents({room, sidebar = false, withTitle = true}:{room:RoomRecord;sidebar?:boolean;withTitle?:boolean}) {
    const rt = useRoomText()
    const {api,user}=useAppContext(),cache=useQueryClient()
    const owner=user?.id===room.ownerUserId
    const state=useQuery({queryKey:['native-room',room.id],queryFn:()=>api.nativeRoom<State>(room.id,'state'),enabled:owner,refetchInterval:2000,refetchIntervalInBackground:false})
    const machines=useQuery({queryKey:['native-room-machines'],queryFn:()=>api.getMachines(),enabled:owner,refetchInterval:10000})
    const machine=machines.data?.localRoomRunnerId??''
    const [open,setOpen]=useState(false),[selected,setSelected]=useState<string|null>(null),[error,setError]=useState<string|null>(null)
    const [settingsMemberId,setSettingsMemberId]=useState<string|null>(null)
    const [taskGroupOpen,setTaskGroupOpen]=useState<Record<string,boolean>>({})
    const conversationTrigger=useRef<HTMLButtonElement|null>(null)
    const [renaming,setRenaming]=useState<Member|null>(null),[renameName,setRenameName]=useState('')
    const [lifecycle,setLifecycle]=useState<'permanent'|'task'>('permanent'),[provider,setProvider]=useState<'claude'|'codex'>('codex')
    const [name,setName]=useState(''),[objective,setObjective]=useState(''),[workspace,setWorkspace]=useState(room.directory)
    const [mode,setMode]=useState<'new'|'resume'>('new'),[saved,setSaved]=useState<Array<{nativeSessionId:string;providerStoreFingerprint:string;title:string}>>([]),[savedID,setSavedID]=useState('')
    const [nextSaved,setNextSaved]=useState<number|null>(null),[adoptConfirmed,setAdoptConfirmed]=useState(false)
    const [command,setCommand]=useState(uuid)
    const refresh=async()=>{await Promise.all([cache.invalidateQueries({queryKey:['native-room',room.id]}),cache.invalidateQueries({queryKey:queryKeys.room(room.id)})])}
    const change=useMutation({mutationFn:async(fn:()=>Promise<unknown>)=>fn(),onSuccess:refresh,onError:e=>setError(e.message)})
    useEffect(()=>{setSelected(null);setSettingsMemberId(null);setOpen(false);setTaskGroupOpen({});setWorkspace(room.directory);setSaved([]);setSavedID('');setCommand(uuid())},[room.id])
    const selectedMember=state.data?.members.find(m=>m.id===selected)
    const settingsMember=state.data?.members.find(m=>m.id===settingsMemberId)
    if(!owner)return <p className="p-3 text-sm">{rt("Member controls are available to the Room owner.")}</p>
    const list=state.data?.members??[],permanent=list.filter(m=>!m.profile?.archivedAt&&(m.profile?.lifecycle==='permanent'||m.kind==='manager')),tasks=list.filter(m=>m.profile?.lifecycle==='task'&&!m.profile.archivedAt),archived=list.filter(m=>Boolean(m.profile?.archivedAt)),legacy=list.filter(m=>!m.profile&&m.kind!=='manager')
    const groups=new Map<string,Member[]>();for(const m of tasks){const assignment=state.data?.launches.find(l=>l.memberId===m.id)?.assignmentId??'unassigned';groups.set(assignment,[...(groups.get(assignment)??[]),m])}
    const stopMember=async(m:Member, action:'stop'|'archive'|'remove')=>{
        setError(null)
        if(action==='archive'&&m.profile?.lifecycle==='task'){await api.nativeRoom(room.id,`agents/${m.id}/archive`,{commandId:uuid(),expectedControlEpoch:m.controlEpoch});return true}
        if(m.state==='offline') {
            if(action==='stop')return true
            await api.nativeRoom(room.id,`agents/${m.id}/${action==='archive'?'archive-stopped':'remove-stopped'}`,
                {commandId:uuid(),expectedControlEpoch:m.controlEpoch})
            return true
        }
        const result=await api.nativeRoom<{state:string;reason?:string;action?:'stop'|'archive'|'remove'}>(room.id,
            `agents/${m.id}/stop`,{commandId:uuid(),expectedControlEpoch:m.controlEpoch,action})
        if(result.state!=='stopped') {
            setError(result.reason??'The existing stop is still pending. Check stop to continue; no second Stop was sent.')
            await refresh()
            return false
        }
        // A different earlier action is settled first. Re-read the epoch before
        // applying the requested archive/remove; never issue another process stop.
        if(action!=='stop'&&result.action&&result.action!==action) {
            const fresh=await api.nativeRoom<State>(room.id,'state')
            const stopped=fresh.members.find(member=>member.id===m.id)
            if(stopped?.state==='offline'&&(action==='remove'||!stopped.profile?.archivedAt))
                await api.nativeRoom(room.id,`agents/${m.id}/${action==='archive'?'archive-stopped':'remove-stopped'}`,
                    {commandId:uuid(),expectedControlEpoch:stopped.controlEpoch})
        }
        return true
    }
    const addButton=(kind:'permanent'|'task')=><button type="button" className="ui-button ui-button-ghost" aria-label={kind==='permanent'?rt("Add standing Agent"):rt("Add task Agent")} onClick={()=>{setLifecycle(kind);setMode('new');setSaved([]);setSavedID('');setNextSaved(null);setAdoptConfirmed(false);setName('');setObjective('');setWorkspace('');setOpen(true);setCommand(uuid());setError(null)}}><span aria-hidden="true" className="text-base leading-none">+</span>{rt("Add")}</button>
    const card=(m:Member)=>{const launch=state.data?.launches.find(l=>l.memberId===m.id);const connecting=m.state==='enrollment-needed'&&launch&&['reserved','starting'].includes(launch.state);return <article key={m.id} className="ui-agent-card"><div className="flex min-w-0 items-center gap-1.5"><RoomAvatar member={m} members={[...list,...(state.data?.historicalMembers??[])]} size={24}/><div className="min-w-0 flex-1"><strong className="ui-agent-name block truncate">{m.displayName}</strong><p className="ui-agent-state flex items-center gap-1.5 truncate" role="status" title={rt(nativeMemberStatus(m))}><span aria-hidden="true" className={`h-1.5 w-1.5 shrink-0 rounded-full ${compactMemberStatus(m).dot} ${m.session?.active&&m.session.thinking&&!Object.keys(m.session.agentState?.requests??{}).length?'room-working-dot':''}`}/>{connecting?rt("Connecting…"):m.state==='enrollment-needed'?rt("Not connected"):rt(compactMemberStatus(m).label)}{m.automationHeld?<span className="text-[var(--app-hint)]"> {rt("· Your control")}</span>:null}</p></div>{m.sessionId&&m.executionBackend==='native-hapi'?<button type="button" aria-label={`Open chat with ${m.displayName}`} title={rt("Open chat")} className="ui-icon-button" onClick={event=>{conversationTrigger.current=event.currentTarget;setSelected(m.id)}}><svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" className="h-4 w-4"><path d="M21 11.5a8.5 8.5 0 0 1-8.5 8.5H4l-1 2v-10A8.5 8.5 0 0 1 11.5 3H13a8 8 0 0 1 8 8.5Z"/><path d="M8 9h8M8 13h5"/></svg></button>:null}<Popover.Root><Popover.Trigger asChild><button type="button" aria-label={`Actions for ${m.displayName}`} className="ui-icon-button"><MoreVerticalIcon className="h-[18px] w-[18px]"/></button></Popover.Trigger><Popover.Portal><Popover.Content align="end" sideOffset={6} className="ui-action-menu z-50">{m.executionBackend==='native-hapi'?<Popover.Close asChild><button type="button" onClick={()=>setSettingsMemberId(m.id)} className="ui-menu-item">{rt("Settings")}</button></Popover.Close>:null}<Popover.Close asChild><button type="button" disabled={m.kind==='manager'} onClick={()=>{setRenaming(m);setRenameName(m.displayName)}} className="ui-menu-item">{rt("Rename")}</button></Popover.Close>{m.kind!=='manager'&&m.executionBackend==='native-hapi'&&m.state==='offline'&&m.profile?.lifecycle!=='task'&&m.profile&&!m.profile.archivedAt?<Popover.Close asChild><button type="button" onClick={()=>change.mutate(()=>api.nativeRoom(room.id,`agents/${m.id}/archive-stopped`,{commandId:uuid(),expectedControlEpoch:m.controlEpoch}))} className="ui-menu-item">{rt("Archive")}</button></Popover.Close>:null}{m.kind!=='manager'&&m.executionBackend==='native-hapi'&&(m.profile?.lifecycle==='task'||m.session?.active)&&!m.profile?.archivedAt?<Popover.Close asChild><button type="button" onClick={()=>{if(window.confirm(m.profile?.lifecycle==='task'?`Archive ${m.displayName}? It will leave Room collaboration. You can still open its chat and take control.`:`Archive ${m.displayName}? This stops the exact native session and keeps conversation history.`))change.mutate(()=>stopMember(m,'archive'))}} className="ui-menu-item">{rt("Archive")}</button></Popover.Close>:null}{m.kind!=='manager'&&m.executionBackend==='native-hapi'?<Popover.Close asChild><button type="button" onClick={()=>{if(window.confirm(`Stop and remove ${m.displayName}'s exact native session? The conversation history remains.`))change.mutate(()=>stopMember(m,'remove'))}} className="ui-menu-item ui-button-danger">{rt("Remove")}</button></Popover.Close>:null}</Popover.Content></Popover.Portal></Popover.Root></div>
        {m.profile?.archivedAt?<button className={button} disabled={change.isPending} onClick={()=>change.mutate(()=>api.nativeRoom(room.id,`agents/${m.id}/restore`,{commandId:uuid(),expectedControlEpoch:m.controlEpoch,expectedArchivedAt:m.profile!.archivedAt}))}>{rt("Restore")}</button>:null}
        {m.profile&&m.state==='offline'?<button className={button} disabled={change.isPending} onClick={()=>change.mutate(async()=>{if(m.profile?.archivedAt)await api.nativeRoom(room.id,`agents/${m.id}/restore`,{commandId:uuid(),expectedControlEpoch:m.controlEpoch,expectedArchivedAt:m.profile.archivedAt});return api.nativeRoom(room.id,`agents/${m.id}/resume`,{commandId:uuid(),expectedControlEpoch:m.controlEpoch})})}>{rt("Resume same session")}</button>:null}
        {m.state==='enrollment-needed'&&launch?.state==='active'?<div className="mt-2 flex items-center justify-between gap-2 border-t border-[var(--app-border)] pt-2"><span className="text-xs text-[var(--app-hint)]">Finish connecting this session</span><button type="button" className="ui-button ui-button-ghost" disabled={change.isPending} onClick={()=>change.mutate(()=>api.nativeRoom(room.id,`launches/${launch.commandId}/enroll`,{}))}>{rt("Connect")}</button></div>:null}
    </article>}
    return <section className={sidebar ? "ui-sidebar flex h-full w-full min-h-0 min-w-0 flex-col" : "flex max-h-[40vh] min-h-0 flex-col border-b border-[var(--app-border)] p-3 lg:max-h-none lg:w-80 lg:shrink-0 lg:border-b-0 lg:border-r"} aria-label={rt("Room agents")}>{withTitle?<div className="ui-panel-header shrink-0"><h2 className="text-sm font-semibold">{rt("Agents")}</h2></div>:null}
        {state.data?.fallback?<p role="alert" className="text-sm text-amber-700">{rt("Maintenance recovery mode: history is preserved; native automation and lifecycle changes are paused.")}</p>:null}
        {state.error||error?<p role="alert" className="mb-2 text-xs text-amber-700">{error??state.error?.message}</p>:null}
        <div className="ui-sidebar-scroll app-scroll-y min-h-0 flex-1 space-y-3 overflow-y-auto overflow-x-hidden">
            {open?<Dialog.Root open={open} onOpenChange={setOpen}><Dialog.Portal><Dialog.Overlay className="fixed inset-0 z-40 bg-black/50"/><Dialog.Content aria-describedby={undefined} className="fixed left-1/2 top-1/2 z-50 max-h-[calc(100dvh-2rem)] w-[min(92vw,32rem)] -translate-x-1/2 -translate-y-1/2 overflow-y-auto ui-dialog ui-form p-5"><div className="mb-4 flex items-center justify-between gap-3"><Dialog.Title className="ui-dialog-title">{lifecycle==='permanent'?rt("Add standing Agent"):rt("Add task Agent")}</Dialog.Title><Dialog.Close className={button} aria-label={rt("Close Add Agent")}>×</Dialog.Close></div><form className="space-y-3" onSubmit={e=>{e.preventDefault();const resumed=saved.find(s=>s.nativeSessionId===savedID);if(lifecycle==='permanent'&&mode==='resume'&&(!resumed||!adoptConfirmed)){setError('Select an exact saved session and confirm its original process has ended');return}change.mutate(async()=>{await api.nativeRoom(room.id,lifecycle==='task'?'task-agents':'agents',{commandId:command,...(lifecycle==='permanent'?{role:'worker',contextPolicy:{mode:'off'}}:{objective}),provider,displayName:name||'Agent',workspace,machineId:machine,...(resumed&&lifecycle==='permanent'&&mode==='resume'?{confirmPreviousProcessEnded:true,resume:{nativeSessionId:resumed.nativeSessionId,providerStoreFingerprint:resumed.providerStoreFingerprint}}:{})});setOpen(false)})}}>
                {error?<p role="alert" className="text-sm text-amber-700">{error}</p>:null}
                <label className="block text-xs">{rt("Name")}<input className={field} value={name} onChange={e=>{setName(e.target.value);setCommand(uuid())}}/></label>
                {lifecycle==='task'?<label className="block text-xs">{rt("Task")}<input required className={field} value={objective} onChange={e=>{setObjective(e.target.value);setCommand(uuid())}} placeholder={rt("What should this Agent do?")}/></label>:null}
                <label className="block text-xs">{rt("Provider")}<ChoiceSelect label={rt("Provider")} value={provider} onChange={value=>{setProvider(value as typeof provider);setSaved([]);setSavedID('');setCommand(uuid())}} options={[{value:'codex',label:'Codex'},{value:'claude',label:'Claude'}]}/></label>
                <label className="block text-xs">{rt("Working directory")}</label>{room.directory?<RoomDirectoryPicker api={api} machineId={machine} home={machines.data?.machines.find(item=>item.id===machine)?.metadata?.homeDir} value={workspace} onChange={path=>{setWorkspace(path);setSaved([]);setSavedID('');setNextSaved(null);setAdoptConfirmed(false);setCommand(uuid())}} roomId={room.id}/>:<p role="alert" className="text-xs">{rt("This Room has no workspace. Create a Room with a workspace to add native Agents.")}</p>}
                {lifecycle==='permanent'?<ChoiceSelect label={rt('Session source')} value={mode} onChange={value=>{setMode(value as typeof mode);setCommand(uuid())}} options={[{value:'new',label:rt('New conversation')},{value:'resume',label:rt('Existing saved conversation')}]}/>:null}
                {lifecycle==='permanent'&&mode==='resume'?<><button type="button" className={button} onClick={()=>change.mutate(async()=>{const result=await api.nativeRoom<{sessions:typeof saved;nextOffset:number|null}>(room.id,'saved-sessions',{provider,workspace,machineId:machine,offset:0});setSaved(result.sessions);setNextSaved(result.nextOffset);setSavedID('');setAdoptConfirmed(false)})}>{rt("Find saved sessions")}</button><ChoiceSelect label={rt('Exact native session')} value={savedID} onChange={value=>{setSavedID(value);setCommand(uuid())}} placeholder={rt("Choose session")} options={saved.map(s=>({value:s.nativeSessionId,label:`${s.title} · ${s.nativeSessionId}`}))}/>{nextSaved!==null?<button type="button" className={button} onClick={()=>change.mutate(async()=>{const result=await api.nativeRoom<{sessions:typeof saved;nextOffset:number|null}>(room.id,'saved-sessions',{provider,workspace,machineId:machine,offset:nextSaved});setSaved(v=>[...v,...result.sessions]);setNextSaved(result.nextOffset)})}>{rt("Load more saved sessions")}</button>:null}<label className="block text-xs"><input type="checkbox" checked={adoptConfirmed} onChange={e=>setAdoptConfirmed(e.target.checked)}/> {rt("I have ended the original process; no other client is using this conversation.")}</label><p className="text-xs">{rt("The original process must be stopped. A missing or conflicting identity blocks launch; no new conversation is substituted.")}</p></>:null}
                <button className={`${button} ui-button-primary`} type="submit" disabled={change.isPending||!workspace||!machine||lifecycle==='task'&&!objective.trim()}>{change.isPending?rt("Connecting…"):lifecycle==='task'?rt("Create task Agent"):rt("Create Standing Agent")}</button>
            </form></Dialog.Content></Dialog.Portal></Dialog.Root>:null}
            <RoomAgentSection key={`${room.id}-standing`} title={rt("Standing Agents")} count={permanent.length} action={addButton('permanent')}>
                {permanent.length?permanent.map(card):<p className="px-1 text-xs text-[var(--app-hint)]">{rt("No standing Agents")}</p>}
            </RoomAgentSection>
            <RoomAgentSection key={`${room.id}-task`} title={rt("Task Agents")} count={tasks.length} action={addButton('task')}>
            {tasks.length?null:<p className="px-1 text-xs text-[var(--app-hint)]">{rt("No task Agents")}</p>}
            {[...groups].map(([id,members])=>{const expanded=taskGroupOpen[id]??members.length<=3;return <section key={id}><button type="button" aria-expanded={expanded} onClick={()=>setTaskGroupOpen(value=>({...value,[id]:!expanded}))} className="flex min-h-9 w-full items-center gap-2 rounded-md px-1 text-left text-xs font-medium text-[var(--app-hint)] hover:bg-[var(--app-subtle-bg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)]"><span aria-hidden="true" className="w-3 text-[var(--app-fg)]">{expanded?'▾':'▸'}</span>{id==='unassigned'?rt("Unassigned"):`Task ${id.slice(0,8)}`} <span className="ml-auto">{members.length}</span>{members.some(m=>!m.session?.active||Object.keys(m.session.agentState?.requests??{}).length)?<span className="sr-only">{rt("Needs attention")}</span>:null}</button>{expanded?<div className="mt-1 space-y-2">{members.map(card)}</div>:null}</section>})}
            </RoomAgentSection>
            {archived.length?<details className="group"><summary className="ui-button ui-button-ghost ui-section-title w-full cursor-pointer list-none justify-start px-1 [&::-webkit-details-marker]:hidden"><svg aria-hidden="true" viewBox="0 0 16 16" fill="none" className="h-4 w-4 shrink-0 group-open:rotate-90"><path d="m6 4 4 4-4 4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></svg><span>{rt("Archived Agents")}</span><span className="ml-auto text-xs font-normal tabular-nums">{archived.length}</span></summary><div className="mt-2 space-y-2">{archived.map(card)}</div></details>:null}
            {legacy.length?<details><summary className="cursor-pointer text-xs">{rt("Retained legacy members (")}{legacy.length})</summary><p className="text-xs">{rt("Their existing processes are unchanged. They are not automatically migrated or controlled.")}</p>{legacy.map(card)}</details>:null}
            {state.data?.operations.filter(o=>o.state!=='stopped').map(o=><div key={o.commandId} role="status" className="rounded-lg border border-[var(--app-border)] bg-[var(--app-subtle-bg)] p-3 text-xs"><p className="font-medium">{list.find(m=>m.id===o.memberId)?.displayName??'Agent'}: {o.state==='waiting'?rt("Waiting to stop"):rt("Stop not confirmed")}</p><p className="mt-1 text-[var(--app-hint)]">{o.state==='waiting'?rt("A message is still being delivered. Continue when it has settled."):'We cannot confirm the original process has exited. Resume is paused to avoid opening the same conversation twice.'}</p><button type="button" className={`${button} mt-2`} disabled={change.isPending} onClick={()=>change.mutate(async()=>{const result=await api.nativeRoom<{state:string;reason?:string}>(room.id,`agents/${o.memberId}/${o.state==='waiting'?'stop':'stop/inspect'}`,{commandId:o.commandId,expectedControlEpoch:o.controlEpoch,...(o.state==='waiting'?{action:o.action}:{})});if(result.state!=='stopped')setError(result.reason??'Stop is still unconfirmed. No second Stop or Resume was sent.');else setError(null)})}>{o.state==='waiting'?rt("Continue stop"):rt("Check stop")}</button></div>)}
            {state.data?.launches.filter(l=>['unknown_attempt','blocked'].includes(l.state)).map(l=><div key={l.commandId} role="status" className="rounded-lg border border-[var(--app-border)] p-3 text-xs"><p className="font-medium">{rt("Agent connection needs checking")}</p><p className="mt-1 text-[var(--app-hint)]">{rt("The original session was not confirmed. Check it before continuing.")}</p><button className={`${button} mt-2`} disabled={change.isPending} onClick={()=>change.mutate(()=>api.nativeRoom(room.id,`launches/${l.commandId}/inspect`,{}))}>{rt("Check connection")}</button></div>)}
        </div>
        {selectedMember?.sessionId?<NativeConversation roomId={room.id} member={selectedMember} onSettings={()=>setSettingsMemberId(selectedMember.id)} onClose={()=>setSelected(null)} restoreFocus={()=>{if(conversationTrigger.current?.isConnected)conversationTrigger.current.focus()}}/>:null}
        <Dialog.Root open={Boolean(settingsMember)} onOpenChange={value=>{if(!value)setSettingsMemberId(null)}}><Dialog.Portal><Dialog.Overlay className="fixed inset-0 z-[55] bg-black/50"/><Dialog.Content aria-describedby={undefined} className="fixed left-1/2 top-1/2 z-[60] max-h-[calc(100dvh-2rem)] w-[min(92vw,28rem)] -translate-x-1/2 -translate-y-1/2 overflow-y-auto ui-dialog ui-form p-5"><div className="flex items-start justify-between gap-3"><div><Dialog.Title className="ui-dialog-title">{settingsMember?.displayName} · {rt('Settings')}</Dialog.Title><p className="mt-1 text-xs text-[var(--app-hint)]">{settingsMember?`${rt(nativeMemberStatus(settingsMember))} · ${settingsMember.provider==='claude'?'Claude':'Codex'}`:null}</p></div><Dialog.Close className={button} aria-label={rt("Close Agent settings")}>×</Dialog.Close></div>
            {change.error?<p role="alert" className="mt-3 text-xs text-red-600">{change.error.message}</p>:null}
            {settingsMember?<NativeAgentSettings key={settingsMember.id} member={settingsMember} delegation={state.data?.delegation} busy={change.isPending} workspace={room.directory}
                skills={<NativeAgentSkills api={api} roomId={room.id} member={settingsMember} busy={change.isPending}/>}
                runtime={<NativeAgentRuntimeSettings api={api} roomId={room.id} member={settingsMember} busy={change.isPending} onConfig={config=>change.mutate(()=>api.nativeRoom(room.id,`agents/${settingsMember.id}/config`,{expectedControlEpoch:settingsMember.controlEpoch,...config}))}/>}
                onConfig={permissionMode=>change.mutate(()=>api.nativeRoom(room.id,`agents/${settingsMember.id}/config`,{expectedControlEpoch:settingsMember.controlEpoch,permissionMode}))}
                onContext={policy=>change.mutate(()=>api.nativeRoom(room.id,`agents/${settingsMember.id}/context`,{revision:settingsMember.profile!.revision,policy},'PUT'))}
                onDelegation={policy=>change.mutate(()=>api.nativeRoom(room.id,'delegation',{revision:state.data!.delegation.revision,policy},'PUT'))}
                onRelease={()=>change.mutate(()=>api.nativeRoom(room.id,`agents/${settingsMember.id}/control`,{held:false,expectedControlEpoch:settingsMember.controlEpoch}))}
                onStop={()=>{if(window.confirm(`Stop ${settingsMember.displayName}'s exact native session? This can interrupt its current turn. History remains.`))change.mutate(async()=>{if(await stopMember(settingsMember,'stop'))setSettingsMemberId(null)})}}/>:null}
        </Dialog.Content></Dialog.Portal></Dialog.Root>

        <Dialog.Root open={Boolean(renaming)} onOpenChange={value=>{if(!value)setRenaming(null)}}><Dialog.Portal><Dialog.Overlay className="fixed inset-0 z-40 bg-black/40"/><Dialog.Content className="fixed left-1/2 top-1/2 z-50 w-[min(92vw,28rem)] -translate-x-1/2 -translate-y-1/2 ui-dialog ui-form p-5"><Dialog.Title className="ui-dialog-title">{rt("Rename Agent")}</Dialog.Title><Dialog.Description className="mt-1 text-sm text-[var(--app-hint)]">{rt("This changes the member's Room display name and @ handle.")}</Dialog.Description><label className="mt-4 block text-sm">{rt("Agent name")}<input autoFocus value={renameName} maxLength={120} onChange={e=>setRenameName(e.target.value)} className={field}/></label>{change.error?<p role="alert" className="mt-2 text-xs text-red-600">{change.error.message}</p>:null}<div className="mt-4 flex justify-end gap-2"><Dialog.Close asChild><button type="button" className={button}>{rt("Cancel")}</button></Dialog.Close><button type="button" disabled={!renaming||!renameName.trim()||renameName.trim()===renaming.displayName||change.isPending} onClick={()=>{if(!renaming)return;change.mutate(async()=>{await api.renameRoomMember(room.id,renaming.id,renameName.trim());setRenaming(null)})}} className={button}>{rt("Save")}</button></div></Dialog.Content></Dialog.Portal></Dialog.Root>
    </section>
}
