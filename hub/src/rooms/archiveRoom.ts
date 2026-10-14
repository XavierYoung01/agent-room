import type { RoomStore } from './store';
import type { SyncEngine } from '../sync/syncEngine';

/** Preserve sessions/context; uncertain stops are inspected, never re-sent. */
export async function archiveRoomWithPausedAgents(store:RoomStore,namespace:string,roomId:string,userId:number,
    input:{commandId:string;confirmation:string},engine:Pick<SyncEngine,'stopNativeRoomSession'>|null) {
    const targets=store.reserveRoomArchiveStops(namespace,roomId,userId,input);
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
