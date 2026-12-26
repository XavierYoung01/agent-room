import { PiConnectionFields, emptyPiConnection, parsePiConnectionDraft } from './PiConnectionFields'
import { useRef, useState } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import { useMutation, useQuery } from '@tanstack/react-query'
import type { RoomRecord } from '@hapi/protocol/rooms'
import { useAppContext } from '@/lib/app-context'
import { SettingsSwitch } from '@/components/settings/SettingsPrimitives'
import { useRoomText } from '@/lib/room-ui'
import { CloseIcon } from '@/components/icons'
import { ChoiceSelect } from '@/components/ui/choice-select'
import { RoomDirectoryPicker } from './RoomDirectoryPicker'
import {RoomConversationPicker,emptyConversationChoice} from './RoomConversationPicker'
import type { PiConnectionPublic } from '@hapi/protocol/piConnection'

export type AgentSetupDraft = { commandId:string; provider:'codex'|'claude'|'pi'|'agy'; displayName:string|null; workspace:string;
    lifecycle:'permanent'|'task'; contextPolicy?:unknown; piConnection?:PiConnectionPublic|null }

export function AddRoomAgentDialog({room,lifecycle:initialLifecycle,machineId,home,onClose,onCreated,retrySetup}:{
    room:RoomRecord;lifecycle:'permanent'|'task';machineId:string;home?:string;onClose:()=>void;onCreated:(memberId:string)=>Promise<void>;retrySetup?:AgentSetupDraft
}) {
    const [lifecycle,setLifecycle]=useState(initialLifecycle)
    const rt=useRoomText(),{api}=useAppContext()
    const [provider,setProvider]=useState<'codex'|'claude'|'pi'|'agy'>(retrySetup?.provider??'codex')
    const [piConnection,setPiConnection]=useState(retrySetup?.piConnection?{...retrySetup.piConnection,apiKey:'',contextWindow:String(retrySetup.piConnection.contextWindow),maxTokens:String(retrySetup.piConnection.maxTokens)}:emptyPiConnection)
    const [modelApiId,setModelApiId]=useState('')
    const modelApis=useQuery({queryKey:['model-apis'],queryFn:()=>api.getModelApis(),enabled:provider==='pi',staleTime:0,retry:false})
    const savedApi=modelApis.data?.apis.find(entry=>entry.id===modelApiId)
    const parsedPi=()=>parsePiConnectionDraft(savedApi?{...piConnection,baseUrl:savedApi.baseUrl,apiKey:''}:piConnection)
    const [workspace,setWorkspace]=useState(retrySetup?.workspace??''),[name,setName]=useState(retrySetup?.displayName??'')
    const [choice,setChoice]=useState(emptyConversationChoice)
    const {source,selected,confirmed}=choice
    const [command,setCommand]=useState(()=>crypto.randomUUID()),inFlight=useRef(false)
    const changed=()=>setCommand(crypto.randomUUID())
    const create=useMutation({mutationFn:async()=>{
        if(provider==='pi'&&(!parsedPi().success||modelApiId&&!savedApi))throw Error(rt('Check the connection settings.'))
        if(provider!=='pi'&&source==='resume'&&(!selected||selected.unavailable||!confirmed))throw Error(rt('Select a session and confirm its original process has ended.'))
        const manualPi=parsedPi().data
        const result=await api.nativeRoom<{member?:{id:string};inspectionRequired?:boolean}>(room.id,retrySetup?`launches/${retrySetup.commandId}/retry`:lifecycle==='task'?'task-agents':'agents',{
            commandId:command,provider,workspace,machineId,...(provider==='pi'?savedApi?{modelApiId:savedApi.id,piConnection:{model:piConnection.model,contextWindow:Number(piConnection.contextWindow),maxTokens:Number(piConnection.maxTokens)}}:{piConnection:manualPi&&{...manualPi,...(retrySetup&&!piConnection.apiKey?{apiKey:undefined}:{})}}:{}),displayName:name.trim()||'Agent',
            ...(lifecycle==='task'&&!retrySetup?{objective:name.trim()||'Agent'}:{role:'worker',contextPolicy:retrySetup?.contextPolicy??{mode:'off'}}),
            ...(provider!=='pi'&&source==='resume'&&selected?{confirmPreviousProcessEnded:true,resume:{nativeSessionId:selected.nativeSessionId,providerStoreFingerprint:selected.providerStoreFingerprint}}:{})
        })
        if(!result.member)throw Error(rt('Connection is not confirmed. Check the Agent before trying again.'))
        await onCreated(result.member.id)
        onClose()
    }})
    const close=()=>{if(!inFlight.current)onClose()}
    return <Dialog.Root open onOpenChange={open=>{if(!open)close()}}><Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-40 bg-black/50"/>
        <Dialog.Content aria-describedby={undefined} className="ui-dialog ui-form ui-centered-dialog fixed left-1/2 top-1/2 z-50 flex max-h-[calc(100dvh-2rem)] w-[min(92vw,32rem)] -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden">
            <header className="flex shrink-0 items-center justify-between gap-3 border-b border-[var(--app-border)] p-4">
                <Dialog.Title className="ui-dialog-title">{rt(retrySetup?'Retry Agent setup':'Add Agent')}</Dialog.Title>
                <button type="button" className="ui-icon-button" aria-label={rt('Close Add Agent')} disabled={create.isPending} onClick={close}><CloseIcon className="h-4 w-4"/></button>
            </header>
            <form className="flex min-h-0 flex-col" onSubmit={event=>{event.preventDefault();if(inFlight.current)return;inFlight.current=true;void create.mutateAsync().catch(()=>{}).finally(()=>{inFlight.current=false})}}>
                <div className="app-scroll-y min-h-0 overflow-y-auto p-4"><fieldset disabled={create.isPending} className="min-w-0 space-y-3">
                    {create.error?<p role="alert" className="text-sm text-[var(--ui-warning)]">{create.error.message}</p>:null}
                    <SettingsSwitch label={rt('Standing Agent')} checked={lifecycle==='permanent'} disabled={create.isPending||Boolean(retrySetup)} onChange={checked=>{setLifecycle(checked?'permanent':'task');changed()}}/>
                    <label className="block space-y-1 text-xs">{rt('Name')}<input className="ui-field" maxLength={80} value={name} onChange={event=>{setName(event.target.value);changed()}}/></label>
                    <div className="space-y-1 text-xs"><span>{rt('Provider')}</span><ChoiceSelect label={rt('Provider')} value={provider} disabled={Boolean(retrySetup)} onChange={value=>{setProvider(value as typeof provider);setChoice(emptyConversationChoice(value==='pi'?'new':choice.source));changed()}} options={[{value:'codex',label:'Codex'},{value:'claude',label:'Claude'},{value:'agy',label:'Antigravity'},{value:'pi',label:'Pi · OpenAI-compatible'}]}/></div>
                    <div className="space-y-1 text-xs"><span>{rt('Working directory')}</span><RoomDirectoryPicker api={api} machineId={machineId} home={home} value={workspace} onChange={path=>{setWorkspace(path);setChoice(emptyConversationChoice(choice.source));changed()}} roomId={room.id}/></div>
                    {provider==='pi'?<>
                        <div className="space-y-1 text-xs"><span>{rt('Model API')}</span><ChoiceSelect label={rt('Model API')} value={modelApiId} onChange={value=>{setModelApiId(value);setPiConnection(current=>({...current,apiKey:''}));changed()}}
                            options={[{value:'',label:rt('Enter manually')},...(modelApis.data?.apis??[]).map(entry=>({value:entry.id,label:entry.name}))]}/>
                            {savedApi?<p className="truncate text-xs text-[var(--app-hint)]" title={savedApi.baseUrl}>{savedApi.baseUrl} · {rt(savedApi.keySaved?'Token saved':'No key saved')}</p>:null}
                            {modelApis.isError?<p role="alert" className="text-xs text-[var(--ui-warning)]">{rt('Could not load model APIs.')}</p>:null}
                        </div>
                        <PiConnectionFields value={piConnection} showEndpoint={!savedApi} keySaved={Boolean(retrySetup?.piConnection?.keySaved)&&piConnection.baseUrl===retrySetup?.piConnection?.baseUrl} editing={Boolean(retrySetup)} onChange={value=>{setPiConnection(value);changed()}}/>
                    </>:null}
                    {provider!=='pi'&&!retrySetup?<RoomConversationPicker key={`${provider}:${workspace}:${machineId}`} api={api} roomId={room.id} machineId={machineId} provider={provider} workspace={workspace}
                        choice={choice} onChange={value=>{setChoice(value);changed()}}/>:null}
                </fieldset></div>
                <footer className="flex shrink-0 justify-end gap-2 border-t border-[var(--app-border)] p-3">
                    <button type="button" className="ui-button" disabled={create.isPending} onClick={close}>{rt('Cancel')}</button>
                    <button className="ui-button ui-button-primary" type="submit" disabled={create.isPending||!workspace||!machineId||provider==='pi'&&(!parsedPi().success||Boolean(modelApiId&&!savedApi))||provider!=='pi'&&source==='resume'&&(!selected||!confirmed||selected.unavailable)}>{rt(create.isPending?'Connecting…':retrySetup?'Retry':source==='resume'?'Open conversation':'Create Agent')}</button>
                </footer>
            </form>
        </Dialog.Content>
    </Dialog.Portal></Dialog.Root>
}
