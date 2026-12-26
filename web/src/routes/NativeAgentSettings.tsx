import { nativeMemberProvider } from '@/lib/nativeRoomStatus'
import { useRoomText } from '@/lib/room-ui'
import { useEffect, useState, type ReactNode } from 'react'
import type { PermissionMode } from '@hapi/protocol/modes'
import { SettingsRow, SettingsSection, SettingsSwitch } from '@/components/settings/SettingsPrimitives'
import { ChoiceSelect } from '@/components/ui/choice-select'
import { nativeSessionContext } from '@/lib/nativeSessionContext'
import { roomPermissionOptions } from '@/lib/roomPermissionOptions'
import type { NativeRoomMember, NativeRoomState } from './NativeRoomAgents'

type Policy = NonNullable<NativeRoomMember['profile']>['contextPolicy']
type Delegation = NativeRoomState['delegation']['policy']

export function NativeAgentSettings({member,delegation,busy,workspace,onConfig,onStandingChange,onContext,onDelegation,onRelease,onStop,onRestart,onSessionRename,sessionName,runtime,skills,managerTransfer}:{
    member:NativeRoomMember;delegation:NativeRoomState['delegation']|undefined;busy:boolean;workspace:string|null
    sessionName?:{title?:string|null;loading:boolean;error:boolean}
    onConfig:(mode:PermissionMode)=>void;onContext:(policy:Policy)=>void;onDelegation:(policy:Delegation)=>void
    onStandingChange?:(standing:boolean)=>void
    onRelease:()=>void;onStop:()=>void;onRestart?:()=>void;onSessionRename?:(title:string)=>void;runtime?:ReactNode;skills?:ReactNode;managerTransfer?:ReactNode
}) {
    const rt = useRoomText()
    const provider = nativeMemberProvider(member)
    const nativeCompact = member.session?.metadata?.nativeRoomCompactConfig
    const nativeThresholdActive = nativeCompact?.source === 'cold-resume'
        && nativeCompact.policyRevision === member.profile?.revision && nativeCompact.model === member.session?.model
    const remoteTitle=sessionName?.title!==undefined?(sessionName.title??''):(member.session?.metadata?.nativeSessionTitle??member.session?.metadata?.name??'')
    const [sessionTitle,setSessionTitle]=useState(remoteTitle)
    const [titleEdited,setTitleEdited]=useState(false)
    useEffect(()=>{
        if(!titleEdited)setSessionTitle(remoteTitle)
        else if(sessionTitle===remoteTitle)setTitleEdited(false)
    },[remoteTitle,titleEdited,sessionTitle])
    const policy=member.profile?.contextPolicy
    const [mode,setMode]=useState(policy?.mode??'off')
    const [threshold,setThreshold]=useState(policy&&policy.mode!=='off'?policy.triggerPercent:80)
    const context=nativeSessionContext(member.session)
    const percent=context?Math.min(100,Math.max(0,context.usedTokens/context.windowTokens*100)):null
    const disabled=busy||!member.session?.active
    return <div className="mt-5 space-y-4">
        {onSessionRename?<SettingsSection><SettingsRow label={rt("Session name")} trailing={<div className="flex w-48 min-w-0 items-center gap-2">
            <input className="ui-field min-w-0 flex-1" aria-label={rt("Session name")} maxLength={512} value={sessionTitle} placeholder={rt(sessionName?.loading?'Loading…':'Not reported')} onChange={event=>{setTitleEdited(true);setSessionTitle(event.target.value)}}
                disabled={disabled}/>
            <button type="button" className="ui-button ui-button-ghost shrink-0" disabled={disabled||!sessionTitle.trim()}
                onClick={()=>{const title=sessionTitle.trim();setSessionTitle(title);onSessionRename(title)}}>{rt("Save")}</button></div>}/>
            {sessionName?.error?<p role="status" className="px-3 pb-2 text-xs text-[var(--app-hint)]">{rt('Session name unavailable.')}</p>:null}
        </SettingsSection>:null}
        <SettingsSection>
            {member.kind !== 'manager' && member.profile && onStandingChange ? <SettingsSwitch
                label={rt("Standing Agent")}
                description={rt("Eligible for automatic recovery after the host restarts.")}
                checked={member.profile.lifecycle === 'permanent'}
                disabled={busy}
                onChange={onStandingChange}
            /> : null}
            {provider!=='pi'?<SettingsRow label={rt("Permissions")} description={provider==='codex'&&member.session?.thinking?rt("Applies to the next turn."):undefined} trailing={
                <ChoiceSelect label={rt("Agent permission mode")} value={member.session?.permissionMode??''} placeholder={rt("Not reported")} disabled={disabled}
                    className="w-40" options={roomPermissionOptions(provider,member.session)} onChange={value=>onConfig(value as PermissionMode)}/>
            }/>:null}
            {runtime}
            {member.automationHeld?<SettingsRow label={rt("Your control")} description={rt("Room messages wait until released.")} trailing={
                <button type="button" className="ui-button" disabled={disabled} onClick={onRelease}>{rt("Release")}</button>
            }/>:null}
            <div className="px-3 py-3"><div className="mb-2 flex items-center justify-between gap-3 text-sm"><span className="font-medium">{rt("Context")}</span><span className="text-xs text-[var(--app-hint)]">{percent===null?rt("Not reported"):`${Math.round(percent)}%`}</span></div>
                {context&&percent!==null?<><div role="progressbar" aria-label={rt("Context usage")} aria-valuenow={Math.round(percent)} aria-valuemin={0} aria-valuemax={100}
                    className="h-1.5 overflow-hidden rounded-full bg-[var(--app-border)]"><div className="h-full rounded-full bg-[var(--app-link)]" style={{width:`${percent}%`}}/></div>
                    <p className="mt-1.5 text-xs text-[var(--app-hint)]">{context.usedTokens.toLocaleString()} / {context.windowTokens.toLocaleString()}</p></>:null}
            </div>
        </SettingsSection>
        {skills}
        {member.profile?<SettingsSection>
            <SettingsSwitch label={rt("Automatic compact")} checked={mode==='automatic'} disabled={busy} onChange={checked=>setMode(checked?'automatic':'off')}/>
            <SettingsRow label={rt("Compact at")} description={provider==='codex'?rt(nativeThresholdActive?"Native threshold active":"Native threshold updates on normal resume."):undefined} trailing={<div className="flex items-center gap-1.5"><input aria-label={rt("Compaction threshold")} type="range" min={40} max={100} step={1} value={threshold}
                onChange={event=>setThreshold(Number(event.target.value))} disabled={busy||mode==='off'} className="h-8 w-28 cursor-pointer accent-[var(--app-link)] disabled:cursor-default"/><output className="w-9 text-right text-xs tabular-nums text-[var(--app-hint)]">{threshold}%</output></div>}/>
            <div className="flex justify-end px-3 py-2"><button type="button" className="ui-button" disabled={busy||mode!=='off'&&(!Number.isFinite(threshold)||threshold<40||threshold>100||!Number.isInteger(threshold))}
                onClick={()=>onContext(mode==='off'?{mode:'off'}:{mode:'automatic',triggerPercent:threshold,reserveTokens:policy?.mode==='automatic'?policy.reserveTokens:8000})}>{rt("Save")}</button></div>
        </SettingsSection>:null}
        {member.kind==='manager'?<SettingsSection><SettingsSwitch label={rt("Agent delegation")} checked={delegation?.policy.managerMayCreateTaskAgents??false}
            disabled={busy||!workspace||!delegation} onChange={checked=>{if(delegation)onDelegation({...delegation.policy,managerMayCreateTaskAgents:checked})}}/>
            <SettingsRow label={rt("Delegated Agent provider")} trailing={<ChoiceSelect label={rt("Delegated Agent provider")} className="w-40"
                value={delegation?.policy.allowedProviders.length===1?delegation.policy.allowedProviders[0]:delegation?.policy.allowedProviders.length===2?'either':''}
                placeholder={rt("None allowed")} options={[{value:'claude',label:'Claude'},{value:'codex',label:'Codex'},{value:'either',label:rt("Either")}]}
                disabled={busy||!workspace||!delegation} onChange={value=>{if(delegation)onDelegation({...delegation.policy,allowedProviders:value==='either'?['claude','codex']:[value as 'claude'|'codex']})}}/>}/>
        </SettingsSection>:null}
        {member.kind==='manager'?managerTransfer:null}
        <div className="flex flex-wrap justify-end gap-2 border-t border-[var(--app-border)] pt-4">
            {onRestart && <button type="button" className="ui-button" disabled={disabled} onClick={onRestart}>{rt("Restart session")}</button>}
            <button type="button" className="ui-button text-red-700 dark:text-red-300" disabled={disabled} onClick={onStop}>{rt("Stop session")}</button>
        </div>
    </div>
}
