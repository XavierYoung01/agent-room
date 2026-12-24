import { afterEach, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { RoomLaunchLedger, type RoomLaunchRequest } from './roomLaunchLedger'
import { inspectInitialRoomLaunch } from './initialRoomLaunch'
import { dispatchNativeRoomTask } from './roomNativeTask'
const roots:string[]=[]
afterEach(()=>{for(const root of roots.splice(0))rmSync(root,{recursive:true,force:true})})
function fixture(){
    const root=mkdtempSync(join(tmpdir(),'initial-launch-'));roots.push(root)
    const request:RoomLaunchRequest={namespace:'test',roomId:crypto.randomUUID(),commandId:crypto.randomUUID(),memberId:crypto.randomUUID(),launchNonce:crypto.randomUUID(),provider:'pi',workspace:root,machineId:'runner',runnerGeneration:'generation'}
    const path=join(root,'private/launch.db'),ledger=RoomLaunchLedger.open(path)
    return{root,path,ledger,request}
}
it('requires an explicit recorded exit plus no remaining process group; survives Runner reopen',async()=>{
    const f=fixture()
    await f.ledger.runOnce(f.request,async()=>{f.ledger.recordInitialFailure(f.request,'verified_exit',777);throw Error('confirmed child exit')})
    expect(await inspectInitialRoomLaunch(f.ledger,f.request,async()=>false)).toBeNull()
    f.ledger.close();const reopened=RoomLaunchLedger.open(f.path)
    expect(await inspectInitialRoomLaunch(reopened,f.request,async()=>true)).toMatchObject({state:'initial_failed',proof:{pid:777,reason:'verified_exit'}})
    expect(await reopened.runOnce(f.request,async()=>{throw Error('never replay')})).toMatchObject({state:'unknown_attempt'})
    await expect(inspectInitialRoomLaunch(reopened,{...f.request,memberId:crypto.randomUUID()},async()=>true)).rejects.toThrow('changed')
    reopened.close()
})
it('never turns an arbitrary error/absent process into a failure proof; discard fails closed',async()=>{
    const f=fixture();await f.ledger.runOnce(f.request,async()=>{throw Error('unknown transport')})
    expect(await inspectInitialRoomLaunch(f.ledger,f.request,async()=>true)).toBeNull()
    await expect(inspectInitialRoomLaunch(f.ledger,{...f.request,discardSetup:true},async()=>true)).rejects.toThrow('not been confirmed')
    f.ledger.close()
})
it('removes only the private key file after proof and keeps the launch fence and journal',async()=>{
    const f=fixture();await f.ledger.runOnce(f.request,async()=>{f.ledger.recordInitialFailure(f.request,'not_started');throw Error('preflight')})
    writeFileSync(join(f.root,'connection.json'),'fixture-key');writeFileSync(join(f.root,'history.jsonl'),'retained')
    await inspectInitialRoomLaunch(f.ledger,{...f.request,discardSetup:true},async()=>true,()=>f.root)
    expect(existsSync(join(f.root,'connection.json'))).toBe(false);expect(existsSync(join(f.root,'history.jsonl'))).toBe(true)
    expect(f.ledger.get(f.request.roomId,f.request.commandId)?.state).toBe('unknown_attempt');f.ledger.close()
})
it('records a pre-spawn rejection but not a generic spawn error as safe to retry',async()=>{
    const f=fixture();const request={...f.request,provider:'codex' as const};let spawned=0
    await dispatchNativeRoomTask(f.ledger,request,async()=>false,async()=>{spawned++;return{type:'error',errorMessage:'unknown'}})
    expect(spawned).toBe(0);expect(await inspectInitialRoomLaunch(f.ledger,request)).toMatchObject({state:'initial_failed',proof:{reason:'not_started'}});f.ledger.close()
})
