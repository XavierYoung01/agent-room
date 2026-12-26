import { createHash } from 'node:crypto'
import { isObject, type Session } from '@hapi/protocol'
import { decideRoomCompaction } from '@hapi/protocol/roomAgentPolicy'
import type { RoomStore } from './store'
import type { SyncEngine } from '../sync/syncEngine'

const CONTINUE = 'Continue the unfinished task from your checkpoint and verify the remaining work.'

function commandId(parts: unknown[]): string {
    const h = createHash('sha256').update(JSON.stringify(parts)).digest('hex')
    return `${h.slice(0,8)}-${h.slice(8,12)}-4${h.slice(13,16)}-b${h.slice(17,20)}-${h.slice(20,32)}`
}

/** The continuation and a user Stop contend for the same durable input ID. */
export function continuationInput(session: Session) {
    const work = session.metadata?.nativeRoomWork
    const codexWork = work && work.nativeSessionId === session.metadata?.codexSessionId ? work : undefined
    const version = codexWork?.updatedAt ?? session.todosUpdatedAt
    const unfinished = codexWork?.unfinished ?? session.todos?.some(todo => todo.status === 'in_progress')
    if (!version || !unfinished) return null
    return { version, id: commandId(['context-continuation', session.id, version]), text: CONTINUE }
}

function latestUserInput(engine: SyncEngine, sessionId: string) {
    return engine.getMessagesPage(sessionId, { limit: 100 }).messages
        .filter(message => isObject(message.content) && message.content.role === 'user')
        .at(-1)
}

/** Durable at-most-once compaction request per native measurement and owner policy.
 * A missing reply remains unknown. The next native measurement, not a timer, permits a new decision. */
export class NativeRoomContextScheduler {
    private running:Promise<void>|null=null
    private wakeScheduled = false
    constructor(private readonly store:RoomStore,private readonly getEngine:()=>SyncEngine|null) {}

    wake(): void {
        if (this.wakeScheduled) return
        this.wakeScheduled = true
        const timer = setTimeout(async () => {
            try { await this.running } catch { /* the scheduled pass rechecks */ }
            this.wakeScheduled = false
            void this.sweep().catch(error => console.error('[native-context]', error.message))
        }, 100)
        timer.unref()
    }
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
                if(!profile||profile.archivedAt!=null||!member.sessionId)continue
                const session=engine.getSessionByNamespace(member.sessionId,context.namespace)
                const usage=session?.metadata?.nativeRoomContext?{...session.metadata.nativeRoomContext}:null
                const r=this.store.native.listReservations(context.namespace,context.roomId).find(r=>r.memberId===member.id&&r.state==='active')
                if (!r || !session?.active || session.thinking || session.backgroundTaskCount ||
                    engine.hasUninvokedMessages(member.sessionId) || !['claude','codex','pi'].includes(r.provider)) continue
                const tracksReceipt = (session.metadata?.nativeRoomProtocolVersion ?? 0) >= 7
                if (!tracksReceipt && profile.contextPolicy.mode === 'off') continue
                const lastInput = tracksReceipt ? latestUserInput(engine, member.sessionId) : undefined
                const lastMeta = isObject(lastInput?.content) && isObject(lastInput.content.meta) ? lastInput.content.meta : null
                const receipt = session.metadata?.nativeRoomCompaction
                const lastAutomatic = lastMeta?.nativeRoomMaintenance === 'auto-compact' && !!lastInput?.localId
                const tracked = lastAutomatic || lastMeta?.nativeRoomMaintenance === 'manual-compact'
                const matchingReceipt = tracked && receipt?.localId === lastInput?.localId &&
                    receipt?.nativeSessionId === r.nativeSessionKey ? receipt : null
                if (tracked && (!matchingReceipt || matchingReceipt.state === 'running')) continue
                const work = tracksReceipt ? continuationInput(session) : null
                const resume = matchingReceipt?.state === 'completed' && work &&
                    (!lastAutomatic || profile.contextPolicy.mode === 'automatic') &&
                    lastMeta?.resumeTodoVersion === work.version &&
                    !this.store.native.hasOwnerInput(context.roomId, work.id) &&
                    !snapshot.pendingDeliveries.some(d => d.memberId === member.id)
                    ? work : null
                if (!resume && (!usage || usage.nativeSessionId !== r.nativeSessionKey ||
                    (matchingReceipt && usage.observedAt <= matchingReceipt.observedAt))) continue
                const decision=resume ? null :decideRoomCompaction(profile.contextPolicy,{lifecycle:profile.lifecycle,sessionId:member.sessionId,
                    contextUsedTokens:usage!.usedTokens,contextWindowTokens:usage!.windowTokens,source:'native',observedAt:usage!.observedAt,
                    nativeCompactionSupported:true,turnState:session?.active?(session.thinking?'running':'idle'):'unknown',
                    pendingNativeRequests:Object.keys(session?.agentState?.requests??{}).length,
                    unsettledDeliveries:snapshot.pendingDeliveries.filter(d=>d.memberId===member.id&&['sending','unknown'].includes(d.state)).length},Date.now())
                if (!resume && decision?.action !== 'compact') continue
                const id = resume?.id ?? commandId([context.roomId, member.id, member.controlEpoch, profile.revision, usage!.measurementId])
                const text = resume?.text ?? '/compact'
                if (this.store.native.hasOwnerInput(context.roomId, id)) continue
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
                        !freshSession?.active||freshSession.thinking||freshSession.backgroundTaskCount||Object.keys(freshSession.agentState?.requests??{}).length||
                        engine.hasUninvokedMessages(member.sessionId)||
                        freshSnapshot.room.lifecycleState!=='active'||freshSnapshot.pendingDeliveries.some(d=>
                            d.memberId===member.id&&['sending','unknown'].includes(d.state)))continue
                    if (resume) {
                        if (lastMeta?.nativeRoomCredentialId !== credentialId ||
                            latestUserInput(engine, member.sessionId)?.id !== lastInput?.id ||
                            freshSession.metadata?.nativeRoomCompaction?.localId !== matchingReceipt?.localId ||
                            freshSession.metadata?.nativeRoomCompaction?.state !== 'completed' ||
                            continuationInput(freshSession)?.version !== resume.version ||
                            freshSnapshot.pendingDeliveries.some(d => d.memberId === member.id)) continue
                    } else if (freshSession.metadata?.nativeRoomContext?.measurementId !== usage!.measurementId ||
                        freshSession.metadata?.nativeRoomContext?.nativeSessionId !== usage!.nativeSessionId ||
                        Date.now() - usage!.observedAt > 120_000) continue
                    const reserved=this.store.native.reserveOwnerInput(context.roomId,id,member.id,member.controlEpoch,text)
                    if(!reserved.inserted)continue
                    await engine.sendMessage(member.sessionId,{text,localId:id,sentFrom:'webapp',deliveryMode:'queue',nativeRoomCredentialId:credentialId,
                        nativeRoomMaintenance: resume ? 'continue' : 'auto-compact',
                        ...(!resume && work && continuationInput(freshSession)?.version === work.version ? { resumeTodoVersion: work.version } : {})})
                    this.store.native.acceptOwnerInput(context.roomId,id)
                } catch { /* Inspectable native input remains unknown; no retry or new session. */ }
            }
        }
    }
}
