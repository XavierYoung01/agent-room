import { useEffect, useState, type InputHTMLAttributes } from 'react'
import { useMutation, useQuery } from '@tanstack/react-query'
import { PiConnectionSchema, type PiConnectionPublic } from '@hapi/protocol/piConnection'
import type { ApiClient } from '@/api/client'
import { useRoomText } from '@/lib/room-ui'
import type { NativeRoomMember } from './NativeRoomAgents'

export type PiConnectionDraft = { baseUrl: string; apiKey: string; model: string; contextWindow: string; maxTokens: string }
export const emptyPiConnection: PiConnectionDraft = {baseUrl:'',apiKey:'',model:'',contextWindow:'',maxTokens:''}
export function parsePiConnectionDraft(draft: PiConnectionDraft) {
    return PiConnectionSchema.safeParse({baseUrl:draft.baseUrl,model:draft.model,apiKey:draft.apiKey,contextWindow:Number(draft.contextWindow),maxTokens:Number(draft.maxTokens)})
}
/** The same compact form is used during creation and in both settings surfaces. */
export function PiConnectionFields({value,onChange,disabled,keySaved=false,editing=false,showEndpoint=true}:{
    value:PiConnectionDraft;onChange:(draft:PiConnectionDraft)=>void;disabled?:boolean;keySaved?:boolean;editing?:boolean;showEndpoint?:boolean
}) {
    const rt=useRoomText()
    const field=(key:keyof PiConnectionDraft,label:string,props:InputHTMLAttributes<HTMLInputElement>={})=><label className="block min-w-0 space-y-1 text-xs">
        <span>{rt(label)}</span><input className="ui-field min-w-0 w-full" aria-label={rt(label)} value={value[key]} disabled={disabled}
            onChange={event=>onChange({...value,[key]:event.target.value})} {...props}/>
    </label>
    return <div className="min-w-0 space-y-3">
        {showEndpoint?field('baseUrl','Base URL',{type:'url',placeholder:'https://…/v1',autoCapitalize:'none',spellCheck:false,required:true}):null}
        {showEndpoint?<div className="space-y-1">{field('apiKey','API Token',{type:'password',autoComplete:'new-password',placeholder:editing&&keySaved?rt('Saved · leave blank to keep'):rt('Optional'),spellCheck:false})}
            {keySaved?<p className="text-xs text-[var(--app-hint)]">{rt('Token saved')}</p>:null}
        </div>:null}
        {field('model','Model ID',{autoCapitalize:'none',spellCheck:false,required:true,placeholder:'qwen3.8-27b'})}
        <div className="grid grid-cols-2 gap-3">
            {field('contextWindow','Context window',{type:'number',min:4096,max:10000000,step:1,inputMode:'numeric',required:true})}
            {field('maxTokens','Max output',{type:'number',min:1,max:1000000,step:1,inputMode:'numeric',required:true})}
        </div>
    </div>
}
export function PiConnectionSettings({api,roomId,member,busy}:{api:ApiClient;roomId:string;member:NativeRoomMember;busy:boolean}) {
    const rt=useRoomText()
    const [draft,setDraft]=useState<PiConnectionDraft|null>(null)
    const [removeKey,setRemoveKey]=useState(false)
    const query=useQuery({queryKey:['pi-connection',roomId,member.id],queryFn:()=>api.nativeRoom<PiConnectionPublic>(roomId,`agents/${member.id}/pi-connection`),retry:false,staleTime:0})
    useEffect(()=>{if(query.data&&!draft)setDraft({...query.data,apiKey:'',contextWindow:String(query.data.contextWindow),maxTokens:String(query.data.maxTokens)})},[query.data,draft])
    const save=useMutation({mutationFn:async()=>{
        if(!draft)return
        const parsed=parsePiConnectionDraft(draft)
        if(!parsed.success)throw Error(rt('Check the connection settings.'))
        const {apiKey,...publicFields}=parsed.data
        await api.nativeRoom(roomId,`agents/${member.id}/pi-connection`,{...publicFields,expectedControlEpoch:member.controlEpoch,...(removeKey?{apiKey:''}:apiKey?{apiKey}:{})})
        setDraft({...draft,apiKey:''});setRemoveKey(false);await query.refetch()
    }})
    const disabled=busy||save.isPending||member.state!=='offline'
    return <div className="space-y-3 border-t border-[var(--app-border)] px-3 py-3">
        {draft?<PiConnectionFields value={draft} onChange={setDraft} keySaved={Boolean(query.data?.keySaved)&&!removeKey} disabled={disabled} editing/>:<p role="status" className="text-xs text-[var(--app-hint)]">{rt(query.isPending?'Loading…':'Connection settings unavailable.')}</p>}
        {query.data?.keySaved?<button type="button" className="ui-button ui-button-ghost" disabled={disabled} onClick={()=>{setRemoveKey(v=>!v);if(draft)setDraft({...draft,apiKey:''})}}>{rt(removeKey?'Keep Token':'Remove Token')}</button>:null}
        {member.state!=='offline'?<p className="text-xs text-[var(--app-hint)]">{rt('Stop the Agent to edit its connection.')}</p>:null}
        {query.error||save.error?<p role="alert" className="text-xs text-[var(--ui-warning)]">{rt('Could not save or load the connection.')}</p>:null}
        <div className="flex justify-end"><button type="button" className="ui-button" disabled={disabled||!draft||!parsePiConnectionDraft(draft).success} onClick={()=>save.mutate()}>{rt(save.isPending?'Saving…':'Save')}</button></div>
    </div>
}
