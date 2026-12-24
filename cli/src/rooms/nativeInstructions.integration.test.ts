import { createServer } from 'node:http'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { query } from '@anthropic-ai/claude-agent-sdk'
import { nativeRoomQuery } from '@/claude/sdk/nativeRoomQuery'
import { CodexAppServerClient } from '@/codex/codexAppServerClient'
import { initializeSharedClient, resolveSharedCodex } from '@/codex/shared/launch'
import { assertRoomProtocolResumeIsCold, ensureRoomProtocol } from '@/codex/shared/roomProtocol'
import { PushableAsyncIterable } from '@/utils/PushableAsyncIterable'
import { NATIVE_ROOM_INSTRUCTIONS, NATIVE_ROOM_PROTOCOL_VERSION, withNativeRoomInstructions } from './nativeInstructions'

// Opt in explicitly. Real installed provider engines; private homes, fake keys,
// local model endpoint only. Check request bodies, never model obedience.
describe.skipIf(process.env.HAPI_RUN_ROOM_INSTRUCTION_TESTS !== '1')('native Room instruction lifecycle', () => {
    afterEach(() => vi.unstubAllEnvs())

    async function fixture(provider: 'claude' | 'codex') {
        const home = await mkdtemp('/private/tmp/room-instructions-')
        const requests: Record<string, any>[] = []
        const http = createServer((request, response) => {
            const chunks: Buffer[] = []
            request.on('data', chunk => chunks.push(Buffer.from(chunk)))
            request.on('end', () => {
                const body = JSON.parse(Buffer.concat(chunks).toString() || '{}')
                if (request.url?.includes('count_tokens')) {
                    response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ input_tokens: 100 })); return
                }
                if (!request.url?.startsWith('/v1/messages') && request.url !== '/v1/responses') {
                    response.writeHead(404).end(); return
                }
                requests.push(body)
                const id = randomUUID()
                const text = 'Private fixture summary. No Room rules are repeated in this summary.'
                const events = provider === 'claude' ? [
                    { type: 'message_start', message: { id: `msg_${id}`, type: 'message', role: 'assistant', content: [], model: body.model, stop_reason: null, stop_sequence: null, usage: { input_tokens: 100, output_tokens: 0 } } },
                    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
                    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
                    { type: 'content_block_stop', index: 0 },
                    { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 10 } },
                    { type: 'message_stop' }
                ] : [
                    { type: 'response.created', response: { id } },
                    { type: 'response.output_item.done', item: { type: 'message', role: 'assistant', id: `msg_${id}`, content: [{ type: 'output_text', text }] } },
                    { type: 'response.completed', response: { id, usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110 } } }
                ]
                response.writeHead(200, { 'Content-Type': 'text/event-stream' })
                response.end(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''))
            })
        })
        await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve))
        const base = `http://127.0.0.1:${(http.address() as { port: number }).port}/v1`
        vi.stubEnv('HOME', home)
        const config = join(home, provider); await mkdir(config)
        if (provider === 'claude') {
            vi.stubEnv('CLAUDE_CONFIG_DIR', config); vi.stubEnv('ANTHROPIC_BASE_URL', base.slice(0, -3))
            vi.stubEnv('ANTHROPIC_API_KEY', 'private-fixture'); vi.stubEnv('ANTHROPIC_AUTH_TOKEN', '')
            vi.stubEnv('CLAUDE_CODE_OAUTH_TOKEN', ''); vi.stubEnv('CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', '1')
            vi.stubEnv('CLAUDECODE', ''); vi.stubEnv('DISABLE_AUTOUPDATER', '1')
        } else {
            vi.stubEnv('CODEX_HOME', config)
            await writeFile(join(config, 'config.toml'), `model="mock-model"\nmodel_provider="fixture"\napproval_policy="never"\nsandbox_mode="read-only"\ncheck_for_update_on_startup=false\n[model_providers.fixture]\nname="Private fixture"\nbase_url="${base}"\nwire_api="responses"\nrequires_openai_auth=false\nsupports_websockets=false\nrequest_max_retries=0\nstream_max_retries=0\n[analytics]\nenabled=false\n[feedback]\nenabled=false\n`)
        }
        return { home, requests, close: async () => {
            await new Promise<void>(resolve => http.close(() => resolve()))
            await rm(home, { recursive: true, force: true })
        } }
    }
    function expectRules(requests: Record<string, any>[], systemOnly = false) {
        expect(requests.length).toBeGreaterThan(0)
        for (const request of requests) {
            const system = typeof request.system === 'string' ? request.system : (request.system ?? []).map((item: any) => item.text ?? '').join('\n')
            const content = systemOnly ? system : [request.instructions, ...(request.input ?? []).flatMap((item: any) => (item.content ?? []).map((part: any) => part.text ?? ''))].filter(Boolean).join('\n')
            expect(content).toContain(NATIVE_ROOM_INSTRUCTIONS)
            expect(content.split(`<agent_room_protocol version="${NATIVE_ROOM_PROTOCOL_VERSION}">`)).toHaveLength(2)
        }
    }

    it.each([false, true])('Claude actual system requests retain rules after compact/resume (adopt=%s)', async adopt => {
        const f = await fixture('claude'), id = randomUUID()
        const executable = process.env.HAPI_CLAUDE_PATH || '/Users/xavier/.local/bin/claude'
        async function managed(text: string, resume: boolean) {
            const start = f.requests.length, input = new PushableAsyncIterable<any>()
            input.push({ type: 'user', session_id: id, parent_tool_use_id: null, uuid: randomUUID(), message: { role: 'user', content: text } })
            const stream = nativeRoomQuery({ prompt: input, options: { cwd: f.home, ...(resume ? { resume: id } : {}), pathToClaudeCodeExecutable: executable, permissionMode: 'bypassPermissions', appendSystemPrompt: 'HOST_CUSTOM_INSTRUCTION' } }, id)
            let compacted = false, completed = false
            try {
                for await (const message of stream) {
                    if (message.subtype === 'compact_boundary') compacted = true
                    if (message.type === 'result') { expect(message.subtype).toBe('success'); completed = true; break }
                }
                expect(completed).toBe(true)
            } finally { input.end(); await stream.return?.() }
            return { requests: f.requests.slice(start), compacted }
        }
        try {
            if (adopt) {
                const seed = query({ prompt: 'Private external history', options: { cwd: f.home, sessionId: id, pathToClaudeCodeExecutable: executable, permissionMode: 'bypassPermissions', allowDangerouslySkipPermissions: true, systemPrompt: { type: 'preset', preset: 'claude_code', append: 'EXTERNAL_PRIOR_SYSTEM_RULE', snapshot: true } } })
                try { for await (const message of seed) if (message.type === 'result') break } finally { seed.close() }
            }
            const first = await managed('Private normal input', adopt)
            expectRules(first.requests, true)
            expect(JSON.stringify(first.requests)).toContain('HOST_CUSTOM_INSTRUCTION')
            expect((await managed('/compact', true)).compacted).toBe(true)
            expectRules((await managed('Private continued input', true)).requests, true)
        } finally { await f.close() }
    }, 30_000)

    it.each([false, true])('Codex actual developer requests retain rules after compact/cold resume (adopt=%s)', async adopt => {
        const f = await fixture('codex'), events: Array<{ method: string; params: any }> = []
        let client: CodexAppServerClient
        async function connect() {
            client = new CodexAppServerClient({ cwd: f.home, command: resolveSharedCodex() })
            client.setNotificationHandler((method, params) => events.push({ method, params }))
            await initializeSharedClient(client)
        }
        async function done(index: number) {
            await vi.waitFor(() => expect(events.slice(index).some(event => event.method === 'turn/completed' && event.params.turn.status === 'completed')).toBe(true), { timeout: 8_000 })
        }
        async function turn(id: string, text: string) {
            const start = f.requests.length, index = events.length
            await client.request('turn/start', { threadId: id, input: [{ type: 'text', text, text_elements: [] }] })
            await done(index); return f.requests.slice(start)
        }
        try {
            await connect()
            const original: any = await client!.request('thread/start', { cwd: f.home, developerInstructions: adopt ? 'EXTERNAL_PRIOR_SYSTEM_RULE' : withNativeRoomInstructions('HOST_CUSTOM_INSTRUCTION') })
            const id = original.thread.id
            if (adopt) {
                await turn(id, 'Private external history')
                // A loaded external thread ignores resume overrides: reject it.
                await expect(assertRoomProtocolResumeIsCold(client!, id)).rejects.toThrow('already loaded')
                await client!.disconnect(); await connect()
                await assertRoomProtocolResumeIsCold(client!, id)
                await client!.request('thread/resume', { threadId: id, developerInstructions: withNativeRoomInstructions('HOST_CUSTOM_INSTRUCTION') })
                await ensureRoomProtocol(client!, join(f.home, 'receipts'), 'private-hapi', id)
            }
            expectRules(await turn(id, 'Private normal input'))
            const index = events.length
            await client!.request('thread/compact/start', { threadId: id }); await done(index)
            expect(events.slice(index).some(event => event.method === 'item/completed' && event.params.item.type === 'contextCompaction')).toBe(true)
            expectRules(await turn(id, 'Private post-compact input'))
            await client!.disconnect(); await connect(); await assertRoomProtocolResumeIsCold(client!, id)
            await client!.request('thread/resume', { threadId: id, developerInstructions: withNativeRoomInstructions('HOST_CUSTOM_INSTRUCTION') })
            expectRules(await turn(id, 'Private cold-resume input'))
        } finally { await client!.disconnect(); await f.close() }
    }, 30_000)
})
