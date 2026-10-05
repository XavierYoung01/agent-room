import { describe, expect, it } from 'bun:test'
import { existsSync } from 'node:fs'
import { TerminalActivityTracker } from './terminalActivity'

const tmux = '/opt/homebrew/bin/tmux'

describe('terminal activity', () => {
    it('does not count a changed-size redraw as agent work', () => {
        const tracker = new TerminalActivityTracker()
        expect(tracker.observe({ tabId: 'agent', outputAt: 100, geometry: '80x24', screen: 'Ready', observedAt: 100_000 })).toBeNull()
        expect(tracker.observe({ tabId: 'agent', outputAt: 101, geometry: '100x28', screen: 'Ready\nRedrawn', observedAt: 101_000 })).toBeNull()
        expect(tracker.observe({ tabId: 'agent', outputAt: 102, geometry: '100x28', screen: 'Ready\nRedrawn again', observedAt: 102_000 })).toBeNull()
        expect(tracker.observe({ tabId: 'agent', outputAt: 105, geometry: '100x28', screen: 'Actual result', observedAt: 105_000 })).toBe(105_000)
    })

    it.skipIf(!existsSync(tmux))('ignores a real tmux SIGWINCH redraw', async () => {
        const socket = `agentroom-resize-test-${crypto.randomUUID().slice(0, 8)}`
        const run = (...args: string[]) => Bun.spawnSync([tmux, '-L', socket, ...args], { stdout: 'pipe', stderr: 'pipe' })
        const result = run('new-session', '-d', '-s', 'probe', '-x', '80', '-y', '24', 'bash -c \'trap "printf RESIZED\\n" WINCH; printf READY\\n; while :; do sleep 1; done\'')
        expect(result.exitCode).toBe(0)
        try {
            const observation = () => {
                const [name, stamp, geometry] = run('list-sessions', '-F', '#{session_name}|#{window_activity}|#{window_width}x#{window_height}').stdout.toString().trim().split('|')
                expect(name).toBe('probe')
                return { tabId: 'probe', outputAt: Number(stamp), geometry: geometry!, screen: run('capture-pane', '-p', '-J', '-t', 'probe').stdout.toString() }
            }
            const waitForScreen = async (text: string) => {
                const deadline = performance.now() + 3_000
                let current = observation()
                while (!current.screen.includes(text) && performance.now() < deadline) {
                    await Bun.sleep(50)
                    current = observation()
                }
                expect(current.screen).toContain(text)
                return current
            }
            const tracker = new TerminalActivityTracker()
            expect(tracker.observe(await waitForScreen('READY'))).toBeNull()
            expect(run('resize-window', '-t', 'probe', '-x', '100', '-y', '28').exitCode).toBe(0)
            const resized = await waitForScreen('RESIZED')
            expect(resized.geometry).toBe('100x28')
            expect(resized.screen).toContain('RESIZED')
            expect(tracker.observe(resized)).toBeNull()
        } finally { run('kill-server') }
    })
})
