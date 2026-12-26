import type {RoomStore} from './store'
import type {SyncEngine} from '../sync/syncEngine'
import {hasStableNativeBootChange} from '@hapi/protocol/nativeBoot'
import {launchReservedNativeTaskThroughRpc,enrollReservedNativeTaskThroughRpc,inspectReservedNativeTaskThroughRpc} from './nativeTaskLaunch'

export class NativeRoomRecovery {
    private running=false
    /** Next re-check per unknown start: first at once, then 30 s doubling to 30 min. A restarted Runner resets it. */
    private readonly recheck=new Map<string,{tries:number;nextAt:number;machineSeen:number}>()
    constructor(private readonly store:RoomStore,private readonly getEngine:()=>SyncEngine|null,private readonly now:()=>number=Date.now){}

    /**
     * What "Check connection" did by hand (D-084 I2/I4): ask the Runner, read-only, about every start whose outcome
     * the Hub does not know, and settle it only on the Runner's proof. It never launches, stops or sends input.
     */
    private settling=false
    /** Timer entry point: one pass at a time, and never without a Runner transport. */
    async settle():Promise<void> {
        const engine=this.getEngine()
        if(this.settling||!engine)return
        this.settling=true
        try {
            await this.settleUnknownStarts(engine)
            if(this.now()>=this.nextHealthAt){this.nextHealthAt=this.now()+10*60_000;await this.refreshIdentityHealth(engine)}
        } finally {this.settling=false}
    }

    private nextHealthAt=0
    /**
     * Asks each connected Runner whether the saved sessions of stopped Agents can still be resumed (D-084: identity health).
     * Read-only. A Runner that cannot answer (older version, offline) leaves the previous answers in place; an Agent that
     * is no longer stopped loses its entry.
     */
    async refreshIdentityHealth(engine:SyncEngine):Promise<void> {
        const stopped=this.store.native.listStoppedIdentities(),groups=new Map<string,typeof stopped>()
        for(const item of stopped) {
            const machine=engine.getMachine(item.machineId)
            if(!machine?.active||machine.namespace!==item.namespace)continue
            const key=`${item.namespace}\0${item.machineId}`
            groups.set(key,[...(groups.get(key)??[]),item])
        }
        for(const group of groups.values()) for(let i=0;i<group.length;i+=100) {
            const batch=group.slice(i,i+100)
            try {
                const answer=await engine.nativeRoomDiagnostics({namespace:batch[0].namespace,machineId:batch[0].machineId,
                    identities:batch.map(({provider,workspace,nativeSessionId,providerStoreFingerprint})=>({provider,workspace,nativeSessionId,providerStoreFingerprint}))})
                const health=new Map(answer.identities.map(item=>[item.nativeSessionId,item.health]))
                for(const item of batch) {
                    const value=health.get(item.nativeSessionId)
                    if(value)this.store.native.setIdentityHealth(item.memberId,{health:value,nativeSessionId:item.nativeSessionId,at:this.now()})
                }
            } catch { break }
        }
        const still=new Set(stopped.map(item=>item.memberId))
        for(const member of this.store.native.identityHealthMembers())if(!still.has(member))this.store.native.setIdentityHealth(member,null)
    }

    async settleUnknownStarts(engine:SyncEngine):Promise<void> {
        const open=this.store.native.listUnknownAttempts()
        const live=new Set(open.map(({reservation})=>`${reservation.roomId}:${reservation.commandId}`))
        for(const key of this.recheck.keys())if(!live.has(key))this.recheck.delete(key)
        for(const {namespace,reservation} of open) {
            const machine=engine.getMachine(reservation.dispatchMachineId!)
            if(!machine?.active||machine.namespace!==namespace)continue
            const key=`${reservation.roomId}:${reservation.commandId}`,seen=machine.runnerState?.startedAt??machine.runnerState?.pid??0,now=this.now()
            const plan=this.recheck.get(key)
            if(plan&&plan.nextAt>now&&plan.machineSeen===seen)continue
            const tries=plan&&plan.machineSeen===seen?plan.tries+1:0
            this.recheck.set(key,{tries,machineSeen:seen,nextAt:now+Math.min(30*60_000,30_000*2**tries)})
            try {
                const result=await inspectReservedNativeTaskThroughRpc(this.store.native,namespace,reservation.roomId,reservation.commandId,engine)
                if(result.state==='active')await enrollReservedNativeTaskThroughRpc(this.store,namespace,reservation.roomId,reservation.commandId,engine)
                if(result.state!=='unknown_attempt')console.log('[native-settle]',JSON.stringify({roomId:reservation.roomId,memberId:reservation.memberId,commandId:reservation.commandId,state:result.state}))
            } catch(error) {
                console.warn('[native-settle]',JSON.stringify({roomId:reservation.roomId,memberId:reservation.memberId,commandId:reservation.commandId,
                    message:error instanceof Error?error.message:String(error)}))
            }
        }
    }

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
                    const nextBoot=machine?.metadata?.nativeBootId
                    if(!session||session.active||!machine?.active||machine.namespace!==room.namespace||typeof nextBoot!=='string'||!hasStableNativeBootChange(session.metadata?.nativeBootId,nextBoot))continue
                    let reservation
                    try {reservation=this.store.native.reserveBootRecovery(room.namespace,room.roomId,member.id,member.controlEpoch,nextBoot).reservation}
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
