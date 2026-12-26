import type { RoomEvent } from '@hapi/protocol/rooms'
import type { RoomStore } from './store'
import type { SyncEngine } from '../sync/syncEngine'
import type { z } from 'zod'
import type { AgentLifecycleActionSchema } from './agentLifecycle'
import { RoomAuthorizationError, RoomConflictError, RoomNotFoundError, RoomValidationError } from './errors'
import { roomMemberHandle } from './mentions'
import { stopNativeMember, deleteInitialAgentSetup } from './nativeMemberAction'
import { resumeNativeAgent } from './nativeResume'
import { settleMemberAttempts } from './nativeTaskLaunch'
import { providerResourceStatus } from './providerResource'

type ManagerActionResult={namespace:string;event?:RoomEvent|null;inserted:boolean;[key:string]:unknown}
type ManagerActionInput=z.infer<typeof AgentLifecycleActionSchema>&{commandId:string}

/** A caller that keeps failing is not helped by more attempts; the owner is (D-080). */
const RESUME_FAILURE_WINDOW_MS=10*60_000
const RESUME_FAILURE_LIMIT=3

/**
 * The Manager starts the stopped process of a delegated Agent as the same session (T-190, D-080). The owner's
 * guards all still apply inside `resumeNativeAgent`; here the Manager's own fence is added: its control lease,
 * the delegation switch, provider and workspace limits and the provider quota, as for creating an Agent.
 */
async function resumeDelegatedAgent(store:RoomStore,engine:SyncEngine|null|undefined,input:ManagerActionInput,
    target:ReturnType<RoomStore['reserveManagerAgentAction']>,authorize:()=>void):Promise<ManagerActionResult> {
    const {context,owner,reservation:r,member,removed}=target
    if(removed||!member)throw new RoomConflictError('Agent is not a current Room member')
    const handle=roomMemberHandle(member)
    const base={namespace:context.namespace,memberId:member.id,handle,inserted:false}
    if(store.native.getAgentProfile(context.namespace,context.roomId,member.id)?.archivedAt)
        throw new RoomConflictError('Restore the archived Agent before resuming it (room_agent action restore)')
    if(member.state==='ready')return {...base,resumed:true,alreadyRunning:true,state:member.state}
    if(member.state!=='offline')throw new RoomConflictError(`Agent is ${member.state}, not stopped; inspect room_status before resuming`)
    if(store.native.failedResumeAttemptsSince(context.roomId,member.id,Date.now()-RESUME_FAILURE_WINDOW_MS,input.commandId)>=RESUME_FAILURE_LIMIT)
        throw new RoomConflictError(`Resume of this Agent failed ${RESUME_FAILURE_LIMIT} times in the last 10 minutes; report it to the owner instead of retrying`)
    store.native.assertManagerMayResume(context.namespace,context.roomId,context.credentialId,
        {provider:r.provider,workspace:r.workspace},providerResourceStatus(store,context.namespace,context.roomId,r.provider))
    if(!engine)throw new RoomConflictError('Native Runner unavailable')
    try {
        const outcome=await resumeNativeAgent(store,engine,{namespace:context.namespace,roomId:context.roomId,ownerUserId:owner,
            memberId:member.id,commandId:input.commandId,expectedControlEpoch:target.epoch,authorizeStart:authorize})
        const result={...base,resumed:true,state:outcome.member.state,controlEpoch:outcome.member.controlEpoch,
            ...(outcome.adoptedCommandId?{adoptedCommandId:outcome.adoptedCommandId}:{})}
        store.finishManagerAgentAction(context.namespace,context.roomId,input.commandId,result)
        return result
    } catch(error) {
        // Refusals (identity, policy, conflicts) are errors; a Runner that could not start the process is an outcome the Manager can act on.
        if(error instanceof RoomConflictError&&(error.current as {inspectionRequired?:boolean}|undefined)?.inspectionRequired)
            throw new RoomConflictError(`${error.message} The Runner could not settle it just now: call resume again in a minute, and report to the owner if it keeps failing.`,error.current)
        // The Runner proved the start failed and nothing runs: an outcome with a reason, already settled (D-084 I2).
        if(error instanceof RoomConflictError&&(error.current as {launchFailed?:boolean}|undefined)?.launchFailed)
        {
            const why=(error.current as {reason?:{code:string;kind:string;message:string}}).reason
            return {...base,resumed:false,state:'not_started',settled:true,reason:error.message,
                ...(why?{reasonCode:why.code,reasonKind:why.kind,runnerMessage:why.message}:{}),
                next:why?.kind==='transient'
                    ? 'The Agent stays stopped and the attempt is closed. This cause usually clears by itself: call resume once more with a NEW commandId after a minute, and report to the owner if it fails again.'
                    : why?.code==='session_lost'
                        ? 'The Agent stays stopped and cannot be resumed: its saved session no longer exists. Do not retry. Tell the owner; the Agent can only be deleted, and a new Agent created for the work.'
                        : 'The Agent stays stopped and the attempt is closed. The same start is likely to fail again until its cause is fixed: report the reason to the owner rather than retrying.'}
        }
        if(error instanceof RoomConflictError||error instanceof RoomAuthorizationError||error instanceof RoomNotFoundError||error instanceof RoomValidationError)throw error
        return {...base,resumed:false,state:'not_started',reason:error instanceof Error?error.message:String(error),
            next:'The attempt is recorded and the Agent stays stopped. Calling resume again with a NEW commandId first checks it with the Runner; after repeated failures report to the owner.'}
    }
}

export async function managerAgentAction(store:RoomStore,engine:SyncEngine|null|undefined,credential:string,
    input:ManagerActionInput):Promise<ManagerActionResult> {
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
    if(input.action==='resume')return resumeDelegatedAgent(store,engine,input,target,authorize)
    // Only a start that never bound a session is a setup draft; a failed or open resume belongs to its member (D-084).
    if(!r.resume&&!r.hapiSessionId&&!r.nativeSessionKey) {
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
        await settleMemberAttempts(store.native,context.namespace,context.roomId,member.id,engine)
        authorize()
        result=input.action==='delete'
            ? store.native.removeStoppedAgent(context.namespace,context.roomId,owner,member.id,input.commandId,epoch)
            : store.native.archiveStoppedAgent(context.namespace,context.roomId,owner,member.id,input.commandId,epoch)
    } else result=await stopNativeMember(store.native,engine,context.namespace,context.roomId,owner,member.id,
        {commandId:input.commandId,expectedControlEpoch:epoch,action},authorize)
    if('state' in result&&result.state==='stopped'&&'action' in result&&result.action!==action) {
        authorize()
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
