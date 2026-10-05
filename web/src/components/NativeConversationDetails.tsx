import { useState } from 'react'
import type { Session } from '@/types/api'
import { useSessionHeaderMetadata, type SessionHeaderMetadataKey, type SessionHeaderMetadataPreferences } from '@/hooks/useSessionHeaderMetadata'
import { useTranslation } from '@/lib/use-translation'

export function nativeConversationDetails(session:Session, preferences:SessionHeaderMetadataPreferences) {
    const stamp=(value:number)=>value>0&&Number.isFinite(value)?new Date(value).toLocaleString():null
    const values:Partial<Record<SessionHeaderMetadataKey,string|null|undefined>>={
        agent:session.metadata?.flavor,
        model:session.model,
        reasoning:session.metadata?.flavor==='claude'?session.effort:session.modelReasoningEffort,
        fastMode:session.metadata?.flavor==='codex'&&['fast','priority'].includes(session.serviceTier??'')?'Fast':null,
        lastActive:stamp(session.activeAt),
        createdAt:stamp(session.createdAt),
        updatedAt:stamp(session.updatedAt),
        worktree:session.metadata?.worktree?.branch,
    }
    return Object.entries(values).flatMap(([key,value])=>preferences[key as SessionHeaderMetadataKey]&&value?[{key:key as SessionHeaderMetadataKey,value}]:[])
}

/** Only provider/Hub-reported values; missing fields are never inferred. */
export function NativeConversationDetails({session}:{session:Session}) {
    const {preferences}=useSessionHeaderMetadata(),{t}=useTranslation(),[expanded,setExpanded]=useState(false)
    const details=nativeConversationDetails(session,preferences)
    if(!details.length)return null
    return <div aria-label="Agent conversation details" className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 px-3 pb-2 text-xs text-[var(--app-hint)]">
        {details.map((detail,index)=><span key={detail.key} data-detail={detail.key} title={detail.value} className={`min-w-0 max-w-full break-words ${index>1&&!expanded?'hidden sm:inline':''}`}>
            {preferences.showLabels?<span>{t(`settings.display.sessionHeader.${detail.key}`)}: </span>:null}{detail.value}
        </span>)}
        {details.length>2?<button type="button" aria-expanded={expanded} className="rounded px-1 py-1 text-[var(--app-link)] hover:bg-[var(--app-subtle-bg)] focus-visible:outline focus-visible:outline-2 sm:hidden" onClick={()=>setExpanded(value=>!value)}>{expanded?'Less':'Details'}</button>:null}
    </div>
}
