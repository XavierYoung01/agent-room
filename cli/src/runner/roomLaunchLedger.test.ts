import { afterEach, describe, expect, it } from 'bun:test'
import { Database } from 'bun:sqlite'
import { randomUUID } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RoomLaunchLedger, type RoomLaunchRequest } from './roomLaunchLedger'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
function fixture() {
    const root = mkdtempSync(join(tmpdir(), 'room-launch-ledger-'))
    roots.push(root)
    const file = join(root, 'private', 'launches.db')
    return { root, file }
}
function request(): RoomLaunchRequest {
    return { namespace: 'test', roomId: randomUUID(), commandId: randomUUID(), memberId: randomUUID(),
        launchNonce: randomUUID(), provider: 'codex', workspace: '/tmp/work',
        machineId: 'machine-1', runnerGeneration: receipt.runnerGeneration }
}
const receipt = { hapiSessionId: 'hapi-1', nativeSessionId: randomUUID(),
    providerStoreFingerprint: 'a'.repeat(64), machineId: 'machine-1', runnerGeneration: randomUUID() }

describe('Runner native Room launch fence', () => {
    it('settles an exact unknown resume only after durable exit verification, including restart', async () => {
        const {file}=fixture(), original=request(), ledger=RoomLaunchLedger.open(file)
        await ledger.runOnce(original,async()=>receipt)
        const resumed={...original,commandId:randomUUID(),launchNonce:randomUUID(),
            resume:{nativeSessionId:receipt.nativeSessionId,providerStoreFingerprint:receipt.providerStoreFingerprint}}
        await ledger.runOnce(resumed,async()=>{throw Error('cached identity-less reply')})
        expect(await ledger.inspectResumeFailure(resumed,async()=>false)).toBeNull()
        await expect(ledger.inspectResumeFailure({...resumed,memberId:randomUUID()},async()=>true)).rejects.toThrow('identity')
        const proof=await ledger.inspectResumeFailure(resumed,async id=>id===receipt.hapiSessionId)
        expect(proof).toMatchObject({reason:'verified_exit',hapiSessionId:receipt.hapiSessionId,
            nativeSessionKey:receipt.nativeSessionId,commandId:resumed.commandId})
        ledger.close()
        const reopened=RoomLaunchLedger.open(file)
        expect(await reopened.inspectResumeFailure(resumed,async()=>true)).toEqual(proof)
        expect(await reopened.inspectResumeFailure(resumed,async()=>false)).toBeNull()
        let spawned=0
        expect((await reopened.runOnce(resumed,async()=>{spawned++;return receipt})).state).toBe('unknown_attempt')
        expect(spawned).toBe(0)
        const fresh={...resumed,commandId:randomUUID(),launchNonce:randomUUID()}
        expect((await reopened.runOnce(fresh,async()=>receipt)).state).toBe('bound')
        reopened.close()
    })
    it('reuses HAPI identity only for the exact attested Room member and provider session', async () => {
        const { file } = fixture(), original = request(), ledger = RoomLaunchLedger.open(file)
        await ledger.runOnce(original, async () => receipt)
        const resumed = { ...original, commandId: randomUUID(), launchNonce: randomUUID(),
            resume: { nativeSessionId: receipt.nativeSessionId, providerStoreFingerprint: receipt.providerStoreFingerprint } }
        expect(ledger.resumeHapiSessionId(resumed)).toBe(receipt.hapiSessionId)
        for (const altered of [
            { ...resumed, namespace: 'other' }, { ...resumed, roomId: randomUUID() },
            { ...resumed, memberId: randomUUID() }, { ...resumed, provider: 'claude' as const },
            { ...resumed, workspace: '/different' },
            { ...resumed, resume: { ...resumed.resume, nativeSessionId: randomUUID() } },
            { ...resumed, resume: { ...resumed.resume, providerStoreFingerprint: 'b'.repeat(64) } },
        ]) expect(ledger.resumeHapiSessionId(altered)).toBeUndefined()
        ledger.close()
        const reopened = RoomLaunchLedger.open(file)
        expect(reopened.resumeHapiSessionId(resumed)).toBe(receipt.hapiSessionId)
        reopened.close()
    })
    it('observes uncertain stop without another kill, and accepts only durable exit evidence', async () => {
        const { file } = fixture(), input = request(), ledger = RoomLaunchLedger.open(file)
        await ledger.runOnce(input, async () => receipt)
        const stopRequest = { launch: input, hapiSessionId: receipt.hapiSessionId,
            nativeSessionKey: receipt.nativeSessionId, providerStoreFingerprint: receipt.providerStoreFingerprint,
            runnerGeneration: receipt.runnerGeneration, operationId: randomUUID(), controlEpoch: 0 }
        let kills = 0
        expect((await ledger.stopOnce(stopRequest, async () => { kills++; return 'still_alive' })).state).toBe('unknown')
        expect((await ledger.stopOnce({ ...stopRequest, inspectOnly: true }, async () => { kills++; return 'stopped' }, async () => false)).state).toBe('unknown')
        expect((await ledger.stopOnce({ ...stopRequest, inspectOnly: true }, async () => { kills++; return 'stopped' }, async () => true)).state).toBe('stopped')
        await expect(ledger.stopOnce({ ...stopRequest, operationId: randomUUID(), inspectOnly: true }, async () => { kills++; return 'stopped' })).rejects.toThrow('inspection cannot dispatch')
        expect(kills).toBe(1)
        ledger.close()
    })
    it('owner-retained session ledger clears without stopping it or its neighbor; restart fences persist', async () => {
        const { file } = fixture(), target = request(), neighbor = request(), ledger = RoomLaunchLedger.open(file)
        await ledger.runOnce(target, async () => receipt)
        await ledger.runOnce(neighbor, async () => ({ ...receipt, hapiSessionId: 'neighbor' }))
        const purge = { namespace: target.namespace, roomId: target.roomId, machineId: target.machineId,
            commandId: randomUUID(), launchCommandIds: [target.commandId], retainedLaunchCommandIds: [target.commandId] }
        let kills = 0
        await expect(ledger.purgeRoom({ ...purge, retainedLaunchCommandIds: [neighbor.commandId] }, async () => { kills++; return 'stopped' })).rejects.toThrow('outside exact Room')
        expect((await ledger.purgeRoom(purge, async () => { kills++; return 'still_alive' })).state).toBe('complete')
        expect(ledger.get(neighbor.roomId, neighbor.commandId)?.state).toBe('bound')
        ledger.close()
        const reopened = RoomLaunchLedger.open(file)
        expect((await reopened.purgeRoom(purge, async () => { kills++; return 'stopped' })).state).toBe('complete')
        await expect(reopened.runOnce(target, async () => receipt)).rejects.toThrow('permanently fenced')
        expect(kills).toBe(0)
        reopened.close()
    })

    it('purges only exact stopped Room records and replays the completion after restart', async () => {
        const { file } = fixture()
        const target = request(), neighbor = request()
        const ledger = RoomLaunchLedger.open(file)
        await ledger.runOnce(target, async () => receipt)
        await ledger.runOnce(neighbor, async () => ({ ...receipt, hapiSessionId: 'neighbor-hapi',
            nativeSessionId: randomUUID() }))
        const purge = { namespace: target.namespace, roomId: target.roomId, machineId: target.machineId,
            commandId: randomUUID(), launchCommandIds: [target.commandId] }
        let stops = 0
        expect(await ledger.purgeRoom(purge, async id => { stops++; expect(id).toBe(receipt.hapiSessionId); return 'already_gone' })).toMatchObject({ state: 'complete', records: 1 })
        expect(ledger.get(target.roomId, target.commandId)).toBeNull()
        expect(ledger.get(neighbor.roomId, neighbor.commandId)?.state).toBe('bound')
        ledger.close()
        // Simulate power loss after row deletion but before file compaction.
        const crashed = new Database(file)
        crashed.prepare("UPDATE room_ledger_purges SET state='file_pending' WHERE room_id=?").run(target.roomId)
        crashed.close()
        const reopened = RoomLaunchLedger.open(file)
        expect((await reopened.purgeRoom(purge, async () => { stops++; return 'stopped' })).state).toBe('complete')
        expect(stops).toBe(1)
        await expect(reopened.runOnce(target, async () => receipt)).rejects.toThrow('permanently fenced')
        await expect(reopened.purgeRoom({ ...purge, commandId: randomUUID() }, async () => 'stopped'))
            .rejects.toThrow('identity changed')
        reopened.close()
    })

    it('rejects an incomplete inventory and never retries an uncertain process stop', async () => {
        const { file } = fixture(), input = request()
        const ledger = RoomLaunchLedger.open(file)
        await ledger.runOnce(input, async () => receipt)
        const purge = { namespace: input.namespace, roomId: input.roomId, machineId: input.machineId,
            commandId: randomUUID(), launchCommandIds: [input.commandId] }
        await expect(ledger.purgeRoom({ ...purge, launchCommandIds: [] }, async () => 'stopped'))
            .rejects.toThrow('inventory differs')
        let stops = 0
        expect((await ledger.purgeRoom(purge, async () => { stops++; return 'still_alive' })).state).toBe('unknown')
        ledger.close()
        const reopened = RoomLaunchLedger.open(file)
        expect((await reopened.purgeRoom(purge, async () => { stops++; return 'stopped' })).state).toBe('unknown')
        expect(stops).toBe(1)
        expect(reopened.get(input.roomId, input.commandId)?.state).toBe('bound')
        reopened.close()
    })
    it('dispatches once and returns the exact persisted receipt on same-command retry', async () => {
        const { file } = fixture()
        const ledger = RoomLaunchLedger.open(file), input = request()
        let calls = 0
        const first = await ledger.runOnce(input, async () => { calls++; return receipt })
        const second = await ledger.runOnce(input, async () => { calls++; throw Error('must not dispatch') })
        expect(first).toEqual({ ...input, state: 'bound', receipt })
        expect(second).toEqual(first)
        expect(calls).toBe(1)
        ledger.close()
        const reopened = RoomLaunchLedger.open(file)
        expect(await reopened.runOnce(input, async () => { calls++; throw Error('must not dispatch') })).toEqual(first)
        expect(calls).toBe(1)
        reopened.close()
    })

    it('quarantines lost ACK and process crash; retry never creates another session', async () => {
        const { file } = fixture(), input = request()
        const ledger = RoomLaunchLedger.open(file)
        expect((await ledger.runOnce(input, async () => { throw Error('ACK lost') })).state).toBe('unknown_attempt')
        ledger.close()
        const reopened = RoomLaunchLedger.open(file)
        let calls = 0
        expect((await reopened.runOnce(input, async () => { calls++; return receipt })).state).toBe('unknown_attempt')
        expect(calls).toBe(0)
        reopened.close()
    })

    it('quarantines a receipt without a provider-store binding', async () => {
        const { file } = fixture(), input = request()
        const ledger = RoomLaunchLedger.open(file)
        const result = await ledger.runOnce(input, async () =>
            ({ ...receipt, providerStoreFingerprint: '' }))
        expect(result.state).toBe('unknown_attempt')
        expect(result.receipt).toBeNull()
        ledger.close()
    })

    it('quarantines an in-progress dispatch across Runner restart', async () => {
        const { file } = fixture(), input = request()
        const first = RoomLaunchLedger.open(file)
        let release!: (value: typeof receipt) => void
        const pending = first.runOnce(input, () => new Promise(resolve => { release = resolve }))
        expect(first.get(input.roomId, input.commandId)?.state).toBe('starting')
        // Simulate a killed Runner: the new process sees the committed row.
        const second = RoomLaunchLedger.open(file)
        expect(second.get(input.roomId, input.commandId)?.state).toBe('unknown_attempt')
        expect((await second.runOnce(input, async () => { throw Error('duplicate') })).state).toBe('unknown_attempt')
        second.close()
        release(receipt)
        await pending
        first.close()
    })

    it('rejects changed nonce, target, or provider and does not dispatch', async () => {
        const { file } = fixture(), input = request()
        const ledger = RoomLaunchLedger.open(file)
        await ledger.runOnce(input, async () => receipt)
        let calls = 0
        for (const changed of [
            { ...input, launchNonce: randomUUID() },
            { ...input, memberId: randomUUID() },
            { ...input, provider: 'claude' as const }
        ]) await expect(ledger.runOnce(changed, async () => { calls++; return receipt }))
            .rejects.toThrow('identity or content changed')
        expect(calls).toBe(0)
        ledger.close()
    })

    it('inspects a bound launch after restart without dispatch and rejects a changed tuple', async () => {
        const { file } = fixture(), input = request()
        const first = RoomLaunchLedger.open(file)
        await first.runOnce(input, async () => receipt)
        first.close()
        const reopened = RoomLaunchLedger.open(file)
        const { runnerGeneration: _generation, ...query } = input
        expect(reopened.inspect(query)).toEqual({ ...input, state: 'bound', receipt })
        expect(() => reopened.inspect({ ...query, namespace: 'other' }))
            .toThrow('inspection identity or content changed')
        expect(() => reopened.inspect({ ...query, launchNonce: randomUUID() }))
            .toThrow('inspection identity or content changed')
        expect(reopened.inspect({ ...query, commandId: randomUUID() })).toBeNull()
        reopened.close()
    })

    it('refuses non-private directory or symlink database', () => {
        const { root, file } = fixture()
        mkdirSync(join(root, 'private'))
        chmodSync(join(root, 'private'), 0o755)
        expect(() => RoomLaunchLedger.open(file)).toThrow('directory must be private')
        chmodSync(join(root, 'private'), 0o700)
        symlinkSync(join(root, 'target'), file)
        expect(() => RoomLaunchLedger.open(file)).toThrow('private regular file')
    })
})

it('migrates a nonempty legacy two-provider ledger without changing its launch or receipt',async()=>{
    const {file}=fixture(),legacy=request(),first=RoomLaunchLedger.open(file)
    await first.runOnce(legacy,async()=>receipt);const before=first.get(legacy.roomId,legacy.commandId);first.close()
    const db=new Database(file)
    db.transaction(()=>{
        const sql=(db.prepare("SELECT sql FROM sqlite_master WHERE name='room_launches'").get() as {sql:string}).sql
        db.exec(sql.replace('CREATE TABLE "room_launches"','CREATE TABLE legacy_launches').replace('CREATE TABLE room_launches','CREATE TABLE legacy_launches').replace("'codex','claude','pi','agy'","'codex','claude'"))
        db.exec('INSERT INTO legacy_launches SELECT * FROM room_launches; DROP TABLE room_launches; ALTER TABLE legacy_launches RENAME TO room_launches')
    })();db.close()
    const upgraded=RoomLaunchLedger.open(file)
    try{expect(upgraded.get(legacy.roomId,legacy.commandId)).toEqual(before)
        const pi={...request(),provider:'pi' as const};expect((await upgraded.runOnce(pi,async()=>receipt)).state).toBe('bound')
        const agy={...request(),provider:'agy' as const};expect((await upgraded.runOnce(agy,async()=>({...receipt,hapiSessionId:'hapi-agy',nativeSessionId:randomUUID()}))).state).toBe('bound')
    }finally{upgraded.close()}
})
