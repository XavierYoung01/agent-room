import { Database } from 'bun:sqlite'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { RoomAgentInventoryItem } from '@hapi/protocol/rooms'
import { TerminalActivityTracker } from './terminalActivity'

export type TerminalRow = {
    tab_id: string
    tmux_session: string
    tab_title: string
    tab_cwd: string | null
    workspace_id: string
    workspace_title: string
}

type ProcessEntry = { ppid: number; executable: string; args: string }

export type WebTerminalInventoryConfig = {
    databasePath: string
    terminalUrl: string
    tmuxBin: string
    tmuxSocket: string
    activeWithinSeconds: number
}

export function webTerminalInventoryConfig(): WebTerminalInventoryConfig {
    return {
        databasePath: process.env.WEB_TERMINAL_DB ?? join(homedir(), 'Projects/web-services/web-terminal-tmux/data/terminal.db'),
        terminalUrl: process.env.WEB_TERMINAL_URL ?? 'https://terminal.yjwspace.win',
        tmuxBin: process.env.WEB_TERMINAL_TMUX_BIN ?? '/opt/homebrew/bin/tmux',
        tmuxSocket: process.env.WEB_TERMINAL_TMUX_SOCKET ?? 'web-terminal',
        activeWithinSeconds: Number(process.env.WEB_TERMINAL_ACTIVE_SECONDS ?? 15)
    }
}

function commandOutput(argv: string[]): string {
    const result = Bun.spawnSync(argv, { stdout: 'pipe', stderr: 'ignore' })
    return result.exitCode === 0 ? result.stdout.toString() : ''
}

async function commandOutputAsync(argv: string[]): Promise<string> {
    try {
        const child = Bun.spawn(argv, { stdout: 'pipe', stderr: 'ignore' })
        const [output, exitCode] = await Promise.all([new Response(child.stdout).text(), child.exited])
        return exitCode === 0 ? output : ''
    } catch { return '' }
}

function processTable(output: string): Map<number, ProcessEntry> {
    const table = new Map<number, ProcessEntry>()
    for (const line of output.split('\n')) {
        const match = line.match(/^\s*(\d+)\s+(\d+)\s+(.+)$/)
        if (!match) continue
        const args = match[3]!.trim()
        const executable = args.split(/\s+/, 1)[0]!.split('/').at(-1)?.toLowerCase() ?? ''
        table.set(Number(match[1]), { ppid: Number(match[2]), executable, args })
    }
    return table
}

function descendants(table: Map<number, ProcessEntry>, root: number): number[] {
    const children = new Map<number, number[]>()
    for (const [pid, entry] of table) children.set(entry.ppid, [...(children.get(entry.ppid) ?? []), pid])
    const found: number[] = [], queue = [...(children.get(root) ?? [])], seen = new Set([root])
    while (queue.length) {
        const pid = queue.shift()!
        if (seen.has(pid)) continue
        seen.add(pid); found.push(pid); queue.push(...(children.get(pid) ?? []))
    }
    return found
}

function detectModel(args: string): string | null {
    const parts = args.split(/\s+/)
    for (let index = 0; index < parts.length; index++) {
        if ((parts[index] === '--model' || parts[index] === '-m') && parts[index + 1]) return parts[index + 1]!
        if (parts[index]?.startsWith('--model=')) return parts[index]!.slice('--model='.length) || null
    }
    return null
}

export function parseWebTerminalInventory(
    rows: TerminalRow[], sessionOutput: string, paneOutput: string, psOutput: string,
    terminalUrl: string, activeWithinSeconds: number, nowSeconds = Math.floor(Date.now() / 1000)
): RoomAgentInventoryItem[] {
    const sessions = new Map<string, { activity: number }>()
    for (const line of sessionOutput.split('\n')) {
        const [name, activity] = line.split('|')
        if (name) sessions.set(name, { activity: Number(activity) || 0 })
    }
    const panes = new Map<string, { pid: number; directory: string | null; dead: boolean }>()
    for (const line of paneOutput.split('\n')) {
        const [name, pid, directory, dead] = line.split('|')
        if (name && /^\d+$/.test(pid ?? '')) panes.set(name, { pid: Number(pid), directory: directory || null, dead: dead === '1' })
    }
    const processes = processTable(psOutput)
    const result: RoomAgentInventoryItem[] = []
    for (const row of rows) {
        const session = sessions.get(row.tmux_session), pane = panes.get(row.tmux_session)
        if (!session || !pane || pane.dead) continue
        let agent: { provider: 'claude' | 'codex'; pid: number; model: string | null } | null = null
        for (const pid of [pane.pid, ...descendants(processes, pane.pid)]) {
            const entry = processes.get(pid)
            if (entry?.executable === 'claude' || entry?.executable === 'codex') {
                agent = { provider: entry.executable, pid, model: detectModel(entry.args) }
                break
            }
        }
        if (!agent) continue
        const url = new URL(terminalUrl)
        url.searchParams.set('tab', row.tab_id)
        // window_activity advances when the pane produces output, including
        // while detached. session_activity only tracks use of the session.
        // This is an output-recency hint, not proof of model work.
        const active = session.activity > 0 && nowSeconds - session.activity <= activeWithinSeconds
        result.push({
            id: `web-terminal:${row.tab_id}`, source: 'web-terminal', provider: agent.provider,
            hapiSessionId: null, nativeSessionId: null, machineId: `web-terminal:${row.tab_id}`,
            host: 'local', pid: agent.pid, processStartedAt: null,
            directory: pane.directory ?? row.tab_cwd, label: row.tab_title,
            state: 'connected', identityConfidence: 'inferred', roomId: null,
            capabilities: { message: 'inferred', interrupt: 'unavailable', resume: 'exact', takeover: 'exact' },
            terminalTabId: row.tab_id, terminalWorkspaceId: row.workspace_id,
            terminalWorkspaceTitle: row.workspace_title, terminalUrl: url.toString(),
            activity: active ? 'working' : 'idle', activitySource: 'inferred', observedAt: Date.now(), lastActivityAt: session.activity ? session.activity * 1000 : null,
            model: agent.model
        })
    }
    return result.sort((a, b) => Number(b.activity === 'working') - Number(a.activity === 'working') || (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0))
}

function terminalRows(databasePath: string): TerminalRow[] {
    const db = new Database(databasePath, { readonly: true })
    try {
        return db.query(`SELECT t.id tab_id, t.tmux_session, t.title tab_title, t.cwd tab_cwd,
            w.id workspace_id, w.title workspace_title
            FROM tabs t JOIN workspaces w ON w.id=t.workspace_id ORDER BY w.position, t.position`).all() as TerminalRow[]
    } finally { db.close() }
}

export function webTerminalAgentInventory(config = webTerminalInventoryConfig()): RoomAgentInventoryItem[] {
    const base = [config.tmuxBin, '-L', config.tmuxSocket]
    const rows = terminalRows(config.databasePath)
    const sessions = commandOutput([...base, 'list-sessions', '-F', '#{session_name}|#{window_activity}|#{window_width}x#{window_height}'])
    const items = parseWebTerminalInventory(
        rows,
        sessions,
        commandOutput([...base, 'list-panes', '-a', '-F', '#{session_name}|#{pane_pid}|#{pane_current_path}|#{pane_dead}']),
        commandOutput(['/bin/ps', '-axo', 'pid=,ppid=,args=']),
        config.terminalUrl, config.activeWithinSeconds
    )
    const sessionByName = new Map(sessions.split('\n').map(line => {
        const [name, outputAt, geometry] = line.split('|')
        return [name, { outputAt: Number(outputAt) || 0, geometry: geometry ?? '' }] as const
    }))
    const rowByTab = new Map(rows.map(row => [row.tab_id, row]))
    const now = Date.now()
    for (const item of items) {
        const tabId = item.terminalTabId
        const row = tabId ? rowByTab.get(tabId) : null
        const session = row ? sessionByName.get(row.tmux_session) : null
        if (!tabId || !row || !session) continue
        if (terminalActivity.needsScreen(tabId, session.outputAt, session.geometry)) {
            const screen = commandOutput([...base, 'capture-pane', '-p', '-J', '-S', '-80', '-t', row.tmux_session])
            terminalActivity.observe({ tabId, outputAt: session.outputAt, geometry: session.geometry, screen, observedAt: now })
        }
        const last = terminalActivity.lastMeaningfulAt(tabId)
        item.activity = last !== null && now - last <= config.activeWithinSeconds * 1000 ? 'working' : 'idle'
        item.lastActivityAt = last
    }
    return items.sort((a, b) => Number(b.activity === 'working') - Number(a.activity === 'working') || (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0))
}

const terminalActivity = new TerminalActivityTracker()

let cachedInventory: { key: string; expiresAt: number; promise: Promise<RoomAgentInventoryItem[]> } | null = null

// One asynchronous inventory sweep is shared by all Room viewers. The legacy
// synchronous function above remains for infrequent Manager provisioning.
export function webTerminalAgentInventoryCached(config = webTerminalInventoryConfig(), forceRefresh = false): Promise<RoomAgentInventoryItem[]> {
    const key = `${config.databasePath}|${config.tmuxBin}|${config.tmuxSocket}|${config.activeWithinSeconds}`
    if (!forceRefresh && cachedInventory?.key === key && Date.now() < cachedInventory.expiresAt) return cachedInventory.promise
    const promise = (async () => {
        const base = [config.tmuxBin, '-L', config.tmuxSocket]
        const rows = terminalRows(config.databasePath)
        const [sessions, panes, processes] = await Promise.all([
            commandOutputAsync([...base, 'list-sessions', '-F', '#{session_name}|#{window_activity}|#{window_width}x#{window_height}']),
            commandOutputAsync([...base, 'list-panes', '-a', '-F', '#{session_name}|#{pane_pid}|#{pane_current_path}|#{pane_dead}']),
            commandOutputAsync(['/bin/ps', '-axo', 'pid=,ppid=,args='])
        ])
        const items = parseWebTerminalInventory(rows, sessions, panes, processes, config.terminalUrl, config.activeWithinSeconds)
        const sessionByName = new Map(sessions.split('\n').map(line => {
            const [name, outputAt, geometry] = line.split('|')
            return [name, { outputAt: Number(outputAt) || 0, geometry: geometry ?? '' }] as const
        }))
        const rowByTab = new Map(rows.map(row => [row.tab_id, row]))
        const now = Date.now()
        await Promise.all(items.map(async item => {
            const tabId = item.terminalTabId
            const row = tabId ? rowByTab.get(tabId) : null
            const session = row ? sessionByName.get(row.tmux_session) : null
            if (!tabId || !row || !session) return
            if (terminalActivity.needsScreen(tabId, session.outputAt, session.geometry)) {
                const screen = await commandOutputAsync([...base, 'capture-pane', '-p', '-J', '-S', '-80', '-t', row.tmux_session])
                terminalActivity.observe({ tabId, outputAt: session.outputAt, geometry: session.geometry, screen, observedAt: now })
            }
            const last = terminalActivity.lastMeaningfulAt(tabId)
            item.activity = last !== null && now - last <= config.activeWithinSeconds * 1000 ? 'working' : 'idle'
            item.lastActivityAt = last
        }))
        return items.sort((a, b) => Number(b.activity === 'working') - Number(a.activity === 'working') || (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0))
    })()
    cachedInventory = { key, expiresAt: Date.now() + 2_000, promise }
    void promise.catch(() => { if (cachedInventory?.promise === promise) cachedInventory = null })
    return promise
}

export function resolveWebTerminalTab(tabId: string, config = webTerminalInventoryConfig()): TerminalRow | null {
    return terminalRows(config.databasePath).find(row => row.tab_id === tabId) ?? null
}

/** Confirm that the selected tab contains a Codex TUI attached to this private App Server. */
export async function webTerminalHasRemoteCodex(tabId: string, socketPath: string, config = webTerminalInventoryConfig()): Promise<boolean> {
    const tab = resolveWebTerminalTab(tabId, config)
    if (!tab) return false
    const [pane, processes] = await Promise.all([
        commandOutputAsync([config.tmuxBin, '-L', config.tmuxSocket, 'display-message', '-p', '-t', tab.tmux_session, '#{pane_pid}']),
        commandOutputAsync(['/bin/ps', '-axo', 'pid=,ppid=,args='])
    ])
    const root = Number(pane.trim())
    if (!Number.isSafeInteger(root) || root <= 0) return false
    const table = processTable(processes)
    return [root, ...descendants(table, root)].some(pid => {
        const process = table.get(pid)
        return process?.executable === 'codex' && codexRemoteCommandMatches(process.args, socketPath)
    })
}

export function codexRemoteCommandMatches(args: string, socketPath: string): boolean {
    // macOS ps joins argv with spaces and does not quote an argument whose
    // socket path contains "Application Support". Match the full known URI,
    // followed only by end-of-command or another recognized Codex flag.
    const marker = ` --remote unix://${socketPath}`
    const index = args.indexOf(marker)
    if (index < 0) return false
    const suffix = args.slice(index + marker.length)
    return suffix === '' || /^\s+(?:-C|-s|-a|-m|--cd|--sandbox|--ask-for-approval|--model)(?:\s|=)/.test(suffix)
}

export async function captureWebTerminalScreen(tabId: string, config = webTerminalInventoryConfig()): Promise<{ text: string; ansi: string; cols: number; rows: number; cursorX: number; cursorY: number; capturedAt: number }> {
    const tab = resolveWebTerminalTab(tabId, config)
    if (!tab) throw new Error('Web Terminal tab no longer exists')
    const base = [config.tmuxBin, '-L', config.tmuxSocket]
    const [text, ansi, dimensions] = await Promise.all([
        commandOutputAsync([...base, 'capture-pane', '-p', '-J', '-t', tab.tmux_session]),
        commandOutputAsync([...base, 'capture-pane', '-p', '-e', '-t', tab.tmux_session]),
        commandOutputAsync([...base, 'display-message', '-p', '-t', tab.tmux_session, '#{pane_width}|#{pane_height}|#{pane_cursor_x}|#{pane_cursor_y}'])
    ])
    const [cols, rows, cursorX, cursorY] = dimensions.trim().split('|').map(Number)
    if (!cols || !rows) throw new Error('Web Terminal session is not running')
    return { text: text.slice(-65_536), ansi: ansi.slice(-65_536), cols, rows, cursorX: cursorX ?? 0, cursorY: cursorY ?? 0, capturedAt: Date.now() }
}

type TmuxCommandResult = { exitCode: number }
type TmuxCommand = (argv: string[], input?: Uint8Array) => Promise<TmuxCommandResult>

export class WebTerminalKnownFailure extends Error {}

async function tmuxCommand(argv: string[], input?: Uint8Array): Promise<TmuxCommandResult> {
    const child = Bun.spawn(argv, { stdin: input ?? 'ignore', stdout: 'ignore', stderr: 'ignore' })
    return { exitCode: await child.exited }
}

export async function pasteWebTerminalText(session: string, text: string, config: WebTerminalInventoryConfig, run: TmuxCommand = tmuxCommand, pause = (ms: number) => Bun.sleep(ms)): Promise<void> {
    const base = [config.tmuxBin, '-L', config.tmuxSocket]
    const buffer = `agentroom-${crypto.randomUUID()}`
    try {
        if ((await run([...base, 'load-buffer', '-b', buffer, '-'], new TextEncoder().encode(text))).exitCode !== 0) throw new WebTerminalKnownFailure('Could not prepare the terminal message')
    } catch (error) {
        throw error instanceof WebTerminalKnownFailure ? error : new WebTerminalKnownFailure('Could not prepare the terminal message')
    }
    // tmux otherwise turns every LF into CR, submitting each line separately.
    // -r preserves LF and -p brackets the paste for Claude/Codex editors.
    try {
        if ((await run([...base, 'paste-buffer', '-dpr', '-b', buffer, '-t', session])).exitCode !== 0) throw new Error('Target Web Terminal session is not running')
    } catch (error) {
        await run([...base, 'delete-buffer', '-b', buffer]).catch(() => {})
        throw error
    }
    await pause(300)
    if ((await run([...base, 'send-keys', '-t', session, 'Enter'])).exitCode !== 0) throw new Error('Could not submit the terminal message')
}

export async function sendWebTerminalMessage(tabId: string, text: string, config = webTerminalInventoryConfig()): Promise<{ receipt: string }> {
    const tab = resolveWebTerminalTab(tabId, config)
    if (!tab) throw new WebTerminalKnownFailure('Web Terminal tab no longer exists')
    await pasteWebTerminalText(tab.tmux_session, text, config)
    return { receipt: `web-terminal:${tabId}:${Date.now()}` }
}
