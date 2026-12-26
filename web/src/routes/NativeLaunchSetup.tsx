import { useState } from 'react'
import { useMutation } from '@tanstack/react-query'
import type { RoomRecord } from '@hapi/protocol/rooms'
import type { PiConnectionPublic } from '@hapi/protocol/piConnection'
import { useAppContext } from '@/lib/app-context'
import { useRoomText } from '@/lib/room-ui'
import { ConfirmDialog } from '@/components/ui/ConfirmDialog'
import { AddRoomAgentDialog, type AgentSetupDraft } from './AddRoomAgentDialog'

export type UnconnectedLaunch = AgentSetupDraft & {state:string;memberId:string;resume?:unknown;nativeSessionKey:string|null;hapiSessionId?:string|null;agentRole?:string}
export function NativeLaunchSetup({room,launch,machineId,home,onRefresh,onCreated}:{room:RoomRecord;launch:UnconnectedLaunch;machineId:string;home?:string;onRefresh:()=>Promise<unknown>;onCreated:(id:string)=>Promise<void>}) {
    const {api}=useAppContext(),rt=useRoomText()
    const [result,setResult]=useState<string|null>(null),[draft,setDraft]=useState<AgentSetupDraft|null>(null),[deleting,setDeleting]=useState(false)
    const editable=!launch.resume&&!launch.nativeSessionKey&&!launch.hapiSessionId&&launch.agentRole!=='manager'
    const operation=useMutation({mutationFn:async(action:'inspect'|'edit')=>{
        setResult(null)
        if(action==='edit'){
            const saved=await api.nativeRoom<{reservation:AgentSetupDraft;piConnection:PiConnectionPublic|null}>(room.id,`launches/${launch.commandId}/setup`)
            setDraft({...saved.reservation,piConnection:saved.piConnection});return
        }
        const response=await api.nativeRoom<{reservation:{state:string}}>(room.id,`launches/${launch.commandId}/inspect`,{})
        if(response.reservation.state==='active'){
            await api.nativeRoom(room.id,`launches/${launch.commandId}/enroll`,{})
            setResult('Connected')
        }else setResult(response.reservation.state==='failed'?'Startup stopped. You can retry or delete this setup.':'Still unconfirmed. Your settings are saved; no new Agent was started.')
        await onRefresh()
    },onError:error=>setResult(error.message)})
    const remove=useMutation({mutationFn:async()=>{await api.nativeRoom(room.id,`launches/${launch.commandId}/delete`,{});await onRefresh()}})
    return <article className="ui-agent-card min-w-0 space-y-2">
        <div className="min-w-0"><strong className="ui-agent-name block truncate">{launch.displayName||rt('Agent')}</strong>
            <p className="ui-agent-state text-[var(--app-hint)]">{launch.provider==='pi'?'Pi':launch.provider==='claude'?'Claude':launch.provider==='agy'?'Antigravity':'Codex'} · {rt(launch.state==='failed'?'Setup failed':'Connection unconfirmed')}</p></div>
        <p role="status" className="break-words text-xs text-[var(--app-hint)]">{operation.isPending?rt(operation.variables==='edit'?'Loading…':'Checking…'):result?rt(result):rt('Settings saved')}</p>
        <div className="flex flex-wrap justify-end gap-1">
            <button className="ui-button ui-button-ghost" disabled={operation.isPending||remove.isPending} onClick={()=>operation.mutate('inspect')}>{rt('Check connection')}</button>
            {editable?<><button className="ui-button ui-button-ghost" disabled={operation.isPending||remove.isPending} onClick={()=>operation.mutate('edit')}>{rt('Retry')}</button>
                <button className="ui-button ui-button-ghost text-[var(--ui-danger)]" disabled={operation.isPending||remove.isPending} onClick={()=>setDeleting(true)}>{rt('Delete')}</button></>:null}
        </div>
        {draft?<AddRoomAgentDialog room={room} lifecycle={draft.lifecycle} machineId={machineId} home={home} retrySetup={draft} onClose={()=>setDraft(null)} onCreated={onCreated}/>:null}
        <ConfirmDialog isOpen={deleting} onClose={()=>setDeleting(false)} title={rt('Delete Agent setup')} description={`${launch.displayName??rt('Agent')}\n${rt('Remove the saved setup?')}`} confirmLabel={rt('Delete')} confirmingLabel={rt('Deleting…')} onConfirm={()=>remove.mutateAsync()} isPending={remove.isPending} destructive/>
    </article>
}
