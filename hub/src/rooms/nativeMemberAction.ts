import type { RoomNativeLifecycleStore } from './nativeLifecycle'
import type { SyncEngine } from '../sync/syncEngine'
import { RoomConflictError } from './errors'

/** One Stop effect per operation. Retries inspect its receipt, never issue a second Stop. */
export async function stopNativeMember(store: RoomNativeLifecycleStore, engine: SyncEngine | null | undefined,
    namespace: string, roomId: string, owner: number, memberId: string,
    input: {commandId:string;expectedControlEpoch:number;action:'stop'|'archive'|'remove'},
    authorize: () => void = () => {}) {
    authorize()
    const op = store.reserveMemberStop(namespace,roomId,owner,memberId,input)
    const commandId = op.request.operationId, summary = {operationId:commandId,action:op.action}
    if (op.state === 'stopped') return {state:'stopped',...summary}
    const inspect = op.state === 'unknown' || op.state === 'stopping'
    if (!engine) return {state:op.state,...summary,reason:'Runner is unavailable. The existing stop remains pending.'}
    authorize()
    if (!inspect && !store.beginMemberStop(roomId,commandId))
        return {state:'waiting',...summary,reason:'A message is still being delivered. Stop will continue when it settles.'}
    try {
        const result = await engine.stopNativeRoomSession({...op.request,...(inspect?{inspectOnly:true as const}:{})})
        if (result.operationId !== commandId || result.hapiSessionId !== op.request.hapiSessionId)
            throw new RoomConflictError('Native stop receipt identity changed')
        store.finishMemberStop(roomId,commandId,result.state)
        return {...result,...summary,reason:result.state==='unknown'?'The original stop is not confirmed yet. No second stop was sent.':undefined}
    } catch {
        store.finishMemberStop(roomId,commandId,'unknown')
        return {state:'unknown',...summary,reason:'Could not confirm the original stop. Check again when the Runner is available.'}
    }
}

export async function deleteInitialAgentSetup(store: RoomNativeLifecycleStore, engine: SyncEngine | null | undefined,
    namespace:string,roomId:string,owner:number,commandId:string,authorize:()=>void=()=>{}) {
    authorize()
    const r = store.initialSetup(namespace,roomId,owner,commandId)
    if (!engine) throw new RoomConflictError('Local Agent service is disconnected')
    if (!r.dispatchMachineId) throw new RoomConflictError('Check the previous startup before deleting')
    const result = await engine.inspectNativeRoomTask({namespace,roomId,commandId,memberId:r.memberId,
        launchNonce:r.launchNonce,provider:r.provider,workspace:r.workspace,machineId:r.dispatchMachineId,discardSetup:true})
    authorize()
    if (result.state !== 'initial_failed') throw new RoomConflictError('The previous startup has not been confirmed stopped')
    store.settleInitialFailure(namespace,result.proof)
    return store.deleteInitialSetup(namespace,roomId,owner,commandId)
}
