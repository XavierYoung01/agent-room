import { afterEach, expect, it } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RoomLaunchLedger, type RoomLaunchRequest } from './roomLaunchLedger'
import { dispatchNativeRoomTask } from './roomNativeTask'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
function fixture() {
    const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'native-room-task-')))
    roots.push(workspace)
    const ledger = RoomLaunchLedger.open(join(workspace, 'private', 'launches.db'))
    const request: RoomLaunchRequest = { namespace: 'test', roomId: randomUUID(),
        commandId: randomUUID(), memberId: randomUUID(), launchNonce: randomUUID(),
        provider: 'codex', workspace, machineId: 'machine-1', runnerGeneration: randomUUID() }
    return { workspace, ledger, request }
}
const nativeSessionId = randomUUID(), providerStoreFingerprint = 'a'.repeat(64)

it('launches one exact native Codex session with Runner workspace rechecks', async () => {
    const f = fixture()
    let calls = 0
    const spawn = async (options: { directory: string; validateDirectory?: (path: string) => Promise<boolean> }) => {
        calls++
        expect(options.directory).toBe(f.workspace)
        expect(await options.validateDirectory?.(f.workspace)).toBe(true)
        return { type: 'success' as const, sessionId: 'hapi-1', nativeSessionId, providerStoreFingerprint }
    }
    const first = await dispatchNativeRoomTask(f.ledger, f.request, async () => true, spawn)
    expect(first.state).toBe('bound')
    if (first.state === 'bound') expect(first.receipt).toMatchObject({
        roomId: f.request.roomId, launchNonce: f.request.launchNonce,
        nativeSessionKey: nativeSessionId, providerStoreFingerprint })
    expect(await dispatchNativeRoomTask(f.ledger, f.request, async () => false,
        async () => { calls++; throw Error('second process') })).toEqual(first)
    expect(calls).toBe(1)
    f.ledger.close()
})

it('does not start a process outside roots or after an identity-less ACK', async () => {
    const f = fixture()
    let calls = 0
    expect((await dispatchNativeRoomTask(f.ledger, f.request, async () => false,
        async () => { calls++; throw Error('must not spawn') })).state).toBe('unknown_attempt')
    expect(calls).toBe(0)
    f.ledger.close()
    const other = fixture()
    expect((await dispatchNativeRoomTask(other.ledger, other.request, async () => true,
        async () => { calls++; return { type: 'success' as const, sessionId: 'hapi-without-native' } })).state)
        .toBe('unknown_attempt')
    other.ledger.close()
})

it('binds Claude only after an exact SDK SessionStart receipt', async () => {
    const f = fixture()
    const request = { ...f.request, provider: 'claude' as const }
    const result = await dispatchNativeRoomTask(f.ledger, request, async () => true,
        async options => {
            expect(options.agent).toBe('claude')
            return { type: 'success', sessionId: 'claude-hapi', nativeSessionId, providerStoreFingerprint }
        })
    expect(result.state).toBe('bound')
    if (result.state === 'bound') expect(result.receipt.provider).toBe('claude')
    f.ledger.close()
})


it('resumes only the selected native identity and never substitutes a new conversation', async () => {
    const f = fixture()
    await f.ledger.runOnce({...f.request,commandId:randomUUID(),launchNonce:randomUUID()},async()=>({hapiSessionId:'hapi-resume',nativeSessionId,providerStoreFingerprint,machineId:f.request.machineId,runnerGeneration:f.request.runnerGeneration}))
    const request = { ...f.request, resume: { nativeSessionId, providerStoreFingerprint } }
    let verified = 0, launched = 0
    const result = await dispatchNativeRoomTask(f.ledger, request, async () => true, async options => {
        launched++
        expect(options.resumeSessionId).toBe(nativeSessionId)
        expect(options.existingSessionId).toBe('hapi-resume')
        expect(options.nativeRoomTask?.resume).toEqual(request.resume)
        return { type:'success', sessionId:'hapi-resume', nativeSessionId, providerStoreFingerprint }
    }, async (provider, path, selected) => {
        verified++
        expect(provider).toBe('codex'); expect(path).toBe(f.workspace); expect(selected).toEqual(request.resume)
    })
    expect(result.state).toBe('bound')
    expect((await dispatchNativeRoomTask(f.ledger, JSON.parse(JSON.stringify(request)), async () => true,
        async () => { launched++; throw Error('duplicate') })).state).toBe('bound')
    expect(verified).toBe(1); expect(launched).toBe(1)
    expect(() => f.ledger.inspect({ ...request, resume: { ...request.resume, nativeSessionId:randomUUID() } })).toThrow('resume identity changed')
    f.ledger.close()
})

it('rejects a missing saved session before spawn without retrying the failed resume', async () => {
    const f = fixture(); let launched = 0
    const request = { ...f.request, resume:{ nativeSessionId, providerStoreFingerprint } }
    const spawn = async () => { launched++; throw Error('must not run') }
    expect((await dispatchNativeRoomTask(f.ledger, request, async () => true, spawn,
        async () => { throw Error('missing transcript') })).state).toBe('unknown_attempt')
    expect((await dispatchNativeRoomTask(f.ledger, request, async () => true, spawn)).state).toBe('unknown_attempt')
    expect(launched).toBe(0)
    f.ledger.close()
})

it('proves an attested resume preflight failed without spawning, so inspection can unblock retry', async () => {
    const f = fixture()
    await f.ledger.runOnce({ ...f.request, commandId: randomUUID(), launchNonce: randomUUID() },
        async () => ({ hapiSessionId: 'hapi-resume', nativeSessionId, providerStoreFingerprint,
            machineId: f.request.machineId, runnerGeneration: f.request.runnerGeneration }))
    const request = { ...f.request, resume: { nativeSessionId, providerStoreFingerprint } }
    let spawned = 0
    try {
        expect((await dispatchNativeRoomTask(f.ledger, request, async () => true,
            async () => { spawned++; throw Error('must not spawn') },
            async () => { throw Error('native preflight rejected session') })).state).toBe('unknown_attempt')
        const proof = await f.ledger.inspectResumeFailure(request, async () => {
            throw Error('not-started proof must not depend on an exit tombstone')
        })
        expect(proof).toMatchObject({ reason: 'not_started', hapiSessionId: 'hapi-resume',
            nativeSessionKey: nativeSessionId, commandId: request.commandId })
        expect(spawned).toBe(0)
    } finally { f.ledger.close() }
})

it('stops only the exact native receipt once and preserves a neighboring real process', async () => {
    const { spawn } = await import('node:child_process')
    const f=fixture(), target=spawn('/bin/sleep',['60']), neighbor=spawn('/bin/sleep',['60'])
    const exited=new Promise<void>(resolve=>target.once('exit',()=>resolve()))
    try {
        await f.ledger.runOnce(f.request,async()=>({hapiSessionId:'target',nativeSessionId,
            providerStoreFingerprint,machineId:f.request.machineId,runnerGeneration:f.request.runnerGeneration}))
        const request={launch:f.request,hapiSessionId:'target',nativeSessionKey:nativeSessionId,providerStoreFingerprint,
            runnerGeneration:f.request.runnerGeneration,operationId:randomUUID(),controlEpoch:0}
        let stops=0
        const stop=async(id:string)=> {expect(id).toBe('target');stops++;target.kill('SIGTERM');await exited;return 'stopped' as const}
        await expect(f.ledger.stopOnce({...request,hapiSessionId:'neighbor'},stop)).rejects.toThrow('differs')
        expect(stops).toBe(0)
        expect((await f.ledger.stopOnce(request,stop)).state).toBe('stopped')
        expect((await f.ledger.stopOnce(request,stop)).state).toBe('stopped')
        expect(stops).toBe(1)
        expect(neighbor.exitCode).toBeNull()
        process.kill(neighbor.pid!,0)
        await expect(f.ledger.stopOnce({...request,controlEpoch:1},stop)).rejects.toThrow('content changed')
    } finally {target.kill();neighbor.kill();f.ledger.close()}
})

it('persists an uncertain native stop and never repeats its effect after reopening the ledger',async()=> {
    const f=fixture()
    await f.ledger.runOnce(f.request,async()=>({hapiSessionId:'target',nativeSessionId,
        providerStoreFingerprint,machineId:f.request.machineId,runnerGeneration:f.request.runnerGeneration}))
    const request={launch:f.request,hapiSessionId:'target',nativeSessionKey:nativeSessionId,providerStoreFingerprint,
        runnerGeneration:f.request.runnerGeneration,operationId:randomUUID(),controlEpoch:0}
    let stops=0
    expect((await f.ledger.stopOnce(request,async()=>{stops++;throw Error('lost response')})).state).toBe('unknown')
    f.ledger.close()
    const reopened=RoomLaunchLedger.open(join(f.workspace,'private','launches.db'))
    try {
        expect((await reopened.stopOnce(request,async()=>{stops++;return 'stopped'})).state).toBe('unknown')
        expect(stops).toBe(1)
    } finally {reopened.close()}
})

it('persists an initial Codex exit arriving after the timeout response; never replays the attempt', async () => {
    const f = fixture()
    let onExit: ((pid:number)=>void) | undefined
    try {
        expect((await dispatchNativeRoomTask(f.ledger,f.request,async()=>true,async options=>{
            onExit = options.onInitialProcessExit
            return {type:'error',errorMessage:'webhook timeout'}
        })).state).toBe('unknown_attempt')
        expect(await f.ledger.inspectInitialFailure(f.request,async()=>true)).toBeNull()
        expect(onExit).toBeDefined();onExit!(777)
        expect(await f.ledger.inspectInitialFailure(f.request,async()=>false)).toBeNull()
        expect(await f.ledger.inspectInitialFailure(f.request,async()=>true)).toMatchObject({pid:777,reason:'verified_exit'})
        expect((await dispatchNativeRoomTask(f.ledger,f.request,async()=>true,async()=>{throw Error('must not replay')})).state).toBe('unknown_attempt')
    } finally { f.ledger.close() }
})
it('does not downgrade an attested launch when its process eventually exits', async () => {
    const f = fixture()
    let onExit: ((pid:number)=>void) | undefined
    try {
        await dispatchNativeRoomTask(f.ledger,f.request,async()=>true,async options=>{
            onExit = options.onInitialProcessExit
            return {type:'success',sessionId:'attested',nativeSessionId,providerStoreFingerprint}
        })
        expect(()=>onExit!(777)).not.toThrow()
        expect(f.ledger.get(f.request.roomId,f.request.commandId)?.state).toBe('bound')
        expect(await f.ledger.inspectInitialFailure(f.request,async()=>true)).toBeNull()
    } finally { f.ledger.close() }
})
