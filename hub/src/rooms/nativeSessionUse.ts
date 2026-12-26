import type { SyncEngine } from '../sync/syncEngine'
import { RoomConflictError } from '../store'

/** Fresh native preflight, before a Room/member reservation is created. The
 * Runner repeats this immediately before launch, independent of UI flags. */
export async function assertNativeSessionUnused(engine:Pick<SyncEngine,'listNativeRoomSessions'>,
    namespace:string,machineId:string,provider:'claude'|'codex'|'pi'|'agy',workspace:string,
    selected:{nativeSessionId:string;providerStoreFingerprint:string}):Promise<void> {
    if(provider==='pi')throw new RoomConflictError('External Pi adoption is not supported')
    const page=await engine.listNativeRoomSessions({namespace,machineId,provider,workspace,offset:0,nativeSessionId:selected.nativeSessionId})
    const session=page.sessions.find(s=>s.nativeSessionId===selected.nativeSessionId&&s.providerStoreFingerprint===selected.providerStoreFingerprint&&s.workspace===workspace)
    if(session?.usage==='in_use')throw new RoomConflictError('This conversation is still in use; close its original client first')
    if(session?.usage!=='not_detected')throw new RoomConflictError('Could not verify whether this conversation is in use; refresh the conversation list and retry')
}

/** Include all namespaces on this trusted machine: a native thread must never
 * be running twice merely because two Room owners have different namespaces. */
export function nativeSessionInUse(engine: Pick<SyncEngine,'getSessions'>, machineId:string,
    provider:'claude'|'codex'|'pi'|'agy', nativeSessionId:string, fingerprint:string):boolean {
    return engine.getSessions().some(session=>session.active && session.metadata?.machineId===machineId &&
        (provider==='pi' ? session.metadata.piSessionId===nativeSessionId&&session.metadata.piStoreFingerprint===fingerprint
            : provider==='agy' ? session.metadata.agySessionId===nativeSessionId&&session.metadata.agyStoreFingerprint===fingerprint
            : provider==='claude'
            ? session.metadata.claudeSessionId===nativeSessionId && session.metadata.claudeStoreFingerprint===fingerprint
            : session.metadata.codexSessionId===nativeSessionId && session.metadata.codexStoreFingerprint===fingerprint))
}
