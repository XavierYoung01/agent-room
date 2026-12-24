import type { NativeRoomMember } from '@/routes/NativeRoomAgents'

/** Old Manager placeholders retain provider=system after binding a native session. */
export function nativeMemberProvider(m: NativeRoomMember): string {
    if (m.provider === 'codex' || m.provider === 'claude' || m.provider === 'pi') return m.provider
    const flavor = m.session?.metadata?.flavor
    return flavor === 'codex' || flavor === 'claude' ? flavor : m.provider
}

export function nativeMemberStatus(m:NativeRoomMember):string {
    if(m.executionBackend!=='native-hapi')return 'Legacy · not managed'
    if(m.profile?.archivedAt){
        if(m.profile.lifecycle!=='task')return 'Archived · session stopped'
        return 'Archived · '+nativeMemberStatus({...m,profile:{...m.profile,archivedAt:null}})
    }
    if(m.state==='offline')return 'Stopped'
    if(m.state==='enrollment-needed')return 'Identity enrollment pending'
    if(!m.session)return 'Connection unknown'
    if(!m.session.active)return 'Offline'
    if(Object.keys(m.session.agentState?.requests??{}).length)return 'Needs your decision'
    if(m.session.thinking)return 'Working · native turn in progress'
    return 'Online'
}

export function compactMemberStatus(m: NativeRoomMember): { label: string; dot: string } {
    if (m.executionBackend !== 'native-hapi') return { label: 'Legacy', dot: 'bg-[var(--app-hint)]' }
    if (m.profile?.archivedAt) return { label: 'Archived', dot: 'bg-[var(--app-hint)]' }
    if (m.state === 'offline') return { label: 'Stopped', dot: 'bg-[var(--app-hint)]' }
    if (m.state === 'enrollment-needed') return { label: 'Setup needed', dot: 'bg-[var(--ui-warning)]' }
    if (!m.session) return { label: 'Unknown', dot: 'bg-[var(--app-hint)]' }
    if (!m.session.active) return { label: 'Offline', dot: 'bg-[var(--app-hint)]' }
    if (Object.keys(m.session.agentState?.requests ?? {}).length) return { label: 'Needs input', dot: 'bg-[var(--ui-warning)]' }
    if (m.session.thinking) return { label: 'Working', dot: 'bg-[var(--ui-success)]' }
    return { label: 'Online', dot: 'bg-[var(--ui-success)]' }
}
