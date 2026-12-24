import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'

const h=vi.hoisted(()=>({dir:'',metadata:{} as any,commands:[] as any[],onEvent:null as any,onError:null as any,
    reports:[] as any[],pendingMetadata:[] as Array<(value:any)=>any>,cleanup:0,handlers:new Map<string,any>(),flush:vi.fn(async()=>true)}))
vi.mock('@/agent/sessionFactory',()=>({bootstrapSession:vi.fn(async()=>({api:{},session:client})),bootstrapExistingSession:vi.fn(async()=>({api:{},session:client}))}))
vi.mock('@/runner/controlClient',()=>({notifyRunnerSessionStarted:vi.fn(async(...args:any[])=>{h.reports.push(args);return {}})}))
vi.mock('./roomProfile',()=>({loadPiRoomProfile:async()=>({dir:h.dir,fingerprint:'a'.repeat(64),connection:{model:'fixture-qwen',apiKey:'fixture-key'}}),
    findPiRoomSession:async()=>'/private/saved.jsonl',writePrivateJson:vi.fn(async()=>{})}))
vi.mock('@/codex/utils/buildHapiMcpBridge',()=>({buildHapiMcpBridge:async()=>({server:{stop:vi.fn()},mcpServers:{hapi:{command:'fixture-cli',args:['mcp']}}})}))
vi.mock('@/agent/runnerLifecycle',()=>({setControlledByUser:vi.fn(),createModeChangeHandler:()=>vi.fn(),createRunnerLifecycle:()=>({
    cleanupAndExit:async()=>{h.cleanup++},registerProcessHandlers:vi.fn(),markCrash:vi.fn(),setExitCode:vi.fn(),setArchiveReason:vi.fn(),setSessionEndReason:vi.fn(),hasExplicitSessionEndReason:()=>false})}))
vi.mock('@/claude/registerKillSessionHandler',()=>({registerKillSessionHandler:vi.fn()}))
vi.mock('@/agent/localHandoff',()=>({registerLocalHandoffHandler:vi.fn()}))
vi.mock('./piTransport',()=>({PiTransport:class{
    constructor(public options:any){expect(options.args).not.toContain('fixture-key');expect(options.env.AGENT_ROOM_PI_API_KEY).toBe('fixture-key')}
    onError(fn:any){h.onError=fn}onClose(){}onEvent(fn:any){h.onEvent=fn}start(){}kill(){}
    send(command:any){h.commands.push(command);queueMicrotask(()=>{
        const data=command.type==='get_state'?{sessionId:'97cf69bb-bacb-46dd-a7f9-62c23ae74360',sessionFile:'/private/saved.jsonl',sessionName:'Agent',model:{id:'fixture-qwen',provider:'agent-room'},isStreaming:false}:
            command.type==='get_entries'?{entries:[],leafId:null}:command.type==='get_available_models'?{models:[]}:{}
        h.onEvent?.({type:'response',id:command.id,command:command.type,success:true,data})
    })}
}}))
const client:any={sessionId:'fixture-hapi',nativeRoomEnrollment:{},roomMessageReads:{observePi:vi.fn(),notePrompt:vi.fn()},
    keepAlive:vi.fn(),onUserMessage:vi.fn(),onCancelQueuedMessage:vi.fn(),emitMessagesConsumed:vi.fn(),sendSessionEvent:vi.fn(),sendAgentMessage:vi.fn(),
    updateAgentState:vi.fn(),emitSessionReady:vi.fn(),getMetadata:()=>h.metadata,updateMetadata:(fn:any)=>h.pendingMetadata.push(fn),flushMetadata:async()=>{const ok=await h.flush();if(ok)for(const fn of h.pendingMetadata.splice(0))h.metadata=fn(h.metadata);return ok},
    rpcHandlerManager:{registerHandler:(name:string,fn:any)=>h.handlers.set(name,fn)}}
import { runPi } from './runPi'
import { bootstrapSession } from '@/agent/sessionFactory'

beforeEach(()=>{
    h.dir=mkdtempSync('/tmp/pi-room-startup-');h.metadata={};h.commands=[];h.reports=[];h.pendingMetadata=[];h.cleanup=0;h.handlers.clear();h.flush.mockResolvedValue(true)
    vi.stubEnv('HAPI_NATIVE_ROOM_BINDING',JSON.stringify({namespace:'test',roomId:crypto.randomUUID(),commandId:crypto.randomUUID(),memberId:crypto.randomUUID(),launchNonce:crypto.randomUUID(),provider:'pi',workspace:'/private',machineId:'runner',runnerGeneration:'r1'}))
})
afterEach(()=>{vi.unstubAllEnvs();rmSync(h.dir,{recursive:true,force:true})})
it('reports to Runner only after Pi confirms its native ID/model and Hub acknowledges metadata, never probes a new identity',async()=>{
    let release!:(value:boolean)=>void;h.flush.mockReturnValue(new Promise(resolve=>{release=resolve}))
    const running=runPi({workingDirectory:'/private',startedBy:'runner'})
    await vi.waitFor(()=>expect(h.flush).toHaveBeenCalled())
    expect(bootstrapSession).toHaveBeenCalledWith(expect.objectContaining({reportStarted:false}))
    expect(h.reports).toHaveLength(0)
    release(true)
    await vi.waitFor(()=>expect(h.reports).toHaveLength(1))
    expect(h.reports[0][1]).toMatchObject({piSessionId:'97cf69bb-bacb-46dd-a7f9-62c23ae74360',piStoreFingerprint:'a'.repeat(64),piNativeIdentitySource:'rpc-get-state'})
    expect(h.commands.some(c=>['new_session','fork','switch_session','get_fork_messages'].includes(c.type))).toBe(false)
    expect(h.commands.some(c=>c.type==='set_session_name')).toBe(true)
    await expect(h.handlers.get('fork-conversation')({})).rejects.toThrow('fixed')
    h.onError(Error('finish isolated fixture'));await running
})
it('does not attest a launch when Hub did not acknowledge the native identity',async()=>{
    h.flush.mockResolvedValue(false)
    await runPi({workingDirectory:'/private',startedBy:'runner'})
    expect(h.reports).toHaveLength(0);expect(h.cleanup).toBeGreaterThan(0)
})
