import { describe, expect, it } from 'bun:test'
import { codexRemoteCommandMatches, parseWebTerminalInventory, pasteWebTerminalText, WebTerminalKnownFailure, type WebTerminalInventoryConfig } from './webTerminalInventory'

describe('Web Terminal agent inventory', () => {
    it('preserves a multiline message as one bracketed paste with an isolated buffer before submitting it once', async () => {
        const calls: Array<{ argv: string[]; input?: string }> = []
        const config: WebTerminalInventoryConfig = { databasePath: '', terminalUrl: '', tmuxBin: 'tmux', tmuxSocket: 'test', activeWithinSeconds: 90 }
        const pauses: number[] = []
        await pasteWebTerminalText('wt-claude', '[Agent Room: Test]\n@claude hello', config, async (argv, input) => {
            calls.push({ argv, input: input ? new TextDecoder().decode(input) : undefined })
            return { exitCode: 0 }
        }, async ms => { pauses.push(ms) })
        expect(calls[0]?.argv.slice(0, 6)).toEqual(['tmux', '-L', 'test', 'load-buffer', '-b', calls[0]?.argv[5]])
        const buffer = calls[0]?.argv[5]
        expect(buffer).toMatch(/^agentroom-[0-9a-f-]+$/)
        expect(calls).toEqual([
            { argv: ['tmux', '-L', 'test', 'load-buffer', '-b', buffer, '-'], input: '[Agent Room: Test]\n@claude hello' },
            { argv: ['tmux', '-L', 'test', 'paste-buffer', '-dpr', '-b', buffer, '-t', 'wt-claude'], input: undefined },
            { argv: ['tmux', '-L', 'test', 'send-keys', '-t', 'wt-claude', 'Enter'], input: undefined }
        ])
        expect(pauses).toEqual([300])
    })
    it('classifies buffer preparation failure before any paste as safe to retry', async () => {
        const config: WebTerminalInventoryConfig = { databasePath: '', terminalUrl: '', tmuxBin: 'tmux', tmuxSocket: 'test', activeWithinSeconds: 15 }
        const calls: string[][] = []
        await expect(pasteWebTerminalText('wt-codex', 'hello', config, async argv => {
            calls.push(argv)
            return { exitCode: 1 }
        })).rejects.toBeInstanceOf(WebTerminalKnownFailure)
        expect(calls).toHaveLength(1)
        expect(calls[0]).toContain('load-buffer')
    })
    it('discovers actual agent descendants and derives live terminal links without guessing a model', () => {
        const rows = [{ tab_id: 'tab-one', tmux_session: 'wt-one', tab_title: 'Research agent', tab_cwd: '/old', workspace_id: 'ws-one', workspace_title: 'Research' }]
        const items = parseWebTerminalInventory(
            rows,
            'wt-one|990|0',
            'wt-one|100|/work/research|0',
            '100 1 /bin/zsh\n101 100 codex --yolo',
            'https://terminal.example', 90, 1000
        )
        expect(items).toHaveLength(1)
        expect(items[0]).toMatchObject({
            source: 'web-terminal', provider: 'codex', pid: 101, directory: '/work/research',
            terminalTabId: 'tab-one', terminalWorkspaceTitle: 'Research', activity: 'working', model: null
        })
        expect(items[0]?.terminalUrl).toBe('https://terminal.example/?tab=tab-one')
    })

    it('discovers a Codex process that is itself the tmux pane process', () => {
        const rows = [{ tab_id: 'tab-root', tmux_session: 'wt-root', tab_title: 'Remote agent', tab_cwd: '/work', workspace_id: 'ws', workspace_title: 'Work' }]
        const items = parseWebTerminalInventory(rows, 'wt-root|990|0', 'wt-root|100|/work|0',
            '100 1 /Users/test/.local/bin/codex --remote unix:///tmp/Agent Room/app-server.sock', 'https://terminal.example', 90, 1000)
        expect(items).toHaveLength(1)
        expect(items[0]).toMatchObject({ provider: 'codex', pid: 100, directory: '/work' })
    })

    it('matches an exact remote socket path even when macOS ps prints spaces without quotes', () => {
        const socket = '/Users/test/Library/Application Support/AgentRoom/codex-app-server/app-server.sock'
        expect(codexRemoteCommandMatches(`/Users/test/.local/bin/codex --remote unix://${socket}`, socket)).toBe(true)
        expect(codexRemoteCommandMatches(`/Users/test/.local/bin/codex --remote unix://${socket} -C /work`, socket)).toBe(true)
        expect(codexRemoteCommandMatches(`/Users/test/.local/bin/codex --remote unix://${socket}-other`, socket)).toBe(false)
        expect(codexRemoteCommandMatches('/Users/test/.local/bin/codex --remote unix:///tmp/other.sock', socket)).toBe(false)
    })

    it('ignores ordinary shells and reports an observed model flag', () => {
        const rows = [
            { tab_id: 'tab-shell', tmux_session: 'wt-shell', tab_title: 'Shell', tab_cwd: '/', workspace_id: 'ws', workspace_title: 'Tools' },
            { tab_id: 'tab-agent', tmux_session: 'wt-agent', tab_title: 'Reviewer', tab_cwd: '/review', workspace_id: 'ws', workspace_title: 'Tools' }
        ]
        const items = parseWebTerminalInventory(rows, 'wt-shell|100|0\nwt-agent|100|0', 'wt-shell|10|/|0\nwt-agent|20|/review|0', '10 1 /bin/zsh\n20 1 /bin/zsh\n21 20 claude --model sonnet', 'https://terminal.example', 10, 1000)
        expect(items).toHaveLength(1)
        expect(items[0]).toMatchObject({ provider: 'claude', model: 'sonnet', activity: 'idle' })
    })

    it('does not mistake an attached idle browser for a working agent', () => {
        const rows = [{ tab_id: 'tab-idle', tmux_session: 'wt-idle', tab_title: 'Idle Codex', tab_cwd: '/', workspace_id: 'ws', workspace_title: 'Research' }]
        const items = parseWebTerminalInventory(rows, 'wt-idle|100|1', 'wt-idle|20|/|0', '20 1 /bin/zsh\n21 20 codex', 'https://terminal.example', 90, 1000)
        expect(items[0]?.activity).toBe('idle')
    })
})
