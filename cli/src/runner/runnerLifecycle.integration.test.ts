import { afterAll, beforeAll, describe, expect, it, mock } from 'bun:test'
import { spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// T-190 / D-080 end-to-end check on the REAL Runner closure (startRunner in run.ts): real spawn, control server, webhook,
// heartbeat sweep, exit handling, stop, Room launch ledger and dedupe. Only the Hub's four calls are faked, and the child
// is a tiny wrapper that speaks the Runner's webhook protocol. No provider is started, no network is used, and every
// state file lives in a throwaway HAPI_HOME.
//
// RUNNER_E2E_SRC   cli/src of the tree under test (default: this tree)
// RUNNER_E2E_EXPECT=legacy   assert the pre-D-080 behaviour instead (used to reproduce B-037/B-059 on the v165 tree)
// RUNNER_E2E_REPORT=<file>   write the observed outcomes as JSON

const SRC = process.env.RUNNER_E2E_SRC ?? join(import.meta.dir, '..')
const EXPECT_LEGACY = process.env.RUNNER_E2E_EXPECT === 'legacy'

const WRAPPER = `
import { appendFileSync, readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
const args = process.argv.slice(2)
const flag = name => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined }
const existing = flag('--existing-session-id'), resume = flag('--resume')
const sessionId = existing ?? randomUUID(), claudeSessionId = resume ?? randomUUID()
const home = process.env.HAPI_HOME
appendFileSync(home + '/../spawns.log', JSON.stringify({ pid: process.pid, sessionId, resume: resume ?? null, existing: existing ?? null }) + '\\n')
const body = () => JSON.stringify({ sessionId, metadata: { hostPid: process.pid, startedBy: 'runner', flavor: 'claude', claudeSessionId,
    claudeStoreFingerprint: 'c'.repeat(64), claudeNativeIdentitySource: 'sdk-session-start', path: process.cwd(), host: 'e2e', os: 'darwin',
    machineId: 'machine-e2e', homeDir: home, version: 'e2e', lifecycleState: 'running' } })
const report = async () => {
    const state = JSON.parse(readFileSync(home + '/runner.state.json', 'utf8'))
    await fetch('http://127.0.0.1:' + state.httpPort + '/session-started', { method: 'POST', headers: { 'content-type': 'application/json' }, body: body() })
}
await report()
setInterval(() => { report().catch(() => {}) }, 400)
process.on('SIGTERM', () => process.exit(0))
`

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
async function waitFor(condition: () => boolean, ms = 15_000) {
    const until = Date.now() + ms
    while (Date.now() < until) { if (condition()) return; await sleep(50) }
    throw new Error('timed out waiting for condition')
}

describe('real Runner closure: a fresh launch, its exit, and a resume of the same HAPI session', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'runner-e2e-')))
    const home = join(root, 'hapi'), workspace = join(root, 'ws'), spawnsLog = join(root, 'spawns.log')
    let handlers: any
    const observed: Record<string, unknown> = { tree: SRC, expectLegacy: EXPECT_LEGACY }
    const spawns = () => existsSync(spawnsLog) ? readFileSync(spawnsLog, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as { pid: number; sessionId: string; resume: string | null; existing: string | null }) : []
    const alive = (pid: number) => { try { process.kill(pid, 0); return true } catch { return false } }

    beforeAll(async () => {
        mkdirSync(home); mkdirSync(workspace)
        const wrapper = join(root, 'fake-wrapper')
        writeFileSync(wrapper, `#!${process.execPath}\n${WRAPPER}`)
        chmodSync(wrapper, 0o755)
        Object.assign(process.env, { HAPI_HOME: home, CLI_API_TOKEN: 'e2e-token', HAPI_API_URL: 'http://127.0.0.1:9',             HAPI_RUNNER_HEARTBEAT_INTERVAL: '250', HAPI_RUNNER_WEBHOOK_TIMEOUT_MS: '8000', HAPI_DISABLE_VERSION_HANDOFF: '1' })

        const machine = { setRPCHandlers: (value: any) => { handlers = value }, connect: () => {}, updateRunnerState: async () => {}, shutdown: () => {} }
        mock.module(join(SRC, 'api/api.ts'), () => ({ ApiClient: { create: async () => ({
            getOrCreateMachine: async ({ machineId }: { machineId: string }) => ({ id: machineId, metadata: {} }), machineSyncClient: () => machine }) } }))
        mock.module(join(SRC, 'ui/auth.ts'), () => ({ authAndSetupMachineIfNeeded: async () => ({ machineId: 'machine-e2e' }) }))
        mock.module(join(SRC, 'modules/common/cursorModelsPrewarm.ts'), () => ({ scheduleCursorModelsPrewarm: () => {} }))
        // In dev mode the Runner launches the real CLI through bun; launch the protocol-speaking wrapper instead, with the same arguments and options.
        const launcher = await import(join(SRC, 'utils/spawnHappyCLI.ts'))
        mock.module(join(SRC, 'utils/spawnHappyCLI.ts'), () => ({ ...launcher, spawnHappyCLI: (args: string[], options: object) => spawn(wrapper, args, options) }))
        const saved = await import(join(SRC, 'runner/nativeSavedSessions.ts'))
        mock.module(join(SRC, 'runner/nativeSavedSessions.ts'), () => ({ ...saved, verifyNativeResume: async () => {} }))

        const { startRunner } = await import(join(SRC, 'runner/run.ts'))
        void startRunner({ workspaceRoots: [workspace] })
        await waitFor(() => Boolean(handlers) && existsSync(join(home, 'runner.state.json')))
    }, 30_000)

    afterAll(() => {
        for (const child of spawns()) { try { process.kill(child.pid, 'SIGKILL') } catch { /* already gone */ } }
        if (process.env.RUNNER_E2E_REPORT) writeFileSync(process.env.RUNNER_E2E_REPORT, JSON.stringify(observed, null, 2))
        if (process.env.RUNNER_E2E_KEEP) console.log('kept', root); else rmSync(root, { recursive: true, force: true })
    })

    const ROOM = crypto.randomUUID(), MEMBER = crypto.randomUUID()
    const request = (resume?: { nativeSessionId: string; providerStoreFingerprint: string }) => ({
        namespace: 'default', roomId: ROOM, commandId: crypto.randomUUID(), memberId: MEMBER, launchNonce: crypto.randomUUID(),
        provider: 'claude' as const, workspace, machineId: 'machine-e2e', ...(resume ? { resume } : {}) })
    const attempt = async (resume?: { nativeSessionId: string; providerStoreFingerprint: string }) => {
        try { return await handlers.launchNativeRoomTask(request(resume)) }
        catch (error) { return { state: 'threw', message: (error as Error).message } }
    }

    it('starts a fresh launch, then stop and resume: the old Runner answers from a stale cache, the fixed one starts a new child', async () => {
        const first = await attempt()
        if (first.state !== 'bound') {
            const logs = join(home, 'logs')
            const text = existsSync(logs) ? readdirSync(logs).map(name => readFileSync(join(logs, name), 'utf8')).join('\n') : '(no runner log)'
            console.log('first launch was', JSON.stringify(first), '\nRunner log tail:\n' + text.split('\n').slice(-40).join('\n'))
        }
        expect(first.state).toBe('bound')
        const hapi = first.receipt.hapiSessionId as string
        const resume = { nativeSessionId: first.receipt.nativeSessionKey as string, providerStoreFingerprint: first.receipt.providerStoreFingerprint as string }
        const firstChild = spawns()[0]!
        expect(firstChild.sessionId).toBe(hapi)

        await sleep(1_500) // several heartbeats: the sweep adopts the live fresh child (the step that created the stale entry)
        expect(await handlers.stopSession(hapi)).toBe('stopped')
        await waitFor(() => !alive(firstChild.pid))
        observed.firstChildExited = true

        const second = await attempt(resume)
        observed.resumeAfterStop = second.state === 'bound' ? { state: 'bound', hapiSessionId: second.receipt.hapiSessionId } : second
        observed.spawnsAfterResume = spawns().length
        if (EXPECT_LEGACY) {
            // B-037 / B-059: the resume is answered from the stale cache ("lacks exact persisted session/store receipt"),
            // so the ledger keeps an unknown attempt and no child is ever started.
            expect(second).toEqual({ state: 'unknown_attempt' })
            expect(spawns()).toHaveLength(1)
            return
        }
        expect(second.state).toBe('bound')
        expect(second.receipt.hapiSessionId).toBe(hapi)
        expect(spawns()).toHaveLength(2)
        const resumed = spawns()[1]!
        expect(resumed).toMatchObject({ existing: hapi, resume: resume.nativeSessionId })
        expect(resumed.pid).not.toBe(firstChild.pid)
        expect(alive(resumed.pid)).toBe(true)
    }, 60_000)

    it('the resumed child can be stopped and resumed again, repeatedly', async () => {
        if (EXPECT_LEGACY) return
        const children = spawns()
        const hapi = children[0]!.sessionId
        const resume = { nativeSessionId: children[0]!.resume ?? children[1]!.resume!, providerStoreFingerprint: 'c'.repeat(64) }
        for (let round = 0; round < 2; round++) {
            const running = spawns().at(-1)!
            expect(await handlers.stopSession(hapi)).toBe('stopped')
            await waitFor(() => !alive(running.pid))
            await sleep(600)
            const next = await attempt(resume)
            expect(next.state).toBe('bound')
            expect(spawns()).toHaveLength(3 + round)
            expect(alive(spawns().at(-1)!.pid)).toBe(true)
        }
        observed.cycles = spawns().length
    }, 60_000)

    it('a resume while the child is alive does not start a second one', async () => {
        if (EXPECT_LEGACY) return
        const before = spawns().length
        const hapi = spawns()[0]!.sessionId
        const resume = { nativeSessionId: spawns()[1]!.resume!, providerStoreFingerprint: 'c'.repeat(64) }
        await sleep(800) // the heartbeat has registered the running child
        await attempt(resume)
        expect(spawns()).toHaveLength(before)
        expect(spawns().filter(child => alive(child.pid) && child.sessionId === hapi)).toHaveLength(1)
    }, 60_000)

    it('an exit proof that cannot be written now is written on a later heartbeat (B-062)', async () => {
        const first = await attempt()
        expect(first.state).toBe('bound')
        const hapi = first.receipt.hapiSessionId as string
        const child = spawns().at(-1)!
        const proofFile = join(home, 'runner.state.json.verified-exits.json')
        // A directory where the proof file belongs makes every write fail, like a full disk.
        rmSync(proofFile, { recursive: true, force: true })
        mkdirSync(proofFile); writeFileSync(join(proofFile, 'blocker'), 'x')
        await sleep(600)
        expect(await handlers.stopSession(hapi)).toBe('stopped')
        await waitFor(() => !alive(child.pid))
        expect(statSync(proofFile).isDirectory()).toBe(true) // the write failed
        rmSync(proofFile, { recursive: true, force: true })  // space is back
        await sleep(1_500)                                   // several heartbeats
        const written = existsSync(proofFile) && statSync(proofFile).isFile() ? (JSON.parse(readFileSync(proofFile, 'utf8')) as string[]) : null
        observed.proofWrittenAfterRetry = written !== null && written.includes(hapi)
        if (EXPECT_LEGACY) expect(written).toBeNull()
        else expect(written).toContain(hapi)
    }, 60_000)
})
