import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ApiSessionClient } from '@/api/apiSession'
import { existsSync, statSync } from 'node:fs'
import { request } from 'node:http'
import { claudeHapiMcpServerConfig, startHappyServer, toClaudeAllowedHapiMcpTools } from './startHappyServer'

function authorizedTransport(server: { url: string; token: string }): StreamableHTTPClientTransport {
    return new StreamableHTTPClientTransport(new URL(server.url), {
        requestInit: { headers: { Authorization: `Bearer ${server.token}` } }
    })
}

function rawStatus(url: string, headers: Record<string, string>): Promise<number> {
    return new Promise((resolve, reject) => {
        const req = request(url, {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers }
        }, (res) => { res.resume(); resolve(res.statusCode ?? 0) })
        req.on('error', reject)
        req.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {
            protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'probe', version: '1' }
        } }))
    })
}

type ToolResult = {
    content?: Array<{ type: string; text?: string }>
    isError?: boolean
}

describe('startHappyServer skill_lookup', () => {
    const originalHome = process.env.HOME
    let sandboxDir: string
    let workingDirectory: string
    let client: Client | null
    let stopServer: (() => void) | null
    let sendAgentMessage: ReturnType<typeof vi.fn>

    beforeEach(async () => {
        sandboxDir = await mkdtemp(join(tmpdir(), 'hapi-skill-mcp-'))
        workingDirectory = join(sandboxDir, 'repo')
        process.env.HOME = join(sandboxDir, 'home')
        await mkdir(join(workingDirectory, '.git'), { recursive: true })
        await mkdir(process.env.HOME, { recursive: true })
        client = null
        stopServer = null
    })

    afterEach(async () => {
        await client?.close()
        stopServer?.()
        if (originalHome === undefined) {
            delete process.env.HOME
        } else {
            process.env.HOME = originalHome
        }
        await rm(sandboxDir, { recursive: true, force: true })
    })

    async function connect(enableSkillLookup = true): Promise<Client> {
        sendAgentMessage = vi.fn()
        const sessionClient = {
            updateMetadata: vi.fn(),
            sendAgentMessage,
            sendClaudeSessionMessage: vi.fn()
        } as unknown as ApiSessionClient
        const server = await startHappyServer(sessionClient, enableSkillLookup
            ? {
                skillLookup: {
                    workingDirectory,
                    flavor: 'opencode'
                }
            }
            : {})
        stopServer = server.stop

        client = new Client(
            { name: 'hapi-skill-lookup-test', version: '1.0.0' },
            { capabilities: {} }
        )
        await client.connect(authorizedTransport(server))
        return client
    }

    it('returns a discovered SKILL.md body', async () => {
        const skillDir = join(workingDirectory, '.agents', 'skills', 'review')
        await mkdir(skillDir, { recursive: true })
        await writeFile(join(skillDir, 'SKILL.md'), [
            '---',
            'name: review',
            'description: Review changes safely',
            '---',
            '',
            '# Review instructions',
            '',
            'Inspect the diff before editing.'
        ].join('\n'))

        const mcp = await connect()
        const result = await mcp.callTool({
            name: 'skill_lookup',
            arguments: { name: 'review' }
        }) as ToolResult

        expect(result.isError).toBe(false)
        expect(result.content?.[0]?.text).toContain('Skill: review')
        expect(result.content?.[0]?.text).toContain('Description: Review changes safely')
        expect(result.content?.[0]?.text).toContain('# Review instructions')
    })

    it('returns a tool error for an unknown skill', async () => {
        const mcp = await connect()
        const result = await mcp.callTool({
            name: 'skill_lookup',
            arguments: { name: 'missing' }
        }) as ToolResult

        expect(result.isError).toBe(true)
        expect(result.content?.[0]?.text).toContain('Skill not found: missing')
    })

    it('does not expose the fallback tool to native-skill sessions', async () => {
        const mcp = await connect(false)
        const tools = await mcp.listTools()

        expect(tools.tools.map((tool) => tool.name)).toEqual([
            'change_title',
            'display_image',
            'display_video',
            'display_media',
        ])
    })

    it('describes display_image as user output rather than image input', async () => {
        const mcp = await connect(false)
        const tools = await mcp.listTools()
        const displayImage = tools.tools.find((tool) => tool.name === 'display_image')

        expect(displayImage?.description).toContain('human user')
        expect(displayImage?.description).toContain('does not provide image input to the model')
        expect(displayImage?.description).toContain('cannot be used to read, inspect, or analyze image contents')
    })

    it('displays audio through display_media and emits a generated media message', async () => {
        const path = join(sandboxDir, 'sample.wav')
        await writeFile(path, Buffer.from('RIFFxxxxWAVE'))
        const mcp = await connect(false)

        const result = await mcp.callTool({
            name: 'display_media',
            arguments: { path, title: 'sample.wav' }
        }) as ToolResult

        expect(result.isError).toBe(false)
        expect(result.content?.[0]?.text).toContain('Displayed media: sample.wav')
        expect(sendAgentMessage).toHaveBeenCalledWith(expect.objectContaining({
            type: 'generated-image',
            fileName: 'sample.wav',
            mimeType: 'audio/wav',
            source: { ingress: 'mcp', toolName: 'display_media' }
        }))
    })

    it('preserves the source extension when display_media title omits one', async () => {
        const path = join(sandboxDir, 'plan-a.zip')
        await writeFile(path, Buffer.from([0x50, 0x4b, 0x03, 0x04]))
        const mcp = await connect(false)

        const result = await mcp.callTool({
            name: 'display_media',
            arguments: { path, title: 'Cursor Plan A Markdown 导出' }
        }) as ToolResult

        expect(result.isError).toBe(false)
        expect(result.content?.[0]?.text).toContain('Displayed media: Cursor Plan A Markdown 导出.zip')
        expect(sendAgentMessage).toHaveBeenCalledWith(expect.objectContaining({
            type: 'generated-image',
            fileName: 'Cursor Plan A Markdown 导出.zip',
            mimeType: 'application/octet-stream',
            source: { ingress: 'mcp', toolName: 'display_media' }
        }))
    })

    it('does not expose change_title when native ACP titles are enabled', async () => {
        const sessionClient = {
            updateMetadata: vi.fn(),
            sendAgentMessage: vi.fn(),
            sendClaudeSessionMessage: vi.fn()
        } as unknown as ApiSessionClient
        const server = await startHappyServer(sessionClient, { enableChangeTitle: false })
        stopServer = server.stop
        const mcp = new Client({ name: 'hapi-test', version: '1.0.0' })
        client = mcp

        await mcp.connect(authorizedTransport(server))
        const tools = await mcp.listTools()

        expect(server.toolNames).toEqual(['display_image', 'display_video', 'display_media'])
        expect(tools.tools.map((tool) => tool.name)).toEqual([
            'display_image',
            'display_video',
            'display_media',
        ])
    })

})

describe('startHappyServer change_title', () => {
    let stopServer: (() => void) | null
    let client: Client | null

    afterEach(async () => {
        await client?.close()
        stopServer?.()
        client = null
        stopServer = null
    })

    async function connectChangeTitleServer(sessionClient: ApiSessionClient, options?: Parameters<typeof startHappyServer>[1]) {
        const server = await startHappyServer(sessionClient, options)
        stopServer = server.stop
        client = new Client(
            { name: 'hapi-change-title-test', version: '1.0.0' },
            { capabilities: {} }
        )
        await client.connect(authorizedTransport(server))
        return client
    }

    it('renames via metadata.name so spawn --name sessions update visibly', async () => {
        const updateMetadata = vi.fn()
        const sendClaudeSessionMessage = vi.fn()
        const sessionClient = {
            updateMetadata,
            sendAgentMessage: vi.fn(),
            sendClaudeSessionMessage
        } as unknown as ApiSessionClient

        const mcp = await connectChangeTitleServer(sessionClient)
        updateMetadata.mockClear()
        sendClaudeSessionMessage.mockClear()

        const result = await mcp.callTool({
            name: 'change_title',
            arguments: { title: '  Renamed triage peer  ' }
        }) as ToolResult

        expect(result.isError).toBe(false)
        expect(result.content?.[0]?.text).toContain('Successfully changed chat title to: "Renamed triage peer"')
        expect(updateMetadata).toHaveBeenCalledTimes(1)
        const handler = updateMetadata.mock.calls[0]?.[0] as (metadata: {
            path: string
            host: string
            name?: string
            summary?: { text: string }
        }) => {
            path: string
            host: string
            name?: string
            summary?: { text: string }
        }
        expect(handler({
            path: '/tmp',
            host: 'localhost',
            name: 'issue-triage-#54',
            summary: { text: 'stale' }
        })).toEqual({
            path: '/tmp',
            host: 'localhost',
            name: 'Renamed triage peer',
            summary: { text: 'stale' }
        })
        expect(sendClaudeSessionMessage).not.toHaveBeenCalled()
    })

    it('returns an error for blank titles instead of claiming success', async () => {
        const updateMetadata = vi.fn()
        const sessionClient = {
            updateMetadata,
            sendAgentMessage: vi.fn(),
            sendClaudeSessionMessage: vi.fn()
        } as unknown as ApiSessionClient

        const mcp = await connectChangeTitleServer(sessionClient)
        updateMetadata.mockClear()

        const result = await mcp.callTool({
            name: 'change_title',
            arguments: { title: '   ' }
        }) as ToolResult

        expect(result.isError).toBe(true)
        expect(result.content?.[0]?.text).toContain('Failed to change chat title')
        expect(updateMetadata).not.toHaveBeenCalled()
    })

    it('does not write titles when emitTitleSummary is disabled (Codex child isolation)', async () => {
        const updateMetadata = vi.fn()
        const sendClaudeSessionMessage = vi.fn()
        const sessionClient = {
            updateMetadata,
            sendAgentMessage: vi.fn(),
            sendClaudeSessionMessage
        } as unknown as ApiSessionClient

        const mcp = await connectChangeTitleServer(sessionClient, { emitTitleSummary: false })
        updateMetadata.mockClear()
        sendClaudeSessionMessage.mockClear()

        const result = await mcp.callTool({
            name: 'change_title',
            arguments: { title: 'Child Title' }
        }) as ToolResult

        expect(result.isError).toBe(false)
        expect(updateMetadata).not.toHaveBeenCalled()
        expect(sendClaudeSessionMessage).not.toHaveBeenCalled()
    })
})
describe('toClaudeAllowedHapiMcpTools', () => {
    it('keeps local-path and peer tools registered but out of Claude --allowedTools', () => {
        expect(toClaudeAllowedHapiMcpTools([
            'change_title',
            'display_image',
            'display_video',
            'display_media',
            'list_peers',
            'ping_peer',
            'inspect_peer',
            'skill_lookup'
        ])).toEqual([
            'mcp__hapi__change_title',
            'mcp__hapi__display_image',
            'mcp__hapi__list_peers',
            'mcp__hapi__skill_lookup'
        ])
        expect(toClaudeAllowedHapiMcpTools(['display_video'])).not.toContain('mcp__hapi__display_video')
        expect(toClaudeAllowedHapiMcpTools(['display_media'])).not.toContain('mcp__hapi__display_media')
    })
})

describe('startHappyServer loopback authentication', () => {
    let stop: (() => void) | null = null

    afterEach(() => {
        stop?.()
        stop = null
    })

    async function start() {
        const server = await startHappyServer({
            updateMetadata: vi.fn(),
            sendAgentMessage: vi.fn(),
            sendClaudeSessionMessage: vi.fn()
        } as unknown as ApiSessionClient)
        stop = server.stop
        return server
    }

    it('rejects requests without the bearer token, with a wrong token, or with a foreign Host', async () => {
        const server = await start()
        const port = new URL(server.url).port
        expect(await rawStatus(server.url, {})).toBe(401)
        expect(await rawStatus(server.url, { authorization: 'Bearer wrong' })).toBe(401)
        expect(await rawStatus(server.url, { authorization: `Bearer ${server.token}`, host: `evil.example:${port}` })).toBe(401)
        expect(await rawStatus(server.url, { authorization: `Bearer ${server.token}`, host: `localhost:${port}` })).toBe(200)
        expect(await rawStatus(server.url, { authorization: `Bearer ${server.token}` })).toBe(200)
    })

    it('publishes only the token-free URL and gives the bridge a private token file', async () => {
        const updateMetadata = vi.fn()
        const server = await startHappyServer({
            updateMetadata,
            sendAgentMessage: vi.fn(),
            sendClaudeSessionMessage: vi.fn()
        } as unknown as ApiSessionClient)
        stop = server.stop
        const metadata = updateMetadata.mock.calls[0]?.[0]({}) as { hapiMcpUrl: string }
        expect(metadata.hapiMcpUrl).toBe(server.url)
        expect(metadata.hapiMcpUrl).not.toContain(server.token)

        const tokenFile = server.bridgeTokenFile()
        expect(tokenFile).not.toContain(server.token)
        expect(statSync(tokenFile).mode & 0o777).toBe(0o600)
        expect(statSync(join(tokenFile, '..')).mode & 0o777).toBe(0o700)
        server.stop()
        stop = null
        expect(existsSync(tokenFile)).toBe(false)
    })

    it('gives Claude an env-expanded header instead of the literal token', () => {
        expect(claudeHapiMcpServerConfig('http://127.0.0.1:1/')).toEqual({
            type: 'http',
            url: 'http://127.0.0.1:1/',
            headers: { Authorization: 'Bearer ${HAPI_MCP_AUTH_TOKEN}' }
        })
    })
})
