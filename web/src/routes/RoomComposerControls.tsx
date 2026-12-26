import { composerToolClass } from '@/components/ChatInput/ChatComposerSurface'
import { useRoomText } from '@/lib/room-ui'
import { useMemo, useState } from 'react'
import * as Popover from '@radix-ui/react-popover'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { CLAUDE_EFFORT_LEVELS, CLAUDE_EFFORT_LABELS, type PermissionMode } from '@hapi/protocol'
import { useAppContext } from '@/lib/app-context'
import { queryKeys } from '@/lib/query-keys'
import { getCodexModelReasoningEfforts } from '@/lib/codexModelCapabilities'
import { codexModelAdvertisesFastTier } from '@/components/AssistantChat/codexFastMode'
import { getClaudeComposerModelOptions } from '@/components/AssistantChat/claudeModelOptions'
import { useAgyModels } from '@/hooks/queries/useAgyModels'
import { useCodexModels } from '@/hooks/queries/useCodexModels'
import { nativeMemberProvider } from '@/lib/nativeRoomStatus'
import { roomPermissionOptions } from '@/lib/roomPermissionOptions'
import { ChoiceSelect } from '@/components/ui/choice-select'
import { SettingsIcon } from '@/components/icons'
import type { NativeAgentConfig } from '@/api/client'
import type { NativeRoomMember, NativeRoomState } from './NativeRoomAgents'

export function RoomAgentConfiguration({roomId,member}:{roomId:string;member:NativeRoomMember}) {
    const rt = useRoomText()
    const {api}=useAppContext(),cache=useQueryClient()
    const provider=nativeMemberProvider(member)
    const scoped=useMemo(()=>member.sessionId?api.forRoomAgent(roomId,member.id,member.sessionId,member.controlEpoch):null,[api,roomId,member.id,member.sessionId,member.controlEpoch])
    const session=member.session
    const catalog=useCodexModels({api:scoped,sessionId:member.sessionId,enabled:provider==='codex'&&Boolean(session?.active)})
    const agyCatalog=useAgyModels({api,machineId:member.machineId??session?.metadata?.machineId??null,enabled:provider==='agy'&&Boolean(session?.active)})
    const change=useMutation({mutationFn:(config:NativeAgentConfig)=>{
        if(!scoped||!member.sessionId)throw new Error('Agent is not connected')
        return scoped.configureRoomAgent(member.sessionId,config)
    },onSuccess:async()=>{await Promise.all([cache.invalidateQueries({queryKey:['native-room',roomId]}),cache.invalidateQueries({queryKey:queryKeys.session(member.sessionId!)})])}})
    const disabled=change.isPending||!session?.active
    const models=provider==='claude'
        ?getClaudeComposerModelOptions(session?.model)
        :provider==='agy'
            ?[{value:null,label:'Default'},...agyCatalog.availableModels.map(model=>({value:model.modelId,label:model.name??model.modelId}))]
            :[{value:null,label:'Default'},...catalog.models.map(model=>({value:model.id,label:model.displayName}))]
    if(session?.model&&!models.some(model=>model.value===session.model))models.push({value:session.model,label:session.model})
    const efforts=provider==='codex'?getCodexModelReasoningEfforts(catalog.models,session?.model):undefined
    const catalogError=catalog.error??agyCatalog.error
    return <div className="ui-form space-y-3">
        <p className="text-xs text-[var(--app-hint)]">{member.displayName}{!session?.active?rt(" · connect or resume to change settings"):''}</p>
        <label className="block text-xs font-medium">{rt("Model")}<ChoiceSelect label="Agent model" value={session?.model??''} options={models.map(model=>({value:model.value??'',label:model.label}))} disabled={disabled||provider==='codex'&&catalog.isLoading||provider==='agy'&&agyCatalog.isLoading} onChange={model=>change.mutate({model:model||null})} className="mt-1"/></label>
        {catalogError?<p role="status" className="text-xs text-amber-700">{catalogError}</p>:null}
        <label className="block text-xs font-medium">{rt("Permissions")}<ChoiceSelect label="Agent permissions" placeholder={rt("Not reported")} value={session?.permissionMode??''} disabled={disabled} options={roomPermissionOptions(provider,session)} onChange={mode=>change.mutate({permissionMode:mode as PermissionMode})} className="mt-1"/></label>
        {provider==='claude'?<label className="block text-xs font-medium">{rt("Effort")}<ChoiceSelect label="Agent effort" value={session?.effort??''} disabled={disabled} options={[{value:'',label:'Default'},...CLAUDE_EFFORT_LEVELS.map(value=>({value,label:CLAUDE_EFFORT_LABELS[value]}))]} onChange={effort=>change.mutate({effort:effort||null})} className="mt-1"/></label>:null}
        {efforts?.length?<label className="block text-xs font-medium">{rt("Reasoning")}<ChoiceSelect label="Agent reasoning" value={session?.modelReasoningEffort??''} disabled={disabled} options={[{value:'',label:'Default'},...efforts.map(value=>({value,label:value}))]} onChange={effort=>change.mutate({modelReasoningEffort:effort||null})} className="mt-1"/></label>:null}
        {provider==='codex'&&session?.metadata?.capabilities?.concurrentClients?<label className="block text-xs font-medium">{rt("Planning")}<ChoiceSelect label="Agent planning mode" value={session.collaborationMode??'default'} disabled={disabled} options={[{value:'default',label:'Normal'},{value:'plan',label:'Plan'}]} onChange={value=>change.mutate({collaborationMode:value as 'default'|'plan'})} className="mt-1"/></label>:null}
        {provider==='codex'&&codexModelAdvertisesFastTier(session?.model,catalog.models)?<label className="block text-xs font-medium">{rt("Speed")}<ChoiceSelect label="Agent speed" value={session?.serviceTier??''} disabled={disabled} options={[{value:'',label:'Standard'},{value:'fast',label:'Fast'}]} onChange={serviceTier=>change.mutate({serviceTier:serviceTier||null})} className="mt-1"/></label>:null}
        {change.error?<p role="alert" className="text-xs text-red-600">{change.error.message}</p>:null}
    </div>
}

export function RoomComposerControls({roomId,recipientIds,owner}:{roomId:string;recipientIds:string[];owner:boolean}) {
    const rt = useRoomText()
    const {api}=useAppContext(),[open,setOpen]=useState(false)
    const state=useQuery({queryKey:['native-room',roomId],queryFn:()=>api.nativeRoom<NativeRoomState>(roomId,'state'),enabled:owner&&open,refetchInterval:open?2000:false})
    const member=recipientIds.length===1?state.data?.members.find(member=>member.id===recipientIds[0]):null
    if(!owner)return null
    return <Popover.Root open={open} onOpenChange={setOpen}><Popover.Trigger asChild><button type="button" className={composerToolClass} aria-label={rt("Message Agent settings")} title={rt("Model and permissions")}><SettingsIcon className="h-5 w-5"/></button></Popover.Trigger><Popover.Portal><Popover.Content side="top" align="start" sideOffset={8} collisionPadding={8} className="ui-dialog z-50 w-[min(20rem,calc(100vw-2rem))] max-h-[min(70dvh,var(--radix-popover-content-available-height))] overflow-y-auto p-4 app-scroll-y">
        <h3 className="mb-3 text-sm font-semibold">{rt("Agent settings")}</h3>
        {recipientIds.length!==1?<p className="text-xs text-[var(--app-hint)]">{rt("Choose one recipient to change its model or permissions.")}</p>:state.isError?<p role="alert" className="text-xs text-red-600">{rt("Agent settings are unavailable.")}</p>:member?<RoomAgentConfiguration key={member.id} roomId={roomId} member={member}/>:<p role="status" className="text-xs text-[var(--app-hint)]">{state.isPending?rt("Loading settings…"):rt("Agent unavailable")}</p>}
    </Popover.Content></Popover.Portal></Popover.Root>
}
