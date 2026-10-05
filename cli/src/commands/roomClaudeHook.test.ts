import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { runRoomClaudeHook, runRoomClaudeSettings } from './roomClaudeHook'

const dirs: string[] = []
afterEach(() => { vi.restoreAllMocks(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

describe('room-scoped Claude hook settings', () => {
    it('exits into the wake turn when the Hub committed ACK but its response is lost or delayed', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'room-claude-ack-loss-')); dirs.push(dir)
        const token = join(dir, 'token'); writeFileSync(token, 'probe-token\n')
        const prior = { pane: process.env.TMUX_PANE, home: process.env.HAPI_HOME,
            token: process.env.AGENT_ROOM_INTEGRATION_TOKEN_FILE, exitCode: process.exitCode }
        process.env.TMUX_PANE = '%17'; process.env.HAPI_HOME = dir; process.env.AGENT_ROOM_INTEGRATION_TOKEN_FILE = token
        const roomId = crypto.randomUUID(), memberId = crypto.randomUUID()
        const wakeTurnId = crypto.randomUUID(), eventId = crypto.randomUUID()
        let ackCommitted = false
        const reports: Array<{ path: string; body: Record<string, unknown> }> = []
        vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
            const path = String(url), body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
            reports.push({ path, body })
            if (path.endsWith('/waiter/ack')) {
                ackCommitted = true
                // Simulate a real Hub response delayed past the CLI's 1.5s
                // request budget, after the Hub has committed its ACK.
                await new Promise<void>((_, reject) => {
                    init?.signal?.addEventListener('abort', () => reject(new Error('ACK response timed out')), { once: true })
                })
            }
            const reply = path.endsWith('/waiter/register') ? { expiresAt: Date.now() + 5_000 }
                : path.endsWith('/waiter/poll') ? { state: 'wake', eventId, turnId: wakeTurnId }
                    : { changed: true }
            return new Response(JSON.stringify(reply), { status: 200 })
        })
        const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
        try {
            await runRoomClaudeHook(['Stop', '--room', roomId, '--member', memberId],
                Readable.from([JSON.stringify({ session_id: 'session-1' })]))
            expect(ackCommitted).toBe(true)
            expect(process.exitCode).toBe(2)
            expect(stderr.mock.calls.some(call => String(call[0]).includes('acknowledgement is uncertain'))).toBe(true)
            expect(reports.some(call => call.path.endsWith('/waiter/close'))).toBe(false)
            process.exitCode = 0
            await runRoomClaudeHook(['StopFailure', '--room', roomId, '--member', memberId],
                Readable.from([JSON.stringify({ session_id: 'session-1', error: 'rate_limit' })]))
            expect(reports.filter(call => call.path.endsWith('/turn-end'))).toHaveLength(1)
            expect(reports.find(call => call.path.endsWith('/turn-end'))?.body.turnId).toBe(wakeTurnId)
        } finally {
            process.exitCode = prior.exitCode
            for (const [key, value] of [['TMUX_PANE', prior.pane], ['HAPI_HOME', prior.home],
                ['AGENT_ROOM_INTEGRATION_TOKEN_FILE', prior.token]] as const) {
                if (value === undefined) delete process.env[key]; else process.env[key] = value
            }
        }
    })
    it('records an exact Room-owned Claude session against its current terminal tab', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'room-claude-tab-')); dirs.push(dir)
        const token = join(dir, 'token'); writeFileSync(token, 'probe-token\n')
        const previous = {
            pane: process.env.TMUX_PANE, tab: process.env.WEB_TERMINAL_TAB_ID,
            token: process.env.AGENT_ROOM_INTEGRATION_TOKEN_FILE,
            wtUrl: process.env.WEB_TERMINAL_INTERNAL_URL
        }
        process.env.TMUX_PANE = '%17'
        process.env.WEB_TERMINAL_TAB_ID = 'tab-abcdef123456'
        process.env.AGENT_ROOM_INTEGRATION_TOKEN_FILE = token
        process.env.WEB_TERMINAL_INTERNAL_URL = 'http://127.0.0.1:8111'
        const sessionId = crypto.randomUUID()
        const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 200 }))
        vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
        try {
            await runRoomClaudeHook(['SessionStart', '--room', crypto.randomUUID(), '--member', crypto.randomUUID()],
                Readable.from([JSON.stringify({ session_id: sessionId })]))
            expect(fetchMock).toHaveBeenCalledTimes(2)
            const [url, options] = fetchMock.mock.calls[1]!
            expect(String(url)).toBe('http://127.0.0.1:8111/api/internal/agent-room/tabs/tab-abcdef123456/agent-session')
            expect(JSON.parse(String(options?.body))).toMatchObject({
                provider: 'claude', agent_session_id: sessionId, pane_id: '%17', source: 'native-hook'
            })
        } finally {
            for (const [name, value] of Object.entries({ TMUX_PANE: previous.pane,
                WEB_TERMINAL_TAB_ID: previous.tab, AGENT_ROOM_INTEGRATION_TOKEN_FILE: previous.token,
                WEB_TERMINAL_INTERNAL_URL: previous.wtUrl })) {
                if (value === undefined) delete process.env[name]
                else process.env[name] = value
            }
        }
    })
    it('generates one opt-in settings file with a narrow read allowlist and bounded hooks', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'room-claude-settings-')); dirs.push(dir)
        const output = join(dir, 'settings.json')
        const room = crypto.randomUUID(), member = crypto.randomUUID()
        const priorMediaRoot = process.env.AGENT_ROOM_MEDIA_ROOT
        process.env.AGENT_ROOM_MEDIA_ROOT = join(dir, 'room-media')
        vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
        try { await runRoomClaudeSettings(['--room', room, '--member', member, '--output', output, '--hapi-bin', '/tmp/hapi-probe']) }
        finally { if (priorMediaRoot === undefined) delete process.env.AGENT_ROOM_MEDIA_ROOT; else process.env.AGENT_ROOM_MEDIA_ROOT = priorMediaRoot }
        const settings = JSON.parse(readFileSync(output, 'utf8')) as {
            hooks: Record<string, Array<{ hooks: Array<{ command: string; args: string[]; timeout: number; asyncRewake?: boolean }> }>>
            permissions: { allow: string[]; additionalDirectories: string[] }
        }
        expect(settings.permissions.allow).toEqual([`Bash("/tmp/hapi-probe" room-agent read --room ${room} --member ${member})`, `Read(${join(dir, 'room-media', room)}/**)`])
        expect(settings.permissions.additionalDirectories).toEqual([join(dir, 'room-media', room)])
        expect(settings.hooks.Stop?.[0]?.hooks[0]).toMatchObject({ timeout: 60, asyncRewake: true })
        expect(settings.hooks.StopFailure?.[0]?.hooks[0]).toMatchObject({ timeout: 2, args: expect.arrayContaining(['StopFailure']) })
        expect(settings.hooks.UserPromptSubmit?.[0]?.hooks[0]?.timeout).toBe(2)
        expect(settings.hooks.PreToolUse?.[0]?.hooks[0]?.timeout).toBe(190)
        expect(settings.hooks.PermissionRequest?.[0]?.hooks[0]?.timeout).toBe(40)
        expect(statSync(output).mode & 0o777).toBe(0o600)
    })

    it('reports only a bound structured StopFailure and never a stale or textual limit', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'room-claude-limit-')); dirs.push(dir)
        const token = join(dir, 'token'); writeFileSync(token, 'probe-token\n')
        const previous = { pane: process.env.TMUX_PANE, home: process.env.HAPI_HOME,
            token: process.env.AGENT_ROOM_INTEGRATION_TOKEN_FILE }
        process.env.TMUX_PANE = '%17'
        process.env.HAPI_HOME = dir
        process.env.AGENT_ROOM_INTEGRATION_TOKEN_FILE = token
        const turnId = crypto.randomUUID(), nextTurnId = crypto.randomUUID(), roomId = crypto.randomUUID(), memberId = crypto.randomUUID()
        let contextCalls = 0
        const calls: Array<{ url: string; body: Record<string, unknown> }> = []
        vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
            calls.push({ url: String(url), body: JSON.parse(String(init?.body)) as Record<string, unknown> })
            return new Response(JSON.stringify(String(url).endsWith('/context')
                ? { turnId: contextCalls++ === 0 ? turnId : contextCalls === 2 ? nextTurnId : crypto.randomUUID(),
                    rosterVersion: 1, roster: [], unread: [] } : { changed: true }), { status: 200 })
        })
        vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
        try {
            const args = (event: string) => [event, '--room', roomId, '--member', memberId]
            const input = (data: Record<string, unknown>) => Readable.from([JSON.stringify({ session_id: 'session-1', ...data })])
            await runRoomClaudeHook(args('StopFailure'), input({ error: 'rate_limit' }))
            expect(calls).toHaveLength(0) // no preceding bound prompt token
            await runRoomClaudeHook(args('UserPromptSubmit'), input({}))
            await runRoomClaudeHook(args('StopFailure'), input({ error: 'overloaded', last_assistant_message: 'Rate limit reached' }))
            expect(calls.at(-1)?.body).toMatchObject({ turnId, outcome: 'other_failure' })
            expect(JSON.stringify(calls)).not.toContain('Rate limit reached')
            const count = calls.length
            await runRoomClaudeHook(args('StopFailure'), input({ error: 'rate_limit' }))
            expect(calls).toHaveLength(count) // duplicate hook cannot reuse consumed turn token
            await runRoomClaudeHook(args('UserPromptSubmit'), input({}))
            await runRoomClaudeHook(args('StopFailure'), input({ error: 'rate_limit' }))
            expect(calls.at(-1)?.body).toMatchObject({ turnId: nextTurnId, outcome: 'rate_limit' })
            const reported = calls.filter(call => call.url.endsWith('/turn-end')).length
            await runRoomClaudeHook(args('UserPromptSubmit'), input({}))
            await runRoomClaudeHook(args('UserPromptSubmit'), input({})) // no native end for the preceding prompt
            await runRoomClaudeHook(args('StopFailure'), input({ error: 'rate_limit' }))
            expect(calls.filter(call => call.url.endsWith('/turn-end'))).toHaveLength(reported)
            expect(statSync(join(dir, 'claude-native-turns')).mode & 0o777).toBe(0o700)
        } finally {
            for (const [key, value] of [['TMUX_PANE', previous.pane], ['HAPI_HOME', previous.home],
                ['AGENT_ROOM_INTEGRATION_TOKEN_FILE', previous.token]] as const) {
                if (value === undefined) delete process.env[key]
                else process.env[key] = value
            }
        }
    })

    it('lets a user prompt proceed when the Hub is unreachable', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'room-claude-down-')); dirs.push(dir)
        const token = join(dir, 'token'); writeFileSync(token, 'probe-token\n')
        const prior = { pane: process.env.TMUX_PANE, url: process.env.AGENT_ROOM_API_URL, token: process.env.AGENT_ROOM_INTEGRATION_TOKEN_FILE }
        process.env.TMUX_PANE = '%0'
        process.env.AGENT_ROOM_API_URL = 'http://127.0.0.1:1'
        process.env.AGENT_ROOM_INTEGRATION_TOKEN_FILE = token
        const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
        vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
        try {
            const start = performance.now()
            await runRoomClaudeHook(['UserPromptSubmit', '--room', crypto.randomUUID(), '--member', crypto.randomUUID()], Readable.from([JSON.stringify({ session_id: 'probe-session' })]))
            expect(performance.now() - start).toBeLessThan(2_000)
            expect(output).not.toHaveBeenCalled()
        } finally {
            for (const [key, value] of [['TMUX_PANE', prior.pane], ['AGENT_ROOM_API_URL', prior.url], ['AGENT_ROOM_INTEGRATION_TOKEN_FILE', prior.token]] as const) {
                if (value === undefined) delete process.env[key]
                else process.env[key] = value
            }
        }
    })

    it('returns a human-only structured question without waiting for Manager', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'room-claude-human-')); dirs.push(dir)
        const token = join(dir, 'token'); writeFileSync(token, 'probe-token\n')
        const prior = { pane: process.env.TMUX_PANE, token: process.env.AGENT_ROOM_INTEGRATION_TOKEN_FILE }
        process.env.TMUX_PANE = '%0'
        process.env.AGENT_ROOM_INTEGRATION_TOKEN_FILE = token
        const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ requestId: crypto.randomUUID(), expiresAt: Date.now() + 90_000, state: 'expired' }), { status: 201 }))
        const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
        try {
            const start = performance.now()
            await runRoomClaudeHook(['PreToolUse', '--room', crypto.randomUUID(), '--member', crypto.randomUUID()], Readable.from([JSON.stringify({
                session_id: 'probe-session', tool_use_id: 'toolu_permission',
                tool_input: { questions: [{ question: 'Trust this directory?', options: [{ label: 'Yes' }, { label: 'No' }] }] }
            })]))
            expect(performance.now() - start).toBeLessThan(1_000)
            expect(fetchMock).toHaveBeenCalledTimes(1)
            expect(output).not.toHaveBeenCalled()
        } finally {
            if (prior.pane === undefined) delete process.env.TMUX_PANE; else process.env.TMUX_PANE = prior.pane
            if (prior.token === undefined) delete process.env.AGENT_ROOM_INTEGRATION_TOKEN_FILE; else process.env.AGENT_ROOM_INTEGRATION_TOKEN_FILE = prior.token
        }
    })

    it('returns only a one-shot native permission decision for an exact hook request', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'room-claude-permission-')); dirs.push(dir)
        const token = join(dir, 'token'); writeFileSync(token, 'probe-token\n')
        const prior = { pane: process.env.TMUX_PANE, token: process.env.AGENT_ROOM_INTEGRATION_TOKEN_FILE }
        process.env.TMUX_PANE = '%3'
        process.env.AGENT_ROOM_INTEGRATION_TOKEN_FILE = token
        const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => new Response(JSON.stringify(
            String(url).endsWith('/permission/register') ? { state: 'pending' } : { state: 'consumed', decision: 'allow_once' }
        ), { status: 200 }))
        const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
        try {
            await runRoomClaudeHook(['PermissionRequest', '--room', crypto.randomUUID(), '--member', crypto.randomUUID()],
                Readable.from([JSON.stringify({ session_id: 'session-1', cwd: '/tmp', tool_name: 'Bash', tool_input: { command: 'echo test' } })]))
            expect(fetchMock).toHaveBeenCalledTimes(2)
            const registerCall = fetchMock.mock.calls.find(([url]) => String(url).endsWith('/permission/register'))!
            const registered = JSON.parse(String(registerCall[1]?.body)) as { expiresAt: number }
            expect(registered.expiresAt - Date.now()).toBeGreaterThan(18_000)
            expect(registered.expiresAt - Date.now()).toBeLessThanOrEqual(20_000)
            const emitted = JSON.parse(String(output.mock.calls[0]?.[0]))
            expect(emitted).toEqual({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } })
            expect(JSON.stringify(emitted)).not.toContain('updatedPermissions')
        } finally {
            if (prior.pane === undefined) delete process.env.TMUX_PANE; else process.env.TMUX_PANE = prior.pane
            if (prior.token === undefined) delete process.env.AGENT_ROOM_INTEGRATION_TOKEN_FILE; else process.env.AGENT_ROOM_INTEGRATION_TOKEN_FILE = prior.token
        }
    })

    it('returns to the native permission menu promptly after owner takeover', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'room-claude-takeover-')); dirs.push(dir)
        const token = join(dir, 'token'); writeFileSync(token, 'probe-token\n')
        const prior = { pane: process.env.TMUX_PANE, token: process.env.AGENT_ROOM_INTEGRATION_TOKEN_FILE }
        process.env.TMUX_PANE = '%3'
        process.env.AGENT_ROOM_INTEGRATION_TOKEN_FILE = token
        const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async url => new Response(JSON.stringify(
            String(url).endsWith('/permission/register') ? { state: 'pending' } : { state: 'terminal_takeover', decision: null }
        ), { status: 200 }))
        const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
        try {
            const started = performance.now()
            await runRoomClaudeHook(['PermissionRequest', '--room', crypto.randomUUID(), '--member', crypto.randomUUID()],
                Readable.from([JSON.stringify({ session_id: 'session-1', cwd: '/tmp', tool_name: 'Bash', tool_input: { command: 'echo test' } })]))
            expect(performance.now() - started).toBeLessThan(500)
            expect(fetchMock).toHaveBeenCalledTimes(2)
            expect(output).not.toHaveBeenCalled()
        } finally {
            if (prior.pane === undefined) delete process.env.TMUX_PANE; else process.env.TMUX_PANE = prior.pane
            if (prior.token === undefined) delete process.env.AGENT_ROOM_INTEGRATION_TOKEN_FILE; else process.env.AGENT_ROOM_INTEGRATION_TOKEN_FILE = prior.token
        }
    })

    it('reclaims a killed hook lock but keeps roster context when a live lock or Hub turn request fails', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'room-claude-lock-')); dirs.push(dir)
        const token = join(dir, 'token'); writeFileSync(token, 'probe-token\n')
        const previous = { pane: process.env.TMUX_PANE, home: process.env.HAPI_HOME,
            token: process.env.AGENT_ROOM_INTEGRATION_TOKEN_FILE }
        process.env.TMUX_PANE = '%31'; process.env.HAPI_HOME = dir
        process.env.AGENT_ROOM_INTEGRATION_TOKEN_FILE = token
        const roomId = crypto.randomUUID(), memberId = crypto.randomUUID(), sessionId = 'lock-session'
        const key = createHash('sha256').update(JSON.stringify([roomId, memberId, sessionId, '%31', 'web-terminal'])).digest('hex')
        const turn = join(dir, 'claude-native-turns', `${key}.json`)
        mkdirSync(`${turn}.lock`, { recursive: true })
        const old = new Date(Date.now() - 20_000)
        utimesSync(`${turn}.lock`, old, old)
        const paths: string[] = []
        let failTurn = false
        vi.spyOn(globalThis, 'fetch').mockImplementation(async url => {
            const path = String(url); paths.push(path)
            if (failTurn && path.endsWith('/context')) throw new Error('synthetic Hub timeout')
            return new Response(JSON.stringify(path.endsWith('/context')
                ? { turnId: crypto.randomUUID(), rosterVersion: 2, roster: ['@manager'], unread: [] }
                : { rosterVersion: 2, roster: ['@manager'], unread: [] }), { status: 200 })
        })
        const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
        const invoke = () => runRoomClaudeHook(['UserPromptSubmit', '--room', roomId, '--member', memberId],
            Readable.from([JSON.stringify({ session_id: sessionId })]))
        try {
            await invoke() // stale lock from a killed hook is reclaimed
            expect(output).toHaveBeenCalledTimes(1)
            expect(statSync(turn).isFile()).toBe(true)
            mkdirSync(`${turn}.lock`)
            await invoke() // live lock cannot suppress existing Room context
            expect(output).toHaveBeenCalledTimes(2)
            expect(paths.at(-1)).toMatch(/\/context-only$/)
            rmSync(`${turn}.lock`, { recursive: true })
            failTurn = true
            await invoke() // an uncertain Hub turn request still returns context
            expect(output).toHaveBeenCalledTimes(3)
            expect(paths.at(-1)).toMatch(/\/context-only$/)
            expect(String(output.mock.calls[2]?.[0])).toContain('@manager')
        } finally {
            for (const [key, value] of [['TMUX_PANE', previous.pane], ['HAPI_HOME', previous.home],
                ['AGENT_ROOM_INTEGRATION_TOKEN_FILE', previous.token]] as const) {
                if (value === undefined) delete process.env[key]; else process.env[key] = value
            }
        }
    })

})
