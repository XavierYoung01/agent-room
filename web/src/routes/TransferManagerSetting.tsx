import { useState } from 'react'
import { SettingsRow, SettingsSection } from '@/components/settings/SettingsPrimitives'
import { ChoiceSelect } from '@/components/ui/choice-select'
import { ConfirmDialog } from '@/components/ui/ConfirmDialog'
import { useRoomText } from '@/lib/room-ui'
import type { NativeRoomMember } from './NativeRoomAgents'

export function TransferManagerSetting({members,busy,onTransfer}:{
    members:NativeRoomMember[];busy:boolean;onTransfer:(member:NativeRoomMember)=>Promise<void>
}) {
    const rt=useRoomText()
    const [selected,setSelected]=useState(''),[confirming,setConfirming]=useState<NativeRoomMember|null>(null)
    const candidates=members.filter(member=>member.kind!=='manager' && member.origin==='owned' &&
        member.executionBackend==='native-hapi' && member.profile?.lifecycle==='permanent' && !member.profile.archivedAt && member.state!=='removed')
    const ready=(member:NativeRoomMember)=>Boolean(member.sessionId && ['ready','held'].includes(member.state))
    const target=candidates.find(member=>member.id===selected)
    return <>
        <SettingsSection><SettingsRow label={rt('Transfer Manager')} trailing={
            <ChoiceSelect label={rt('Next Manager')} value={selected} onChange={setSelected} disabled={busy}
                placeholder={rt(candidates.length?'Choose':'No standing Agents')} className="w-28 sm:w-40"
                options={candidates.map(member=>({value:member.id,label:member.displayName,disabled:!ready(member)}))}/>
        }/>
        <div className="flex justify-end px-3 py-2">
            <button type="button" className="ui-button shrink-0" disabled={busy||!target||!ready(target)} onClick={()=>setConfirming(target!)}>{rt('Transfer')}</button>
        </div></SettingsSection>
        <ConfirmDialog isOpen={Boolean(confirming)} onClose={()=>setConfirming(null)} title={rt('Transfer Manager')}
            description={`${confirming?.displayName??''} · ${rt('Becomes Manager. Both conversations are kept.')}`}
            confirmLabel={rt('Transfer')} confirmingLabel={rt('Transferring…')} isPending={busy}
            onConfirm={async()=>{if(confirming)await onTransfer(confirming)}}/>
    </>
}
