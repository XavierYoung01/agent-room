import type { RoomEvent } from '@hapi/protocol/rooms'
import type { RoomStore } from './store'
import type { SyncEngine } from '../sync/syncEngine'
import type { z } from 'zod'
import type { AgentLifecycleActionSchema } from './agentLifecycle'
import { RoomConflictError } from './errors'
import { stopNativeMember, deleteInitialAgentSetup } from './nativeMemberAction'

export async function managerAgentAction(store:RoomStore,engine:SyncEngine|null|undefined,credential:string,
    input:z.infer<typeof AgentLifecycleActionSchema>&{commandId:string}):Promise<{namespace:string;event?:RoomEvent|null;inserted:boolean;[key:string]:unknown}> {
    if(input.action==='restore')return store.restoreTaskAgentForManager(credential,input)
    const target=store.reserveManagerAgentAction(credential,input)
    if(target.result)return {...target.result,inserted:false}
    const {context,owner,reservation:r}=target
    const complete=(result:{namespace:string;inserted:boolean;[key:string]:unknown})=>{store.finishManagerAgentAction(context.namespace,context.roomId,input.commandId,result);return result}
    const authorize=()=>{
        const fresh=store.managedAgentContext(credential,input.agent,input.action==='delete')
        if(fresh.reservation.memberId!==r.memberId||fresh.context.credentialId!==context.credentialId)
            throw new RoomConflictError('Manager or Agent identity changed')
    }
    if(!r.hapiSessionId&&!r.nativeSessionKey) {
        if(input.action!=='delete')throw new RoomConflictError('An unconnected Agent setup can only be checked or deleted')
        const result=await deleteInitialAgentSetup(store.native,engine,context.namespace,context.roomId,owner,r.commandId,authorize)
        return complete({...result,memberId:r.memberId,namespace:context.namespace,inserted:false})
    }
    if(target.removed) {
        if(input.action!=='delete')throw new RoomConflictError('Agent was already removed')
        return complete({deleted:true,memberId:r.memberId,namespace:context.namespace,inserted:false})
    }
    const member=target.member
    if(!member)throw new RoomConflictError('Agent enrollment is not complete; inspect its startup')
    const prior=store.native.memberOperation(context.namespace,context.roomId,input.commandId)
    const epoch=target.epoch
    const action=input.action==='delete'?'remove':'archive'
    if(prior&&(prior.memberId!==member.id||prior.action!==action||prior.controlEpoch!==epoch))
        throw new RoomConflictError('Agent lifecycle operation identity changed')
    // A pending operation set held itself. Otherwise a live private chat is
    // owner control and must never be overridden by the Manager.
    if(!prior&&member.automationHeld&&member.state!=='offline'&&
        !store.native.pendingMemberOperation(context.namespace,context.roomId,member.id))
        throw new RoomConflictError('The owner is using this Agent; release private control before cleanup')
    let result
    if(member.state==='offline'&&!prior) {
        result=input.action==='delete'
            ? store.native.removeStoppedAgent(context.namespace,context.roomId,owner,member.id,input.commandId,epoch)
            : store.native.archiveStoppedAgent(context.namespace,context.roomId,owner,member.id,input.commandId,epoch)
    } else result=await stopNativeMember(store.native,engine,context.namespace,context.roomId,owner,member.id,
        {commandId:input.commandId,expectedControlEpoch:epoch,action},authorize)
    if('state' in result&&result.state==='stopped'&&'action' in result&&result.action!==action) {
        const stopped=store.getSnapshot(context.namespace,context.roomId).members.find(m=>m.id===member.id)
        if(!stopped)throw new RoomConflictError('Agent changed after the existing stop')
        result=input.action==='delete'
            ? store.native.removeStoppedAgent(context.namespace,context.roomId,owner,member.id,input.commandId,stopped.controlEpoch)
            : store.native.archiveStoppedAgent(context.namespace,context.roomId,owner,member.id,input.commandId,stopped.controlEpoch)
    }
    const event=store.nativeAgentActionEvent(context.namespace,context.roomId,input.commandId)
    const fresh=store.getSnapshot(context.namespace,context.roomId)
    const changed=input.action==='delete'?fresh.historicalMembers?.some(m=>m.id===member.id):fresh.members.some(m=>m.id===member.id&&m.state==='offline'&&m.archivedAt)
    const response={...result,memberId:member.id,namespace:context.namespace,
        ...(input.action==='delete'?{deleted:Boolean(changed)}:{archived:Boolean(changed)}),event,inserted:Boolean(event)}
    return changed?complete(response):response
}
