import type {RoomStore} from './store'
import type {SyncEngine} from '../sync/syncEngine'
import {launchReservedNativeTaskThroughRpc,enrollReservedNativeTaskThroughRpc} from './nativeTaskLaunch'

export class NativeRoomRecovery {
    private running=false
    constructor(private readonly store:RoomStore,private readonly getEngine:()=>SyncEngine|null){}
    async sweep():Promise<void> {
        if(this.running)return
        this.running=true
        try {
            const engine=this.getEngine();if(!engine)return
            for(const room of this.store.listManagerRooms()) {
                const snapshot=this.store.getSnapshot(room.namespace,room.roomId)
                if(snapshot.room.lifecycleState!=='active')continue
                for(const member of snapshot.members) {
                    if(member.executionBackend!=='native-hapi'||member.automationHeld||member.state!=='ready'||!member.sessionId||!member.machineId)continue
                    const session=engine.getSessionByNamespace(member.sessionId,room.namespace),machine=engine.getMachine(member.machineId)
                    if(!session||session.active||!machine?.active||machine.namespace!==room.namespace||!machine.metadata?.nativeBootId||!session.metadata?.nativeBootId||machine.metadata.nativeBootId===session.metadata.nativeBootId)continue
                    let reservation
                    try {reservation=this.store.native.reserveBootRecovery(room.namespace,room.roomId,member.id,member.controlEpoch,machine.metadata.nativeBootId).reservation}
                    catch {continue} // deliberate/uncertain exit stays visible; a time lapse is never proof.
                    try {
                        await launchReservedNativeTaskThroughRpc(this.store.native,room.namespace,room.roomId,reservation.commandId,member.machineId,engine)
                        await enrollReservedNativeTaskThroughRpc(this.store,room.namespace,room.roomId,reservation.commandId,engine)
                    } catch(error) {
                        console.error('[native-recovery]',room.roomId,member.id,error instanceof Error?error.message:'Unknown recovery outcome')
                    }
                }
            }
        }finally{this.running=false}
    }
}
