import { createHash } from 'node:crypto'
import { decideRoomCompaction } from '@hapi/protocol/roomAgentPolicy'
import type { RoomStore } from './store'
import type { SyncEngine } from '../sync/syncEngine'

/** Durable at-most-once compaction request per native measurement and owner policy.
 * A missing reply remains unknown. The next native measurement, not a timer, permits a new decision. */
export class NativeRoomContextScheduler {
    private running=false
    constructor(private readonly store:RoomStore,private readonly getEngine:()=>SyncEngine|null) {}
    async sweep():Promise<void> {
        if(this.running)return
        this.running=true
        try {
            const engine=this.getEngine();if(!engine)return
            for(const context of this.store.listManagerRooms()) {
                const snapshot=this.store.getSnapshot(context.namespace,context.roomId)
                if(snapshot.room.lifecycleState!=='active')continue
                for(const member of snapshot.members) {
                    const profile=this.store.native.getAgentProfile(context.namespace,context.roomId,member.id)
                    if(!profile||profile.lifecycle!=='permanent'||profile.contextPolicy.mode==='off'||member.automationHeld||!member.sessionId)continue
                    const session=engine.getSessionByNamespace(member.sessionId,context.namespace),usage=session?.metadata?.nativeRoomContext
                    const r=this.store.native.listReservations(context.namespace,context.roomId).find(r=>r.memberId===member.id&&r.state==='active')
                    if(!r||usage?.nativeSessionId!==r.nativeSessionKey)continue
                    const decision=decideRoomCompaction(profile.contextPolicy,{lifecycle:profile.lifecycle,sessionId:member.sessionId,
                        contextUsedTokens:usage.usedTokens,contextWindowTokens:usage.windowTokens,source:'native',observedAt:usage.observedAt,
                        nativeCompactionSupported:true,turnState:session?.active?(session.thinking?'running':'idle'):'unknown',
                        pendingNativeRequests:Object.keys(session?.agentState?.requests??{}).length,
                        unsettledDeliveries:snapshot.pendingDeliveries.filter(d=>d.memberId===member.id&&['pending','sending'].includes(d.state)).length},Date.now())
                    if(decision.action!=='compact')continue
                    const h=createHash('sha256').update(JSON.stringify([context.roomId,member.id,member.controlEpoch,profile.revision,usage.measurementId])).digest('hex')
                    const commandId=`${h.slice(0,8)}-${h.slice(8,12)}-4${h.slice(13,16)}-b${h.slice(17,20)}-${h.slice(20,32)}`
                    try {
                        const target=this.store.nativeOwnerSession(context.namespace,context.roomId,snapshot.room.ownerUserId,member.id,member.controlEpoch)
                        if(target.member.automationHeld)continue
                        const {credentialId}=target
                        await engine.inspectNativeRoomEnrollment({binding:{namespace:context.namespace,roomId:r.roomId,commandId:r.commandId,memberId:r.memberId,launchNonce:r.launchNonce,provider:r.provider,workspace:r.workspace,machineId:r.machineId!,runnerGeneration:r.runnerGeneration!,...(r.resume?{resume:r.resume}:{})},hapiSessionId:r.hapiSessionId!,nativeSessionKey:r.nativeSessionKey!,providerStoreFingerprint:r.providerStoreFingerprint!,credentialId})
                        const current=this.store.nativeOwnerSession(context.namespace,context.roomId,snapshot.room.ownerUserId,member.id,member.controlEpoch)
                        if(current.member.automationHeld||engine.getSession(member.sessionId)?.thinking)continue
                        const reserved=this.store.native.reserveOwnerInput(context.roomId,commandId,member.id,member.controlEpoch,'/compact')
                        if(!reserved.inserted)continue
                        await engine.sendMessage(member.sessionId,{text:'/compact',localId:commandId,sentFrom:'webapp',deliveryMode:'queue',nativeRoomCredentialId:credentialId})
                        this.store.native.acceptOwnerInput(context.roomId,commandId)
                    } catch { /* Inspectable native input remains unknown; no retry or new session. */ }
                }
            }
        } finally {this.running=false}
    }
}
