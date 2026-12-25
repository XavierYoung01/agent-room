import { describe, expect, it, vi } from 'vitest'
import { ClaudeInputHistoryObserver } from './nativeInputHistory'
const row = { type: 'user', uuid: 'prompt', session_id: 'native', parent_tool_use_id: null,
    message: { role: 'user', content: 'body' } }
const started = { type: 'command_lifecycle', state: 'started', command_uuid: 'prompt', session_id: 'native' }
function fixture() {
    let identity: string | null = 'native'
    let candidates = [{ id: 'prompt', nativeUuid: 'prompt', text: 'body' }]
    const confirmed = vi.fn(), read = vi.fn(async (): Promise<readonly unknown[]> => [row])
    const observer = new ClaudeInputHistoryObserver(() => identity, '/workspace', () => candidates, confirmed, read)
    return { observer, read, confirmed, setIdentity: (value: string | null) => { identity = value }, clear: () => { candidates = [] } }
}
describe('early native Claude input history receipts', () => {
    it('confirms a committed UUID before completion, but started alone or unrelated events are insufficient', async () => {
        const f = fixture()
        for (const event of [{ ...started, state: 'queued' }, { ...started, session_id: 'foreign' },
            { ...started, command_uuid: 'other' }, { ...started, parent_tool_use_id: 'child' },
            { type: 'api-request', session_id: 'native' }]) f.observer.observe(event)
        await f.observer.flush()
        expect(f.read).not.toHaveBeenCalled()
        f.observer.observe(started)
        await f.observer.flush()
        expect(f.read).toHaveBeenCalledWith('native', { dir: '/workspace' })
        expect(f.confirmed).toHaveBeenCalledExactlyOnceWith('prompt')
        f.observer.close()
    })
    it('retries a delayed commit only three times and never turns queue evidence into a receipt', async () => {
        vi.useFakeTimers()
        try {
            const f = fixture()
            f.read.mockResolvedValue([{ ...row, type: 'attachment', attachment: { type: 'queued_command', prompt: 'body' } }])
            f.observer.observe(started)
            await vi.runAllTimersAsync()
            await f.observer.flush()
            expect(f.read).toHaveBeenCalledTimes(3)
            expect(f.confirmed).not.toHaveBeenCalled()
            f.observer.close()
        } finally { vi.useRealTimers() }
    })
    it('allows a commit after the first read without waiting for a result or new SDK message', async () => {
        vi.useFakeTimers()
        try {
            const f = fixture()
            f.read.mockResolvedValueOnce([])
            f.observer.observe(started)
            await vi.runAllTimersAsync()
            await f.observer.flush()
            expect(f.read).toHaveBeenCalledTimes(2)
            expect(f.confirmed).toHaveBeenCalledExactlyOnceWith('prompt')
            f.observer.close()
        } finally { vi.useRealTimers() }
    })
    it.each(['cancel', 'identity', 'close'] as const)('fences a delayed history read after %s', async action => {
        const f = fixture()
        let resolve!: (rows: readonly unknown[]) => void
        f.read.mockImplementationOnce(() => new Promise(r => { resolve = r }))
        f.observer.observe(started)
        await vi.waitFor(() => expect(f.read).toHaveBeenCalledTimes(1))
        if (action === 'cancel') f.clear()
        if (action === 'identity') f.setIdentity('other')
        if (action === 'close') f.observer.close()
        resolve([row])
        await f.observer.flush()
        expect(f.confirmed).not.toHaveBeenCalled()
        f.observer.close()
    })
})
