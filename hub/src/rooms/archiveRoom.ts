import type { RoomStore } from './store';
import type { SyncEngine } from '../sync/syncEngine';
import { inspectReservedNativeTaskThroughRpc } from './nativeTaskLaunch';
import { RoomConflictError } from './errors';

/** Preserve sessions/context; uncertain stops are inspected, never re-sent. */
export async function archiveRoomWithPausedAgents(store:RoomStore,namespace:string,roomId:string,userId:number,
    input:{commandId:string;confirmation:string},engine:(Pick<SyncEngine,'stopNativeRoomSession'> & Partial<Pick<SyncEngine,'inspectNativeRoomTask'>>)|null) {
    let targets: ReturnType<RoomStore['reserveRoomArchiveStops']>;
    try { targets=store.reserveRoomArchiveStops(namespace,roomId,userId,input); }
    catch (error) {
        // The first attempt is a transaction: it validates ownership/name and
        // rolls back any partial stop holds before we inspect old launch IDs.
        if (!(error instanceof RoomConflictError) || !/attested launch receipt|unsettled.*launch/i.test(error.message)) throw error;
        const pending=store.native.listReservations(namespace,roomId).filter(r=>
            r.state==='starting'||r.state==='unknown_attempt');
        if (!pending.length) throw error;
        const unsettled=[];
        for (const reservation of pending) {
            const result=engine?.inspectNativeRoomTask
                ? await inspectReservedNativeTaskThroughRpc(store.native,namespace,roomId,reservation.commandId,
                    {inspectNativeRoomTask:engine.inspectNativeRoomTask.bind(engine)})
                : reservation;
            if (result.state==='starting'||result.state==='unknown_attempt')
                unsettled.push({memberId:result.memberId,displayName:result.displayName??'Agent',state:'launch-unconfirmed'});
        }
        if (unsettled.length)return {archiveState:'waiting' as const,pendingAgents:unsettled,
            snapshot:store.getSnapshot(namespace,roomId),inserted:false,event:null};
        targets=store.reserveRoomArchiveStops(namespace,roomId,userId,input);
    }
    const pending=await Promise.all(targets.map(async target=>{
        const operationId=target.request.operationId;
        if(target.state==='stopped')return null;
        const inspect=target.state==='unknown'||target.state==='stopping';
        if(!engine||!inspect&&!store.native.beginMemberStop(roomId,operationId))
            return {memberId:target.memberId,displayName:target.displayName,state:'waiting'};
        try {
            const result=await engine.stopNativeRoomSession({...target.request,...(inspect?{inspectOnly:true as const}:{})});
            if(result.operationId!==operationId||result.hapiSessionId!==target.request.hapiSessionId)throw Error('Stop receipt changed');
            store.native.finishMemberStop(roomId,operationId,result.state);
            return result.state==='stopped'?null:{memberId:target.memberId,displayName:target.displayName,state:'unknown'};
        }catch{
            store.native.finishMemberStop(roomId,operationId,'unknown');
            return {memberId:target.memberId,displayName:target.displayName,state:'unknown'};
        }
    }));
    const pendingAgents=pending.filter(target=>target!==null);
    if(pendingAgents.length)return {archiveState:'waiting' as const,pendingAgents,snapshot:store.getSnapshot(namespace,roomId),inserted:false,event:null};
    return {...store.finishRoomArchive(namespace,roomId,userId,input),archiveState:'archived' as const,pendingAgents:[]};
}
