import { useRoomText } from '@/lib/room-ui'
import { ConfirmDialog } from '@/components/ui/ConfirmDialog'
import { nativeMemberStatus, compactMemberStatus, nativeMemberProvider } from '@/lib/nativeRoomStatus'
import { stopNativeTurn } from '@/lib/nativeTurnStop'
export { nativeMemberStatus } from '@/lib/nativeRoomStatus'
import { isSetupDraft, lastResumeNote, sessionLost } from '@/lib/nativeRoomStatus'
import { NativeAgentSettings } from './NativeAgentSettings'
import { TransferManagerSetting } from './TransferManagerSetting'
import { NativeLaunchSetup, type UnconnectedLaunch } from './NativeLaunchSetup'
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
import { ApiError } from '@/api/client'
import { NativeChatControl } from '@/lib/nativeChatControl'
import type { ComposerSendError } from '@/components/AssistantChat/HappyComposer'
import { NativeConversationDetails } from '@/components/NativeConversationDetails'
import { AddRoomAgentDialog } from './AddRoomAgentDialog'
import { RoomReturnButton } from '@/components/RoomReturnButton'
import { RoomAvatar } from './RoomIdentity'
import { MoreVerticalIcon } from '@/components/icons'
import { RoomFilePreviewProvider } from '@/lib/roomFilePreview'
import { downloadBase64File } from '@/lib/file-download'
import { RoomFilePreviewDialog, roomFilePreviewMime } from './RoomFilePreviewDialog'
import { canBulkResumeRoomMember, canRestartRoomMember, canResumeRoomMember, restartRoomMember, resumeRoomMember, resumeRoomMembers } from '@/lib/nativeRoomRecovery'

type ContextPolicy={mode:'off'}|{mode:'automatic';triggerPercent:number;reserveTokens:number}|{mode:'notify-only';triggerPercent:number}
export type NativeRoomMember=RoomMember & {identityHealth?:'resumable'|'lost'|'unknown'|null;profile:{lifecycle:'permanent'|'task';revision:number;contextPolicy:ContextPolicy;archivedAt:number|null}|null;session:Session|null}
type Launch=UnconnectedLaunch & {assignmentId:string|null;objective:string}
export type NativeRoomState={managerMemberId?:string;rosterVersion?:number;historicalMembers?:import('@hapi/protocol/rooms').RoomMemberIdentity[];fallback?:boolean;members:Member[];launches:Launch[];operations:Array<{memberId:string;state:string;commandId:string;controlEpoch:number;action:'stop'|'archive'|'remove'}>;delegation:{revision:number;policy:{managerMayCreateTaskAgents:boolean;allowUnknownProviderResource?:boolean;allowedProviders:Array<'claude'|'codex'>;allowedWorkspaceRoots:string[];maxConcurrent:number|null;maxPerAssignment:number|null;maxTotal:number|null;maxTokensPerTask:number}}}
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
    return <div aria-label={rt("Working Agents")} className="ui-room-panel-header flex shrink-0 flex-wrap items-center gap-1 border-b border-[var(--app-border)] px-4 py-1.5">
        {working.map(member=><span key={member.id} className="room-working-avatar" title={`${member.displayName}: working`} aria-label={`${member.displayName}: working`}><RoomAvatar member={member} members={members} size={24}/></span>)}
    </div>
}

export function NativeRoomFilePreview({roomId,memberId,path,onClose}:{roomId:string;memberId:string;path:string|null;onClose:()=>void}) {
    const {api}=useAppContext()
    const file=useQuery({queryKey:['native-room-file',roomId,memberId,path],
        queryFn:()=>api.readNativeRoomFile(roomId,memberId,path!),enabled:Boolean(path),staleTime:0,gcTime:0,retry:false})
    const result=file.isFetching?undefined:file.data
    const displayPath=result?.resolvedPath??result?.fileName??path
    const filename=result?.fileName??(displayPath?.split(/[/\\]/).pop()||'file')
    const mime=roomFilePreviewMime(displayPath)
    return <RoomFilePreviewDialog path={path===null?null:displayPath} content={result?.success?result.content:undefined} loading={file.isFetching}
        error={file.error?file.error.message:result&&!result.success?result.error??'File unavailable':null}
        onDownload={result?.success&&typeof result.content==='string'?()=>downloadBase64File(filename,result.content!,mime):undefined}
        onClose={onClose}/>
}

export function NativeConversation({roomId,member,onClose,restoreFocus,onSettings}:{roomId:string;member:Member;onClose:()=>void;restoreFocus:()=>void;onSettings?:()=>void}) {
    const rt = useRoomText()
    const {api}=useAppContext(),cache=useQueryClient()
    const readApi=useMemo(()=>api.forRoomAgent(roomId,member.id,member.sessionId!,member.controlEpoch),
        [api,roomId,member.id,member.sessionId,member.controlEpoch])
    const detail=useSession(readApi,member.sessionId),messages=useMessages(readApi,member.sessionId)
    const sessionSnapshot=useRef(detail.session)
    sessionSnapshot.current=detail.session
    const [error,setError]=useState<string|null>(null),[sending,setSending]=useState(false),sendInFlight=useRef(false)
    const [sendError,setSendError]=useState<ComposerSendError|null>(null)
    const sendErrorSequence=useRef(0)
    const retryInput=useRef<{ payload:string; id:string } | null>(null)
    const identity=`${roomId}:${member.id}:${member.sessionId}:${member.controlEpoch}`
    const openingIdentity=useRef(identity),openingStarted=useRef(false)
    const lifetime=useRef<NativeChatControl|null>(null)
    if(!lifetime.current)lifetime.current=new NativeChatControl(identity,member.automationHeld,(held,keepalive,expectedControlUpdatedAt)=>
        keepalive?api.nativeRoom(roomId,`agents/${member.id}/control`,{held,expectedControlEpoch:member.controlEpoch,expectedControlUpdatedAt},'POST',{keepalive:true}):
            api.nativeRoom(roomId,`agents/${member.id}/control`,{held,expectedControlEpoch:member.controlEpoch}),
        reason=>reason instanceof ApiError&&reason.status>=400&&reason.status<500)
    const preparation=useRef(0)
    const currentIdentity=useRef(identity)
    currentIdentity.current=identity
    const [controlReady,setControlReady]=useState(false)
    const [roomHeld,setRoomHeld]=useState(member.automationHeld)
    const [closing,setClosing]=useState(false),closeInFlight=useRef(false)
    useEffect(()=>{setRoomHeld(lifetime.current!.visibleHeld(member.automationHeld,member.updatedAt))},[member.controlEpoch,member.automationHeld,member.updatedAt])
    const [stopping,setStopping]=useState(false),stopInFlight=useRef(false)
    const [settlement,setSettlement]=useState<{attemptId:string;status:'success'|'error'}|null>(null)
    const [filePath,setFilePath]=useState<string|null>(null)
    useEffect(()=>{const id=setInterval(()=>{void messages.refetch();void detail.refetch()},2000);return ()=>clearInterval(id)},[member.sessionId,messages.refetch,detail.refetch])
    const [controlPending,setControlPending]=useState(false),[controlError,setControlError]=useState<Error|null>(null)
    const pendingControls=useRef(0)
    const changeControl=async(held:boolean)=>{
        if(identity!==openingIdentity.current)throw new Error('Agent changed. Close and reopen this chat.')
        // Register the explicit choice synchronously so closing cannot
        // overtake a pending switch mutation.
        const request=lifetime.current!.setHeld(held)
        pendingControls.current++;setControlPending(true);setControlError(null)
        try {
            const result=await request
            if(currentIdentity.current===openingIdentity.current)setRoomHeld(held)
            void cache.invalidateQueries({queryKey:['native-room',roomId]}).catch(()=>{})
            return result
        } catch(reason) {setControlError(reason instanceof Error?reason:new Error(String(reason)));throw reason}
        finally {pendingControls.current--;setControlPending(pendingControls.current>0)}
    }
    const control={isPending:controlPending,error:controlError,mutateAsync:changeControl,
        mutate:(held:boolean)=>{void changeControl(held).catch(()=>{})}}
    const prepareChat=async()=>{
        const attempt=++preparation.current
        try {
            // Reception is a persistent owner choice. Merely viewing a
            // conversation must not pause the Agent or overwrite that choice.
            const state=await api.nativeRoom<State>(roomId,'state')
            if(attempt!==preparation.current||currentIdentity.current!==openingIdentity.current)return
            const current=state.members.find(item=>item.id===member.id)
            if(!current||current.sessionId!==member.sessionId||current.controlEpoch!==member.controlEpoch)
                throw new Error('Agent changed. Close and reopen this chat.')
            setRoomHeld(lifetime.current!.visibleHeld(current.automationHeld,current.updatedAt))
            setControlReady(true);setError(null)
        } catch {if(attempt===preparation.current)setError('Could not open chat controls. Try again.')}
    }
    useEffect(()=>{
        if(identity!==openingIdentity.current){setControlReady(false);setError('Agent changed. Close and reopen this chat.');return}
        if(openingStarted.current||!detail.session?.active)return
        openingStarted.current=true
        void prepareChat()
    },[identity,detail.session?.active])
    useEffect(()=>{
        const restore=(event:PageTransitionEvent)=>{if(event.persisted&&currentIdentity.current===openingIdentity.current&&sessionSnapshot.current?.active) {setControlReady(false);void prepareChat()}}
        window.addEventListener('pageshow',restore)
        return ()=>{
            window.removeEventListener('pageshow',restore)
            // Ignore a late read after unmount; keep the server's saved switch.
            preparation.current++
            openingStarted.current=false
        }
    },[])
    const closeConversation=async()=>{
        if(closeInFlight.current)return
        if(sendInFlight.current||stopInFlight.current||pendingControls.current>0){setError('Wait for the current request to finish before closing.');return}
        closeInFlight.current=true;setClosing(true);setError(null)
        try {
            preparation.current++
            // Composer unmount persists its draft under the immutable HAPI ID.
            // Closing never submits input or answers a pending question.
            onClose()
        } catch(reason) {
            setError(reason instanceof Error?reason.message:String(reason))
        } finally {closeInFlight.current=false;setClosing(false)}
    }
    const session=detail.session
    const roomApi=useMemo(()=>{
        const scoped=Object.create(readApi) as typeof api
        const answer=async(requestId:string,choice:Record<string,unknown>)=>{
            if(closeInFlight.current)throw new Error('Chat is closing; wait for control to be released.')
            if(!controlReady||identity!==openingIdentity.current)throw new Error('Chat controls are not ready. Try again.')
            await api.nativeRoom(roomId,`agents/${member.id}/requests/${encodeURIComponent(requestId)}/answer`,{
                expectedControlEpoch:member.controlEpoch,...choice
            })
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
            const currentSession=sessionSnapshot.current
            if(sessionId!==member.sessionId||!currentSession?.thinking)throw new Error('No active native turn to stop')
            if(!controlReady||identity!==openingIdentity.current)throw new Error('Chat controls are not ready. Try again.')
            if(stopInFlight.current)throw new Error('A stop request is already being checked.')
            const observedAt=currentSession.activeTurnStartedAt??currentSession.thinkingAt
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
    },[api,readApi,roomId,member.id,member.sessionId,member.controlEpoch,controlReady,identity])
    return <Dialog.Root open onOpenChange={open=>{if(!open)void closeConversation()}}><Dialog.Portal><Dialog.Overlay className="fixed inset-0 z-40 bg-black/50"/><Dialog.Content aria-describedby={undefined} onCloseAutoFocus={event=>{event.preventDefault();restoreFocus()}} className="ui-workspace-dialog"><Dialog.Title className="sr-only">{member.displayName} {rt("native conversation")}</Dialog.Title>
        {error||control.error?<p role="alert" className="p-2 text-sm text-amber-700">{rt(error??control.error?.message??'')}</p>:null}
        {session?<RoomFilePreviewProvider open={setFilePath}><SessionChat roomMode uploadApi={readApi} contextPolicy={member.profile?.contextPolicy} onOpenSettings={onSettings} api={roomApi} session={session} messages={messages.messages} messagesWarning={messages.warning} hasMoreMessages={messages.hasMore} isSyncingTail={messages.isSyncingTail} hasLoadedMessages={messages.hasLoadedMessages} isLoadingMoreMessages={messages.isLoadingMore} isSending={sending||closing||control.isPending||!controlReady} sendSettlement={settlement} sendError={sendError} onClearSendError={()=>setSendError(null)} onSuppressSendErrorRestore={id=>setSendError(current=>current?.id===id?{...current,restoreSuppressed:true}:current)} viewMode={messages.viewMode} messagesVersion={messages.messagesVersion} historyVersion={messages.historyVersion} tailRevision={messages.tailRevision} onBack={()=>void closeConversation()} onRefresh={messages.refetch} onLoadMore={messages.loadMore} onCancelLoadMore={messages.cancelLoadMore} onViewModeChange={messages.setViewMode}
            roomHeader={<div className="shrink-0 border-b border-[var(--app-border)]">
                <header className="flex flex-wrap items-center justify-between gap-2 p-3">
                    <div className="min-w-0"><strong className="block truncate">{member.displayName}</strong><p className="text-xs">{rt(nativeMemberStatus({...member,session}))}</p></div>
                    <div className="flex flex-wrap items-center gap-1.5">
                        {!controlReady&&!control.isPending&&session.active&&identity===openingIdentity.current?<button type="button" className={button} onClick={()=>void prepareChat()}>{rt("Retry")}</button>:null}
                        <button type="button" role="switch" aria-label={rt("Receive Room messages")} aria-checked={!roomHeld}
                            title={rt("Your choice is kept when this chat closes or reloads.")}
                            disabled={closing||sending||stopping||control.isPending||!controlReady} onClick={()=>control.mutate(!roomHeld)}
                            className="group flex min-h-9 shrink-0 items-center gap-2 rounded-lg px-2 text-xs font-medium text-[var(--app-hint)] outline-none hover:text-[var(--app-fg)] focus-visible:ring-2 focus-visible:ring-[var(--app-link)] disabled:opacity-40">
                            <span>{rt("Receive Room messages")}</span>
                            <span aria-hidden="true" className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors ${!roomHeld?'border-[var(--app-link)] bg-[var(--app-link)]':'border-[var(--app-border)] bg-[var(--app-subtle-bg)]'}`}>
                                <span className={`absolute left-0.5 h-4 w-4 rounded-full bg-[var(--app-bg)] shadow-sm transition-transform ${!roomHeld?'translate-x-4':''}`}/>
                            </span>
                        </button>
                        <RoomReturnButton disabled={closing||sending||stopping||control.isPending} onClick={()=>void closeConversation()} label={closing?rt("Closing…"):undefined}/>
                    </div>
                </header>
                <NativeConversationDetails session={session}/>
            </div>}
            onSend={async(text,attachments,scheduledAt)=>{
                const reject=(message:string,mutationStarted=false)=>{
                    setSendError({id:++sendErrorSequence.current,text,message:rt(message),scheduledAt:scheduledAt??null,mutationStarted,restoreSuppressed:!!attachments?.length})
                    return false as const
                }
                if(closeInFlight.current)return reject('Chat is closing; wait for control to be released.')
                if(!controlReady||control.isPending||identity!==openingIdentity.current)return reject('Chat controls are not ready. Try again.')
                if(scheduledAt)return reject('Schedule messages through the Room.')
                if(sendInFlight.current)return reject('The current message is still being checked.')
                const attachmentIds=attachments?.map(attachment=>attachment.path)
                const payload=JSON.stringify([text,attachmentIds])
                const id=retryInput.current?.payload===payload ? retryInput.current.id : uuid()
                retryInput.current={payload,id}
                sendInFlight.current=true;setSending(true);setError(null)
                try{const result=await api.nativeRoom<{state:string}>(roomId,`agents/${member.id}/input`,{commandId:id,expectedControlEpoch:member.controlEpoch,text,attachmentIds});if(result.state!=='accepted')throw new Error('Input is uncertain. Inspect the conversation; do not resend automatically.');setSettlement({attemptId:id,status:'success'});setSendError(null);retryInput.current=null;void messages.refetch();return {attemptId:id}}
                catch(e){setSettlement({attemptId:id,status:'error'});return reject(e instanceof Error?e.message:String(e),true)}finally{sendInFlight.current=false;setSending(false)}
            }}/></RoomFilePreviewProvider>:<p role="status" className="p-4">{detail.error??'Loading native conversation…'} <RoomReturnButton disabled={closing||control.isPending} onClick={()=>void closeConversation()} label={closing?rt("Closing…"):undefined}/></p>}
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
    const [resumingMemberId,setResumingMemberId]=useState<string|null>(null)
    const [confirmation,setConfirmation]=useState<{member:Member;action:'stop'|'archive'|'remove'|'restart'}|null>(null)
    const [resumeSelection,setResumeSelection]=useState<Member[]|null>(null)
    const [batchProgress,setBatchProgress]=useState<number|null>(null)
    const [batchResult,setBatchResult]=useState<Awaited<ReturnType<typeof resumeRoomMembers<Member>>>|null>(null)
    const conversationTrigger=useRef<HTMLButtonElement|null>(null)
    const [renaming,setRenaming]=useState<Member|null>(null),[renameName,setRenameName]=useState('')
    const [lifecycle,setLifecycle]=useState<'permanent'|'task'>('permanent')
    const refresh=async()=>{await Promise.all([cache.invalidateQueries({queryKey:['native-room',room.id]}),cache.invalidateQueries({queryKey:queryKeys.room(room.id)})])}
    const change=useMutation({mutationFn:async(fn:()=>Promise<unknown>)=>fn(),onSuccess:refresh,onError:e=>setError(e.message)})
    useEffect(()=>{setSelected(null);setSettingsMemberId(null);setOpen(false);setConfirmation(null);setResumeSelection(null);setBatchProgress(null);setBatchResult(null)},[room.id])
    const selectedMember=state.data?.members.find(m=>m.id===selected)
    const settingsMember=state.data?.members.find(m=>m.id===settingsMemberId)
    const sessionName=useQuery({queryKey:['native-session-name',room.id,settingsMember?.id,settingsMember?.sessionId,settingsMember?.controlEpoch],
        queryFn:()=>api.nativeRoom<{title:string|null}>(room.id,`agents/${settingsMember!.id}/session-name`),
        enabled:owner&&Boolean(settingsMember?.sessionId),staleTime:0,refetchOnMount:'always',retry:false})
    if(!owner)return <p className="p-3 text-sm">{rt("Member controls are available to the Room owner.")}</p>
    const list=state.data?.members??[],permanent=list.filter(m=>!m.profile?.archivedAt&&(m.profile?.lifecycle==='permanent'||m.kind==='manager')).sort((a,b)=>Number(b.kind==='manager')-Number(a.kind==='manager')),tasks=list.filter(m=>m.kind!=='manager'&&m.profile?.lifecycle==='task'&&!m.profile.archivedAt),archived=list.filter(m=>Boolean(m.profile?.archivedAt)),legacy=list.filter(m=>!m.profile&&m.kind!=='manager')
    const request = (path: string, body: Record<string, unknown>) => api.nativeRoom(room.id,path,body)
    const readState = () => api.nativeRoom<State>(room.id,'state',undefined,'GET')
    const operationFor = (m: Member) => state.data?.operations.find(o=>o.memberId===m.id&&o.state!=='stopped'&&o.controlEpoch===m.controlEpoch)
    const lifecycleReady = room.lifecycleState === 'active' && !state.data?.fallback
    const resumable = lifecycleReady ? [...permanent,...tasks].filter(m=>canBulkResumeRoomMember(m,operationFor(m))) : []
    const restartAvailable = settingsMember && lifecycleReady && !!machine && canRestartRoomMember(settingsMember,operationFor(settingsMember))
    const confirmationLabel = confirmation ? ({restart:'Restart',stop:'Stop',archive:'Archive',remove:'Remove'} as const)[confirmation.action] : 'Stop'
    const stopMember=async(m:Member, action:'stop'|'archive'|'remove')=>{
        setError(null)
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
    const addButton=()=><button type="button" className="ui-button ui-button-ghost" aria-label={rt("Add Agent")} disabled={change.isPending} onClick={()=>{setLifecycle('task');setOpen(true);setError(null)}}><span aria-hidden="true" className="text-base leading-none">+</span>{rt("Add")}</button>
    const card=(m:Member)=>{const launch=state.data?.launches.find(l=>l.memberId===m.id);const operation=operationFor(m);const connecting=m.state==='enrollment-needed'&&launch&&['reserved','starting'].includes(launch.state);return <article key={m.id} className="ui-agent-card"><div className="flex min-w-0 items-center gap-1.5"><RoomAvatar member={m} members={[...list,...(state.data?.historicalMembers??[])]} size={24}/><div className="min-w-0 flex-1"><div className="flex min-w-0 items-center gap-1.5"><strong className="ui-agent-name block truncate">{m.displayName}</strong>{m.kind==='manager'&&m.displayName!=='Manager'?<span className="shrink-0 text-[10px] font-medium text-[var(--app-hint)]">Manager</span>:null}</div><p className="ui-agent-state flex items-center gap-1.5 truncate" role="status" title={rt(nativeMemberStatus(m))}><span aria-hidden="true" className="room-status-dot"><span className={`h-1.5 w-1.5 shrink-0 rounded-full ${compactMemberStatus(m).dot} ${m.session?.active&&m.session.thinking&&!Object.keys(m.session.agentState?.requests??{}).length?'room-working-dot':''}`}/></span><span className="min-w-0 truncate">{connecting?rt("Connecting…"):m.state==='enrollment-needed'?rt("Not connected"):rt(compactMemberStatus(m).label)}{m.automationHeld?<span className="text-[var(--app-hint)]"> {rt("· Your control")}</span>:null}</span></p></div>{m.sessionId&&m.executionBackend==='native-hapi'?<button type="button" aria-label={`Open chat with ${m.displayName}`} title={rt("Open chat")} className="ui-icon-button" onClick={event=>{conversationTrigger.current=event.currentTarget;setSelected(m.id)}}><svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" className="h-4 w-4"><path d="M21 11.5a8.5 8.5 0 0 1-8.5 8.5H4l-1 2v-10A8.5 8.5 0 0 1 11.5 3H13a8 8 0 0 1 8 8.5Z"/><path d="M8 9h8M8 13h5"/></svg></button>:null}<Popover.Root><Popover.Trigger asChild><button type="button" aria-label={`Actions for ${m.displayName}`} className="ui-icon-button"><MoreVerticalIcon className="h-[18px] w-[18px]"/></button></Popover.Trigger><Popover.Portal><Popover.Content align="end" sideOffset={6} className="ui-action-menu z-50">{m.executionBackend==='native-hapi'?<Popover.Close asChild><button type="button" onClick={()=>setSettingsMemberId(m.id)} className="ui-menu-item">{rt("Settings")}</button></Popover.Close>:null}<Popover.Close asChild><button type="button" disabled={m.kind==='manager'} onClick={()=>{setRenaming(m);setRenameName(m.displayName)}} className="ui-menu-item">{rt("Rename")}</button></Popover.Close>{m.kind!=='manager'&&m.executionBackend==='native-hapi'&&m.state==='offline'&&m.profile?.lifecycle!=='task'&&m.profile&&!m.profile.archivedAt?<Popover.Close asChild><button type="button" onClick={()=>change.mutate(()=>api.nativeRoom(room.id,`agents/${m.id}/archive-stopped`,{commandId:uuid(),expectedControlEpoch:m.controlEpoch}))} className="ui-menu-item">{rt("Archive")}</button></Popover.Close>:null}{m.kind!=='manager'&&m.executionBackend==='native-hapi'&&(m.profile?.lifecycle==='task'||m.session?.active)&&!m.profile?.archivedAt?<Popover.Close asChild><button type="button" onClick={()=>setConfirmation({member:m,action:'archive'})} className="ui-menu-item">{rt("Archive")}</button></Popover.Close>:null}{m.kind!=='manager'&&m.executionBackend==='native-hapi'?<Popover.Close asChild><button type="button" onClick={()=>setConfirmation({member:m,action:'remove'})} className="ui-menu-item ui-button-danger">{rt("Remove")}</button></Popover.Close>:null}</Popover.Content></Popover.Portal></Popover.Root></div>
        {m.profile?.archivedAt?<button className={button} disabled={change.isPending} onClick={()=>change.mutate(()=>api.nativeRoom(room.id,`agents/${m.id}/restore`,{commandId:uuid(),expectedControlEpoch:m.controlEpoch,expectedArchivedAt:m.profile!.archivedAt}))}>{rt("Restore")}</button>:null}
        {!sessionLost(m)&&(canResumeRoomMember(m,operation)||resumingMemberId===m.id)?<button className={button} disabled={change.isPending}
            aria-busy={resumingMemberId===m.id} onClick={()=>change.mutate(async()=>{
                setResumingMemberId(m.id)
                setError(null)
                try {
                    const result=await resumeRoomMember(m,request,readState,uuid,operation)
                    if(result.state==='pending')setError(rt(result.reason??'The original stop is still pending.'))
                } finally {setResumingMemberId(null)}
            })}>{resumingMemberId===m.id?rt("Resuming…"):rt("Resume same session")}</button>:null}
        {lastResumeNote(m,launch)?<p role="status" className="mt-1 break-words text-xs text-amber-700 dark:text-amber-300">{lastResumeNote(m,launch)!.map(part=>rt(part)).join(' ')}</p>:null}
        {m.state==='enrollment-needed'&&launch?.state==='active'?<div className="mt-2 flex items-center justify-between gap-2 border-t border-[var(--app-border)] pt-2"><span className="text-xs text-[var(--app-hint)]">Finish connecting this session</span><button type="button" className="ui-button ui-button-ghost" disabled={change.isPending} onClick={()=>change.mutate(()=>api.nativeRoom(room.id,`launches/${launch.commandId}/enroll`,{}))}>{rt("Connect")}</button></div>:null}
    </article>}
    return <section className={sidebar ? "ui-sidebar flex h-full w-full min-h-0 min-w-0 flex-col" : "flex max-h-[40vh] min-h-0 flex-col border-b border-[var(--app-border)] p-3 lg:max-h-none lg:w-80 lg:shrink-0 lg:border-b-0 lg:border-r"} aria-label={rt("Room agents")}>{withTitle?<div className="ui-panel-header shrink-0"><h2 className="text-sm font-semibold">{rt("Agents")}</h2></div>:null}
        {state.data?.fallback?<p role="alert" className="text-sm text-amber-700">{rt("Maintenance recovery mode: history is preserved; native automation and lifecycle changes are paused.")}</p>:null}
        {state.error||error?<p role="alert" className="mb-2 text-xs text-amber-700">{error??state.error?.message}</p>:null}
        <div className="flex shrink-0 flex-wrap items-center justify-end gap-1 px-2">
            {resumable.length > 1 && <button type="button" className={button} disabled={change.isPending||!machine}
                onClick={()=>{setError(null);setBatchResult(null);setResumeSelection(resumable)}}>
                {rt("Resume all")} ({resumable.length})
            </button>}
            {addButton()}
        </div>
        <div className="ui-sidebar-scroll app-scroll-y min-h-0 flex-1 space-y-3 overflow-y-auto overflow-x-hidden">
            {batchResult && <div className="space-y-1 px-2 text-xs">
                <p role="status">{rt("Resumed")} {batchResult.resumed} · {rt("Skipped")} {batchResult.skipped} · {rt("Needs attention")} {batchResult.issues.length}</p>
                {batchResult.issues.length > 0 && <ul role="alert" className="space-y-1 text-amber-700 dark:text-amber-300">
                    {batchResult.issues.map(({member,reason})=><li key={member.id}>{member.displayName} — {rt(reason)}</li>)}
                </ul>}
            </div>}
            {open?<AddRoomAgentDialog room={room} lifecycle={lifecycle} machineId={machine} home={machines.data?.machines.find(item=>item.id===machine)?.metadata?.homeDir} onClose={()=>setOpen(false)} onCreated={async memberId=>{await refresh();setSelected(memberId)}}/>:null}
            <div className="space-y-2">{[...permanent,...tasks].map(card)}</div>
            {archived.length?<details className="group"><summary className="ui-button ui-button-ghost ui-section-title w-full cursor-pointer list-none justify-start px-1 [&::-webkit-details-marker]:hidden"><svg aria-hidden="true" viewBox="0 0 16 16" fill="none" className="h-4 w-4 shrink-0 group-open:rotate-90"><path d="m6 4 4 4-4 4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></svg><span>{rt("Archived Agents")}</span><span className="ml-auto text-xs font-normal tabular-nums">{archived.length}</span></summary><div className="mt-2 space-y-2">{archived.map(card)}</div></details>:null}
            {legacy.length?<details><summary className="cursor-pointer text-xs">{rt("Retained legacy members (")}{legacy.length})</summary><p className="text-xs">{rt("Their existing processes are unchanged. They are not automatically migrated or controlled.")}</p>{legacy.map(card)}</details>:null}
            {state.data?.operations.filter(o=>o.state!=='stopped').map(o=><div key={o.commandId} role="status" className="rounded-lg border border-[var(--app-border)] bg-[var(--app-subtle-bg)] p-3 text-xs"><p className="font-medium">{list.find(m=>m.id===o.memberId)?.displayName??'Agent'}: {o.state==='waiting'?rt("Waiting to stop"):rt("Stop not confirmed")}</p><p className="mt-1 text-[var(--app-hint)]">{o.state==='waiting'?rt("A message is still being delivered. Continue when it has settled."):'We cannot confirm the original process has exited. Resume is paused to avoid opening the same conversation twice.'}</p><button type="button" className={`${button} mt-2`} disabled={change.isPending} onClick={()=>change.mutate(async()=>{const result=await api.nativeRoom<{state:string;reason?:string}>(room.id,`agents/${o.memberId}/${o.state==='waiting'?'stop':'stop/inspect'}`,{commandId:o.commandId,expectedControlEpoch:o.controlEpoch,...(o.state==='waiting'?{action:o.action}:{})});if(result.state!=='stopped')setError(result.reason??'Stop is still unconfirmed. No second Stop or Resume was sent.');else setError(null)})}>{o.state==='waiting'?rt("Continue stop"):rt("Check stop")}</button></div>)}
            {state.data?.launches.filter(l=>isSetupDraft(l)).map(l=><NativeLaunchSetup key={l.commandId} room={room} launch={l} machineId={machine} home={machines.data?.machines.find(item=>item.id===machine)?.metadata?.homeDir} onRefresh={refresh} onCreated={async id=>{await refresh();setSelected(id)}}/>)}
        </div>
        {selectedMember?.sessionId?<NativeConversation roomId={room.id} member={selectedMember} onSettings={()=>setSettingsMemberId(selectedMember.id)} onClose={()=>setSelected(null)} restoreFocus={()=>{if(conversationTrigger.current?.isConnected)conversationTrigger.current.focus()}}/>:null}
        <Dialog.Root open={Boolean(settingsMember)} onOpenChange={value=>{if(!value)setSettingsMemberId(null)}}><Dialog.Portal><Dialog.Overlay className="fixed inset-0 z-[55] bg-black/50"/><Dialog.Content aria-describedby={undefined} className="ui-centered-dialog fixed left-1/2 top-1/2 z-[60] max-h-[calc(100dvh-2rem)] w-[min(92vw,28rem)] -translate-x-1/2 -translate-y-1/2 overflow-y-auto ui-dialog ui-form p-5"><div className="flex items-start justify-between gap-3"><div><Dialog.Title className="ui-dialog-title">{settingsMember?.displayName} · {rt('Settings')}</Dialog.Title><p className="mt-1 text-xs text-[var(--app-hint)]">{settingsMember?`${rt(nativeMemberStatus(settingsMember))} · ${nativeMemberProvider(settingsMember)==='claude'?'Claude':nativeMemberProvider(settingsMember)==='agy'?'Antigravity':nativeMemberProvider(settingsMember)==='pi'?'Pi':'Codex'}`:null}</p></div><RoomReturnButton onClick={()=>setSettingsMemberId(null)} label={rt("Close Agent settings")}/></div>
            {change.error?<p role="alert" className="mt-3 text-xs text-red-600">{change.error.message}</p>:null}
            {settingsMember?<NativeAgentSettings key={settingsMember.id} member={settingsMember} delegation={state.data?.delegation} busy={change.isPending} workspace={room.directory}
                managerTransfer={<TransferManagerSetting members={list} busy={change.isPending} onTransfer={async target=>{
                    await change.mutateAsync(()=>api.transferRoomManager(room.id,{commandId:uuid(),expectedManagerId:settingsMember.id,
                        expectedRosterVersion:state.data?.rosterVersion??room.rosterVersion,memberId:target.id,expectedControlEpoch:target.controlEpoch}))
                    setSettingsMemberId(null)
                    await cache.invalidateQueries({queryKey:['room-message-recipients',room.id]})
                }}/>}
                skills={<NativeAgentSkills api={api} roomId={room.id} member={settingsMember} busy={change.isPending}/>}
                runtime={<NativeAgentRuntimeSettings api={api} roomId={room.id} member={settingsMember} busy={change.isPending} onConfig={config=>change.mutate(()=>api.nativeRoom(room.id,`agents/${settingsMember.id}/config`,{expectedControlEpoch:settingsMember.controlEpoch,...config}))}/>}
                sessionName={{title:sessionName.data?.title,loading:sessionName.isFetching,error:Boolean(sessionName.error)}}
                onSessionRename={title=>change.mutate(async()=>{
                    await api.nativeRoom(room.id,`agents/${settingsMember.id}/session-name`,{expectedControlEpoch:settingsMember.controlEpoch,title})
                    await sessionName.refetch()
                })}
                onConfig={permissionMode=>change.mutate(()=>api.nativeRoom(room.id,`agents/${settingsMember.id}/config`,{expectedControlEpoch:settingsMember.controlEpoch,permissionMode}))}
                onStandingChange={settingsMember.sessionId && !settingsMember.profile?.archivedAt && !state.data?.fallback
                    ? standing => change.mutate(() => api.nativeRoom(room.id, `agents/${settingsMember.id}/lifecycle`, {
                        lifecycle: standing ? 'permanent' : 'task',
                        expectedControlEpoch: settingsMember.controlEpoch,
                        expectedRosterVersion: state.data?.rosterVersion ?? room.rosterVersion
                    }, 'PUT')) : undefined}
                onContext={policy=>change.mutate(()=>api.nativeRoom(room.id,`agents/${settingsMember.id}/context`,{revision:settingsMember.profile!.revision,policy},'PUT'))}
                onDelegation={policy=>change.mutate(()=>api.nativeRoom(room.id,'delegation',{revision:state.data!.delegation.revision,policy},'PUT'))}
                onRelease={()=>change.mutate(()=>api.nativeRoom(room.id,`agents/${settingsMember.id}/control`,{held:false,expectedControlEpoch:settingsMember.controlEpoch}))}
                onRestart={restartAvailable ? ()=>setConfirmation({member:settingsMember,action:'restart'}) : undefined}
                onStop={()=>setConfirmation({member:settingsMember,action:'stop'})}/>:null}
        </Dialog.Content></Dialog.Portal></Dialog.Root>

        {resumeSelection && <ConfirmDialog
            isOpen onClose={()=>setResumeSelection(null)}
            title={`${rt("Resume all")} (${resumeSelection.length})?`}
            description={rt("Recover the selected agents one at a time. A disconnected agent may need to stop before its saved session can reopen. Room message reception turns on after resume.")}
            confirmLabel={rt("Resume all")}
            confirmingLabel={`${rt("Resuming…")} ${batchProgress ?? 0}/${resumeSelection.length}`}
            isPending={change.isPending}
            onConfirm={async()=>{
                await change.mutateAsync(async()=>{
                    setBatchProgress(0)
                    try {setBatchResult(await resumeRoomMembers(resumeSelection,request,readState,uuid,setBatchProgress))}
                    finally {setBatchProgress(null)}
                })
            }}
        />}

        {confirmation?<ConfirmDialog
            isOpen onClose={()=>setConfirmation(null)}
            title={`${rt(confirmationLabel)} ${confirmation.member.displayName}?`}
            description={rt(confirmation.action==='restart'
                ?'This interrupts any current work and reopens the same conversation. Room message reception turns on after restart.'
                :confirmation.action==='remove'
                ?'This Agent will leave the Room and its session will stop. Conversation history stays.'
                :confirmation.action==='archive'&&confirmation.member.profile?.lifecycle==='task'
                    ?'This Agent will leave Room collaboration. You can restore it or open its chat anytime.'
                    :confirmation.action==='archive'
                        ?'Its session will stop. You can restore this Agent later; conversation history stays.'
                        :'Its session will stop, interrupting the current work. You can resume it later.')}
            confirmLabel={rt(confirmationLabel)}
            confirmingLabel={rt(confirmation.action==='restart'?'Restarting…':confirmation.action==='remove'?'Removing…':confirmation.action==='archive'?'Archiving…':'Stopping…')}
            destructive={confirmation.action!=='archive'} isPending={change.isPending}
            onConfirm={async()=>{
                await change.mutateAsync(async()=>{
                    if (confirmation.action === 'restart') {
                        setError(null)
                        try {
                            const result=await restartRoomMember(confirmation.member,request,readState,uuid)
                            if (result.state==='pending') throw new Error(rt(result.reason ?? 'The original stop is still pending.'))
                        } catch (error) {
                            await refresh()
                            throw error
                        }
                        return
                    }
                    if(!await stopMember(confirmation.member,confirmation.action))
                        throw new Error(rt('Stop is not confirmed. Check the Agent status before continuing.'))
                    if(confirmation.action==='stop')setSettingsMemberId(null)
                })
            }}/>:null}

        <Dialog.Root open={Boolean(renaming)} onOpenChange={value=>{if(!value)setRenaming(null)}}><Dialog.Portal><Dialog.Overlay className="fixed inset-0 z-40 bg-black/40"/><Dialog.Content className="ui-centered-dialog fixed left-1/2 top-1/2 z-50 w-[min(92vw,28rem)] -translate-x-1/2 -translate-y-1/2 ui-dialog ui-form p-5"><Dialog.Title className="ui-dialog-title">{rt("Rename Agent")}</Dialog.Title><Dialog.Description className="mt-1 text-sm text-[var(--app-hint)]">{rt("This changes the member's Room display name and @ handle.")}</Dialog.Description><label className="mt-4 block text-sm">{rt("Agent name")}<input autoFocus value={renameName} maxLength={120} onChange={e=>setRenameName(e.target.value)} className={field}/></label>{change.error?<p role="alert" className="mt-2 text-xs text-red-600">{change.error.message}</p>:null}<div className="mt-4 flex justify-end gap-2"><Dialog.Close asChild><button type="button" className={button}>{rt("Cancel")}</button></Dialog.Close><button type="button" disabled={!renaming||!renameName.trim()||renameName.trim()===renaming.displayName||change.isPending} onClick={()=>{if(!renaming)return;change.mutate(async()=>{await api.renameRoomMember(room.id,renaming.id,renameName.trim());setRenaming(null)})}} className={button}>{rt("Save")}</button></div></Dialog.Content></Dialog.Portal></Dialog.Root>
    </section>
}
