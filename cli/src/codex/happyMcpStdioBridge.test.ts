import { beforeEach, describe, expect, it, vi } from 'vitest'

type ToolHandler = (args: Record<string, unknown>) => Promise<unknown>

const harness = vi.hoisted(() => ({
    tools: new Map<string, ToolHandler>(),
    configs: new Map<string, Record<string, unknown>>(),
    transports: [] as Array<{ url: string; options: unknown }>,
    callTool: vi.fn(async (_request: unknown) => ({
        content: [{ type: 'text', text: 'forwarded' }],
        isError: false
    }))
}))

vi.mock('@modelcontextprotocol/sdk/server/mcp.js', () => ({
    McpServer: class {
        async close(): Promise<void> {}
        registerTool(name: string, config: Record<string, unknown>, handler: ToolHandler): void {
            harness.tools.set(name, handler)
            harness.configs.set(name, config)
        }

        async connect(): Promise<void> {}
    }
}))

vi.mock('@modelcontextprotocol/sdk/server/stdio.js', () => ({
    StdioServerTransport: class {}
}))

vi.mock('@modelcontextprotocol/sdk/client/index.js', () => ({
    Client: class {
        async connect(): Promise<void> {}

        setNotificationHandler():void {}

        async listTools() {return {tools:NATIVE_ROOM_MCP_TOOL_NAMES.map(name=>({name,inputSchema:z.toJSONSchema(ROOM_TOOL_SCHEMAS[name])}))}}

        async callTool(request: unknown): Promise<unknown> {
            return harness.callTool(request)
        }
    }
}))

vi.mock('@modelcontextprotocol/sdk/client/streamableHttp.js', () => ({
    StreamableHTTPClientTransport: class {
        constructor(url: URL, options?: unknown) {
            harness.transports.push({ url: url.toString(), options })
        }
    }
}))

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runHappyMcpStdioBridge } from './happyMcpStdioBridge'
import { NATIVE_ROOM_MCP_TOOL_NAMES, ROOM_TOOL_SCHEMAS } from '@/rooms/roomMcp'
import {z} from 'zod'

describe('runHappyMcpStdioBridge tool forwarding', () => {
    beforeEach(() => {
        harness.tools.clear()
        harness.configs.clear()
        harness.callTool.mockClear()
        harness.transports.length = 0
    })

    it('sends the bearer token from --token-file and never needs it in argv', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'hapi-mcp-bridge-'))
        try {
            const tokenFile = join(dir, 'token')
            writeFileSync(tokenFile, 'bridge-test-token\n', { mode: 0o600 })
            await runHappyMcpStdioBridge(['--url', 'http://127.0.0.1:43006', '--token-file', tokenFile, '--tools', 'change_title'])
            await harness.tools.get('change_title')?.({ title: 'x' })
            expect(harness.transports).toEqual([{
                url: 'http://127.0.0.1:43006/',
                options: { requestInit: { headers: { Authorization: 'Bearer bridge-test-token' } } }
            }])
        } finally {
            rmSync(dir, { recursive: true, force: true })
        }
    })

    it('connects without a token header for a server started by an older wrapper', async () => {
        await runHappyMcpStdioBridge(['--url', 'http://127.0.0.1:43006', '--tools', 'change_title'])
        await harness.tools.get('change_title')?.({ title: 'x' })
        expect(harness.transports).toEqual([{ url: 'http://127.0.0.1:43006/', options: undefined }])
    })

    it('describes display_image as user output rather than image input', async () => {
        await runHappyMcpStdioBridge([
            '--url',
            'http://127.0.0.1:43006',
            '--tools',
            'display_image'
        ])

        const description = harness.configs.get('display_image')?.description
        expect(description).toContain('human user')
        expect(description).toContain('does not provide image input to the model')
        expect(description).toContain('cannot be used to read, inspect, or analyze image contents')
    })

    it('registers and forwards skill_lookup when the HTTP server enables it', async () => {
        await runHappyMcpStdioBridge([
            '--url',
            'http://127.0.0.1:43006',
            '--tools',
            'change_title,display_image,display_video,display_media,skill_lookup'
        ])

        expect([...harness.tools.keys()]).toEqual([
            'change_title',
            'display_image',
            'display_video',
            'display_media',
            'skill_lookup'
        ])

        const handler = harness.tools.get('skill_lookup')
        expect(handler).toBeDefined()
        await expect(handler?.({ name: 'review' })).resolves.toEqual({
            content: [{ type: 'text', text: 'forwarded' }],
            isError: false
        })
        expect(harness.callTool).toHaveBeenCalledWith({
            name: 'skill_lookup',
            arguments: { name: 'review' }
        })
    })

    it('keeps skill_lookup hidden when the upstream HTTP server does not enable it', async () => {
        await runHappyMcpStdioBridge([
            '--url',
            'http://127.0.0.1:43006',
            '--tools',
            'change_title,display_image,display_video'
        ])

        expect([...harness.tools.keys()]).toEqual(['change_title', 'display_image', 'display_video'])
    })

    it('exposes the native Room tool contract over stdio and forwards room_post', async () => {
        await runHappyMcpStdioBridge([
            '--url', 'http://127.0.0.1:43006', '--tools',
            'change_title,room_read,room_members,room_status,room_post,room_create_agent'
        ])

        expect(new Set(harness.tools.keys())).toEqual(new Set([
            'change_title', 'room_read', 'room_members', 'room_status', 'room_post', 'room_create_agent'
        ]))
        const args = { commandId: '11111111-1111-4111-8111-111111111111',
            text: 'Ready [仅通知]', recipientIds: [], replyToEventId: null }
        expect(harness.configs.get('room_post')?.inputSchema).toBeDefined()
        await expect(harness.tools.get('room_post')?.(args)).resolves.toEqual({
            content: [{ type: 'text', text: 'forwarded' }], isError: false
        })
        expect(harness.callTool).toHaveBeenCalledWith({ name: 'room_post', arguments: args })
    })

    it('does not omit any native Room MCP tool passed by the HTTP bridge', async () => {
        await runHappyMcpStdioBridge([
            '--url', 'http://127.0.0.1:43006', '--tools', NATIVE_ROOM_MCP_TOOL_NAMES.join(',')
        ])
        expect([...harness.tools.keys()]).toEqual([...NATIVE_ROOM_MCP_TOOL_NAMES])
    })

    it('forwards display_media arguments unchanged', async () => {
        await runHappyMcpStdioBridge([
            '--url',
            'http://127.0.0.1:43006',
            '--tools',
            'display_media'
        ])

        const handler = harness.tools.get('display_media')
        await expect(handler?.({ path: '/tmp/sample.wav', title: 'sample.wav' })).resolves.toEqual({
            content: [{ type: 'text', text: 'forwarded' }],
            isError: false
        })
        expect(harness.callTool).toHaveBeenCalledWith({
            name: 'display_media',
            arguments: { path: '/tmp/sample.wav', title: 'sample.wav' }
        })
    })

    it('registers ping_peer when included in --tools', async () => {
        await runHappyMcpStdioBridge([
            '--url',
            'http://127.0.0.1:43006',
            '--tools',
            'change_title,display_image,display_video,display_media,ping_peer'
        ])

        expect([...harness.tools.keys()]).toEqual([
            'change_title',
            'display_image',
            'display_video',
            'display_media',
            'ping_peer'
        ])
    })

    it('registers inspect_peer when included in --tools', async () => {
        await runHappyMcpStdioBridge([
            '--url',
            'http://127.0.0.1:43006',
            '--tools',
            'change_title,display_image,display_video,display_media,ping_peer,inspect_peer'
        ])

        expect([...harness.tools.keys()]).toEqual([
            'change_title',
            'display_image',
            'display_video',
            'display_media',
            'ping_peer',
            'inspect_peer'
        ])
    })
    it('registers list_peers when included in --tools', async () => {
        await runHappyMcpStdioBridge([
            '--url',
            'http://127.0.0.1:43006',
            '--tools',
            'change_title,display_image,display_video,display_media,list_peers,ping_peer,inspect_peer'
        ])

        expect([...harness.tools.keys()]).toEqual([
            'change_title',
            'display_image',
            'display_video',
            'display_media',
            'ping_peer',
            'inspect_peer',
            'list_peers',
        ])
    })

})
