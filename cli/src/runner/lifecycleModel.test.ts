import { afterEach, expect, it } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, unlinkSync, writeFileSync, appendFileSync, renameSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RoomLaunchLedger, type RoomLaunchRequest } from './roomLaunchLedger'
import { dispatchNativeRoomTask } from './roomNativeTask'
import { forgetClaudeSession, hasPreservedClaudeSession, preserveClaudeSession, restoreClaudeSession, claudeRetentionDays } from './claudeSessionVault'
import { reapProviderOrphans, type ProcessRow } from './providerOrphans'
import { nativeIdentityHealth, nativeRoomDiagnostics } from './nativeDiagnostics'

// T-208 / D-084, Runner side: every failed start leaves a reason, a removed Claude transcript is put back,
// a crashed wrapper's provider child is ended, and identity health never guesses.
const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
function fixture(provider: RoomLaunchRequest['provider'] = 'claude') {
    const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'lifecycle-model-')))
    roots.push(workspace)
    const ledger = RoomLaunchLedger.open(join(workspace, 'private', 'launches.db'))
    const request: RoomLaunchRequest = { namespace: 'test', roomId: randomUUID(), commandId: randomUUID(), memberId: randomUUID(),
        launchNonce: randomUUID(), provider, workspace, machineId: 'machine-1', runnerGeneration: randomUUID() }
    return { workspace, ledger, request }
}
const nativeSessionId = randomUUID(), providerStoreFingerprint = 'a'.repeat(64)
async function bound(f: ReturnType<typeof fixture>) {
    await f.ledger.runOnce({ ...f.request, commandId: randomUUID(), launchNonce: randomUUID() }, async () => ({ hapiSessionId: 'hapi-resume',
        nativeSessionId, providerStoreFingerprint, machineId: f.request.machineId, runnerGeneration: f.request.runnerGeneration }))
    return { ...f.request, resume: { nativeSessionId, providerStoreFingerprint } }
}
const noSpawn = async () => { throw new Error('must not spawn') }
const hooks = { restoreClaude: async () => false, preserveClaude: async () => 'linked', sleep: async () => {}, now: () => 42 }

it('records why a resume was refused before any process started: the 2026-12-24 lost Claude transcript', async () => {
    const f = fixture(), request = await bound(f)
    const result = await dispatchNativeRoomTask(f.ledger, request, async () => true, noSpawn,
        async () => { throw new Error('Exact saved Claude session is unavailable in this workspace') }, hooks)
    expect(result.state).toBe('unknown_attempt')
    expect(f.ledger.reason(request.roomId, request.commandId)).toEqual({ code: 'session_lost', phase: 'preflight',
        message: 'Exact saved Claude session is unavailable in this workspace', at: 42 })
    const explained = await nativeRoomDiagnostics(f.ledger, { namespace: 'test', machineId: 'machine-1', launches: [{ roomId: request.roomId, commandId: request.commandId }] })
    expect(explained.launches[0].reason?.code).toBe('session_lost')
    // Another namespace learns nothing, and an unknown command has no reason.
    expect((await nativeRoomDiagnostics(f.ledger, { namespace: 'other', machineId: 'machine-1', launches: [{ roomId: request.roomId, commandId: request.commandId }] })).launches[0].reason).toBeNull()
    expect((await nativeRoomDiagnostics(f.ledger, { namespace: 'test', machineId: 'machine-1', launches: [{ roomId: request.roomId, commandId: randomUUID() }] })).launches[0].reason).toBeNull()
    f.ledger.close()
})

it('records the wrapper\'s own words when the process exits while starting: the 2026-12-24 oversized Codex reply', async () => {
    const f = fixture('codex'), request = await bound(f)
    const result = await dispatchNativeRoomTask(f.ledger, request, async () => true,
        async () => ({ type: 'error' as const, errorMessage: 'Session process exited before webhook for PID 7 (exit code 1). stderr: Error: Shared Codex connection closed (message too large, code 1009)' }),
        async () => {}, hooks)
    expect(result.state).toBe('unknown_attempt')
    expect(f.ledger.reason(request.roomId, request.commandId)).toMatchObject({ code: 'provider_message_too_large', phase: 'spawn' })
    f.ledger.close()
})

it('asks Claude\'s transcript back before the check, and waits a bounded time for a session still in use', async () => {
    const f = fixture(), request = await bound(f)
    const order: string[] = []
    let checks = 0
    const result = await dispatchNativeRoomTask(f.ledger, request, async () => true,
        async () => { order.push('spawn'); return { type: 'success' as const, sessionId: 'hapi-resume', nativeSessionId, providerStoreFingerprint } },
        async () => { order.push('verify'); if (++checks < 3) throw new Error('This conversation is still in use; close its original client first') },
        { ...hooks, restoreClaude: async () => { order.push('restore'); return true }, sleep: async () => { order.push('wait') }, preserveClaude: async () => { order.push('preserve'); return 'linked' } })
    expect(result.state).toBe('bound')
    expect(order).toEqual(['restore', 'verify', 'wait', 'verify', 'wait', 'verify', 'spawn', 'preserve'])
    expect(f.ledger.boundSessions('claude')).toEqual([{ nativeSessionId, workspace: f.workspace }])
    expect(f.ledger.boundSessions('claude', randomUUID())).toEqual([])

    const g = fixture(), again = await bound(g)
    let tries = 0
    expect((await dispatchNativeRoomTask(g.ledger, again, async () => true, noSpawn,
        async () => { tries++; throw new Error('This conversation is still in use; close its original client first') }, hooks)).state).toBe('unknown_attempt')
    expect(tries).toBe(6)
    expect(g.ledger.reason(again.roomId, again.commandId)?.code).toBe('session_in_use')
    f.ledger.close(); g.ledger.close()
})

it('keeps a second link to a Claude transcript and puts it back after the retention timer removed it', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'claude-vault-'))); roots.push(root)
    const paths = { claudeHome: join(root, 'claude'), vault: join(root, 'hapi', 'claude-session-vault') }
    const id = randomUUID(), project = join(paths.claudeHome, 'projects', '-Users-someone-work'), file = join(project, `${id}.jsonl`)
    mkdirSync(project, { recursive: true }); writeFileSync(file, 'first\n')
    expect(await preserveClaudeSession(randomUUID(), paths)).toBe('absent')
    expect(await preserveClaudeSession('../../etc/passwd', paths)).toBe('failed')
    expect(await preserveClaudeSession(id, paths)).toBe('linked')
    expect(await preserveClaudeSession(id, paths)).toBe('current')
    // Same file, not a copy: what Claude appends later is in the kept link too.
    appendFileSync(file, 'second\n')
    expect(statSync(join(paths.vault, `${id}.jsonl`)).ino).toBe(statSync(file).ino)
    expect(await restoreClaudeSession(id, paths)).toBe(false)           // original still there
    unlinkSync(file)                                                    // Claude's cleanup
    expect(await hasPreservedClaudeSession(id, paths)).toBe(true)
    expect(await restoreClaudeSession(id, paths)).toBe(true)
    expect(readFileSync(file, 'utf8')).toBe('first\nsecond\n')
    // Claude replaced the file by rename: the next check follows the new file.
    writeFileSync(file + '.tmp', 'rewritten\n'); renameSync(file + '.tmp', file)
    expect(await preserveClaudeSession(id, paths)).toBe('linked')
    expect(readFileSync(join(paths.vault, `${id}.jsonl`), 'utf8')).toBe('rewritten\n')
    // A tampered project name never leaves the Claude projects folder.
    unlinkSync(file); writeFileSync(join(paths.vault, `${id}.json`), JSON.stringify({ project: '../../escape' }))
    expect(await restoreClaudeSession(id, paths)).toBe(false)
    expect(existsSync(join(root, 'escape'))).toBe(false)
    await forgetClaudeSession(id, paths)
    expect(await hasPreservedClaudeSession(id, paths)).toBe(false)
    expect(await claudeRetentionDays(paths)).toBeNull()
    writeFileSync(join(paths.claudeHome, 'settings.json'), JSON.stringify({ cleanupPeriodDays: 36500 }))
    expect(await claudeRetentionDays(paths)).toBe(36500)
})

it('ends only the provider processes a dead wrapper left in its own group', async () => {
    const rows: ProcessRow[] = [
        { pid: 100, pgid: 100, command: '/Users/x/.local/bin/hapi' },          // the wrapper (dead below)
        { pid: 101, pgid: 100, command: '/Users/x/.local/bin/claude' },        // its orphaned provider child
        { pid: 102, pgid: 100, command: '/bin/zsh' },                          // a shell the Agent started: never touched
        { pid: 103, pgid: 100, command: 'python3' },                           // an experiment the Agent started: never touched
        { pid: 201, pgid: 200, command: '/Users/x/.local/bin/claude' },        // another wrapper's child
        { pid: 301, pgid: 301, command: 'claude' },                            // the owner's own terminal session
    ]
    const alive = new Set([101, 102, 103, 200, 201, 301]), signals: string[] = []
    const deps = { list: async () => rows.filter(row => alive.has(row.pid)), alive: (pid: number) => alive.has(pid), sleep: async () => {},
        signal: (pid: number, signal: string) => { signals.push(`${signal}:${pid}`); if (signal === 'SIGKILL') alive.delete(pid) } }
    expect(await reapProviderOrphans(100, deps)).toEqual([101])
    expect(signals).toEqual(['SIGTERM:101', 'SIGKILL:101'])
    expect([...alive].sort()).toEqual([102, 103, 200, 201, 301])
    // A live wrapper (or a reused PID) is never a reason to signal anything.
    signals.length = 0
    expect(await reapProviderOrphans(200, deps)).toEqual([])
    expect(await reapProviderOrphans(1, deps)).toEqual([])
    expect(await reapProviderOrphans(999, { ...deps, list: async () => { throw new Error('ps failed') } })).toEqual([])
    expect(signals).toEqual([])
    // A child that leaves on SIGTERM gets no SIGKILL.
    alive.add(401); rows.push({ pid: 401, pgid: 400, command: 'claude' })
    expect(await reapProviderOrphans(400, { ...deps, signal: (pid, signal) => { signals.push(`${signal}:${pid}`); alive.delete(pid) } })).toEqual([401])
    expect(signals).toEqual(['SIGTERM:401'])
})

it('says a saved session is lost only on the provider\'s own answer, and resumable while a kept link exists', async () => {
    const identity = { provider: 'claude' as const, workspace: '/w', nativeSessionId, providerStoreFingerprint }
    const deps = { fingerprint: async () => providerStoreFingerprint, realpath: async (path: string) => path,
        claudeInfo: async () => undefined as never, preserved: async () => false }
    expect(await nativeIdentityHealth(identity, deps)).toBe('lost')
    expect(await nativeIdentityHealth(identity, { ...deps, preserved: async () => true })).toBe('resumable')
    expect(await nativeIdentityHealth(identity, { ...deps, claudeInfo: async () => ({ sessionId: nativeSessionId }) as never })).toBe('resumable')
    // Doubt is never "lost": another store, an unreadable folder, a failing lookup, another provider.
    expect(await nativeIdentityHealth(identity, { ...deps, fingerprint: async () => 'b'.repeat(64) })).toBe('unknown')
    expect(await nativeIdentityHealth(identity, { ...deps, realpath: async () => { throw new Error('EACCES') } })).toBe('unknown')
    expect(await nativeIdentityHealth(identity, { ...deps, claudeInfo: async () => { throw new Error('boom') } })).toBe('unknown')
    expect(await nativeIdentityHealth({ ...identity, provider: 'codex' }, deps)).toBe('unknown')
    const f = fixture()
    expect(await nativeRoomDiagnostics(f.ledger, { namespace: 'test', machineId: 'machine-1', identities: [identity] }, async () => 'lost'))
        .toEqual({ launches: [], identities: [{ nativeSessionId, health: 'lost' }] })
    f.ledger.close()
})
