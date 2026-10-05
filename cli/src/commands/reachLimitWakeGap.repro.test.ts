import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { runRoomClaudeHook } from './roomClaudeHook'

// Reviewer reproduction (not part of the candidate): a Room delivery woken through the
// Stop-hook waiter (exit code 2) is a new model turn with no UserPromptSubmit of its own.
const dirs: string[] = []
afterEach(() => { vi.restoreAllMocks(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

describe('reach-limit evidence on the Room wake path', () => {
    it('reports a rate limit hit while processing a Room-woken turn', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'room-claude-wake-gap-')); dirs.push(dir)
        const token = join(dir, 'token'); writeFileSync(token, 'probe-token\n')
        const previous = { pane: process.env.TMUX_PANE, home: process.env.HAPI_HOME, token: process.env.AGENT_ROOM_INTEGRATION_TOKEN_FILE }
        process.env.TMUX_PANE = '%21'; process.env.HAPI_HOME = dir; process.env.AGENT_ROOM_INTEGRATION_TOKEN_FILE = token
        const roomId = crypto.randomUUID(), memberId = crypto.randomUUID(), turnId = crypto.randomUUID()
        const calls: Array<{ url: string; body: Record<string, unknown> }> = []
        vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
            const path = String(url)
            calls.push({ url: path, body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown> })
            const body = path.endsWith('/context') ? { turnId, rosterVersion: 1, roster: [], unread: [] }
                : path.endsWith('/waiter/register') ? { expiresAt: Date.now() + 5_000 }
                : path.endsWith('/waiter/poll') ? { state: 'wake', eventId: crypto.randomUUID(), turnId: crypto.randomUUID() }
                : { changed: true }
            return new Response(JSON.stringify(body), { status: 200 })
        })
        vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
        vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
        try {
            const args = (event: string) => [event, '--room', roomId, '--member', memberId]
            const input = (data: Record<string, unknown>) => Readable.from([JSON.stringify({ session_id: 'session-1', ...data })])
            await runRoomClaudeHook(args('UserPromptSubmit'), input({}))          // human prompt: turn bound
            await runRoomClaudeHook(args('Stop'), input({}))                      // turn ends; waiter wakes for a Room message
            expect(process.exitCode).toBe(2)                                     // Claude now runs the Room-delivered turn
            process.exitCode = 0
            await runRoomClaudeHook(args('StopFailure'), input({ error: 'rate_limit' })) // that turn hits the limit
            const limitReports = calls.filter(call => call.url.endsWith('/turn-end') && call.body.outcome === 'rate_limit')
            expect(limitReports).toHaveLength(1)
        } finally {
            process.exitCode = 0
            for (const [key, value] of [['TMUX_PANE', previous.pane], ['HAPI_HOME', previous.home], ['AGENT_ROOM_INTEGRATION_TOKEN_FILE', previous.token]] as const) {
                if (value === undefined) delete process.env[key]; else process.env[key] = value
            }
        }
    })
})
