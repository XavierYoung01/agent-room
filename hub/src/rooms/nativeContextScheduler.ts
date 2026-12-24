import { createHash } from 'node:crypto'
import { decideRoomCompaction } from '@hapi/protocol/roomAgentPolicy'
import type { RoomStore } from './store'
import type { SyncEngine } from '../sync/syncEngine'

/** Durable at-most-once compaction request per native measurement and owner policy.
 * A missing reply remains unknown. The next native measurement, not a timer, permits a new decision. */
export class NativeRoomContextScheduler {
    private running:Promise<void>|null=null
    constructor(private readonly store:RoomStore,private readonly getEngine:()=>SyncEngine|null) {}
    async sweep():Promise<void> {
        // A delivery preflight must await an existing sweep, not overtake it.
        if(this.running)return this.running
        this.running=this.run().finally(()=>{this.running=null})
        return this.running
    }
    private async run():Promise<void> {
        const engine=this.getEngine();if(!engine)return
        for(const context of this.store.listManagerRooms()) {
            const snapshot=this.store.getSnapshot(context.namespace,context.roomId)
            if(snapshot.room.lifecycleState!=='active')continue
            for(const member of snapshot.members) {
                const profile=this.store.native.getAgentProfile(context.namespace,context.roomId,member.id)
                if(!profile||profile.archivedAt!=null||profile.contextPolicy.mode==='off'||!member.sessionId)continue
                const session=engine.getSessionByNamespace(member.sessionId,context.namespace)
                const usage=session?.metadata?.nativeRoomContext?{...session.metadata.nativeRoomContext}:null
                const r=this.store.native.listReservations(context.namespace,context.roomId).find(r=>r.memberId===member.id&&r.state==='active')
                if(!r||usage?.nativeSessionId!==r.nativeSessionKey||engine.hasUninvokedMessages(member.sessionId))continue
                const decision=decideRoomCompaction(profile.contextPolicy,{lifecycle:profile.lifecycle,sessionId:member.sessionId,
                    contextUsedTokens:usage.usedTokens,contextWindowTokens:usage.windowTokens,source:'native',observedAt:usage.observedAt,
                    nativeCompactionSupported:true,turnState:session?.active?(session.thinking?'running':'idle'):'unknown',
                    pendingNativeRequests:Object.keys(session?.agentState?.requests??{}).length,
                    unsettledDeliveries:snapshot.pendingDeliveries.filter(d=>d.memberId===member.id&&['sending','unknown'].includes(d.state)).length},Date.now())
                if(decision.action!=='compact')continue
                const h=createHash('sha256').update(JSON.stringify([context.roomId,member.id,member.controlEpoch,profile.revision,usage.measurementId])).digest('hex')
                const commandId=`${h.slice(0,8)}-${h.slice(8,12)}-4${h.slice(13,16)}-b${h.slice(17,20)}-${h.slice(20,32)}`
                try {
                    const target=this.store.nativeOwnerSession(context.namespace,context.roomId,snapshot.room.ownerUserId,member.id,member.controlEpoch)
                    const {credentialId}=target
                    const ack=await engine.inspectNativeRoomEnrollment({binding:{namespace:context.namespace,roomId:r.roomId,commandId:r.commandId,memberId:r.memberId,launchNonce:r.launchNonce,provider:r.provider,workspace:r.workspace,machineId:r.machineId!,runnerGeneration:r.runnerGeneration!,...(r.resume?{resume:r.resume}:{})},hapiSessionId:r.hapiSessionId!,nativeSessionKey:r.nativeSessionKey!,providerStoreFingerprint:r.providerStoreFingerprint!,credentialId})
                    if(ack.hapiSessionId!==r.hapiSessionId||ack.credentialId!==credentialId||ack.runnerGeneration!==r.runnerGeneration)continue
                    const current=this.store.nativeOwnerSession(context.namespace,context.roomId,snapshot.room.ownerUserId,member.id,member.controlEpoch)
                    const freshProfile=this.store.native.getAgentProfile(context.namespace,context.roomId,member.id)
                    const freshSession=engine.getSession(member.sessionId)
                    const freshSnapshot=this.store.getSnapshot(context.namespace,context.roomId)
                    if(current.credentialId!==credentialId||freshProfile?.revision!==profile.revision||freshProfile.archivedAt!=null||
                        !freshSession?.active||freshSession.thinking||Object.keys(freshSession.agentState?.requests??{}).length||
                        engine.hasUninvokedMessages(member.sessionId)||freshSession.metadata?.nativeRoomContext?.measurementId!==usage.measurementId||
                        freshSession.metadata.nativeRoomContext.nativeSessionId!==usage.nativeSessionId||Date.now()-usage.observedAt>120_000||
                        freshSnapshot.room.lifecycleState!=='active'||freshSnapshot.pendingDeliveries.some(d=>
                            d.memberId===member.id&&['sending','unknown'].includes(d.state)))continue
                    const reserved=this.store.native.reserveOwnerInput(context.roomId,commandId,member.id,member.controlEpoch,'/compact')
                    if(!reserved.inserted)continue
                    await engine.sendMessage(member.sessionId,{text:'/compact',localId:commandId,sentFrom:'webapp',deliveryMode:'queue',nativeRoomCredentialId:credentialId})
                    this.store.native.acceptOwnerInput(context.roomId,commandId)
                } catch { /* Inspectable native input remains unknown; no retry or new session. */ }
            }
        }
    }
}
