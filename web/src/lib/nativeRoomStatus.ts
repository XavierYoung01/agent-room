import type { NativeRoomMember } from '@/routes/NativeRoomAgents'
import { ROOM_LAUNCH_REASONS, type RoomLaunchReasonCode } from '@hapi/protocol/roomLaunchReason'

/** Old Manager placeholders retain provider=system after binding a native session. */
export function nativeMemberProvider(m: NativeRoomMember): string {
    if (m.provider === 'codex' || m.provider === 'claude' || m.provider === 'pi' || m.provider === 'agy') return m.provider
    const flavor = m.session?.metadata?.flavor
    return flavor === 'codex' || flavor === 'claude' || flavor === 'agy' ? flavor : m.provider
}

type StartAttempt = { state: string; memberId: string; resume?: unknown; nativeSessionKey: string | null; hapiSessionId?: string | null; failure?: { code: string } | null }

export const SESSION_LOST_NOTE = 'The saved session no longer exists on this computer, so this Agent cannot be resumed.'
/** The Runner has answered that this stopped Agent's saved session is gone: Resume cannot work, only deletion is left. */
export function sessionLost(m: Pick<NativeRoomMember, 'state' | 'identityHealth'>): boolean {
    return m.state === 'offline' && m.identityHealth === 'lost'
}

/**
 * A setup draft is a start that never bound a session (D-067). A resume of an existing Agent is not a separate
 * object: its outcome is shown on that Agent's own card, and one whose Agent was removed is shown nowhere (D-084).
 */
export function isSetupDraft(launch: StartAttempt): boolean {
    if (launch.state === 'blocked') return true
    if (launch.resume) return false
    return launch.state === 'unknown_attempt' || launch.state === 'failed' && !launch.nativeSessionKey && !launch.hapiSessionId
}

/** What the newest start of a stopped Agent left behind, for its card: sentences to translate one by one. */
export function lastResumeNote(m: NativeRoomMember, newest?: StartAttempt): string[] | null {
    if (m.state !== 'offline' || m.profile?.archivedAt) return null
    if (sessionLost(m)) return [SESSION_LOST_NOTE]
    if (!newest?.resume || newest.memberId !== m.id) return null
    if (newest.state === 'unknown_attempt') return ['Last resume is unconfirmed. Resume checks it first.']
    if (newest.state !== 'failed') return null
    const code = newest.failure?.code
    const known = code && code !== 'unknown' && Object.hasOwn(ROOM_LAUNCH_REASONS, code) ? ROOM_LAUNCH_REASONS[code as RoomLaunchReasonCode].text : null
    return known ? ['Last resume did not start.', known] : ['Last resume did not start. The Runner confirmed nothing is running.']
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
