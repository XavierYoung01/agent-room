/** A single writer per tab. Automated delivery and manual input share this gate. */
export class TerminalControlBusyError extends Error {
    constructor() { super('This terminal is already controlled elsewhere') }
}

type TabState = {
    automation: boolean
    manual: { id: string; holder: string; expiresAt: number; revoke?: () => void; revoking: boolean; timer: ReturnType<typeof setTimeout> } | null
    manualPending: boolean
    waiters: Array<() => void>
    released: Array<() => void>
}

export type ManualTerminalLease = {
    id: string
    holder: string
    current: () => boolean
    expiresAt: () => number
    renew: () => boolean
    release: () => void
    requireConfirmation: () => void
}

const DEFAULT_TTL_MS = 30_000

export type TerminalControlBinding = { roomId: string; memberId: string; epoch: number }

export type TerminalControlPersistence = {
    reserveTerminalControl: (input: { tabId: string; roomId: string; memberId: string; epoch: number;
        leaseId: string; holder: string; expiresAt: number }) => boolean
    terminalControlRecord: (tabId: string) => { roomId: string; memberId: string; epoch: number;
        leaseId: string; holder: string; state: 'active' | 'needs_confirmation'; expiresAt: number } | null
    markTerminalControlNeedsConfirmation: (tabId: string, leaseId: string) => boolean
    renewTerminalControl: (tabId: string, leaseId: string, expiresAt: number) => boolean
    clearTerminalControl: (tabId: string, leaseId: string) => boolean
}

export class TerminalControlLease {
    private readonly tabs = new Map<string, TabState>()

    constructor(private readonly durable?: TerminalControlPersistence) {}

    private state(tabId: string): TabState {
        let state = this.tabs.get(tabId)
        if (!state) {
            state = { automation: false, manual: null, manualPending: false, waiters: [], released: [] }
            this.tabs.set(tabId, state)
        }
        return state
    }

    private durableCurrent(tabId: string, id: string): boolean {
        if (!this.durable) return true
        const row = this.durable.terminalControlRecord(tabId)
        return row?.leaseId === id && row.state === 'active'
    }

    private finish(tabId: string, state: TabState, id: string): void {
        if (state.manual?.id !== id) return
        if (this.durable && !this.durable.clearTerminalControl(tabId, id)) return
        const prior = state.manual
        clearTimeout(prior.timer)
        state.manual = null
        this.notify(state)
        for (const callback of state.released.splice(0)) callback()
        if (!state.automation && !state.manualPending && !state.released.length) this.tabs.delete(tabId)
    }

    private expire(tabId: string, state: TabState, id: string): void {
        const manual = state.manual
        if (!manual || manual.id !== id || manual.revoking) return
        manual.revoking = true
        clearTimeout(manual.timer)
        this.durable?.markTerminalControlNeedsConfirmation(tabId, id)
        // Keep the input gate closed until the terminal proxy confirms detach.
        // An absent proxy has no upstream PTY to wait for.
        if (manual.revoke) manual.revoke()
        else if (!this.durable) this.finish(tabId, state, id)
    }

    async withAutomation<T>(tabId: string, action: () => Promise<T>): Promise<{ done: true; value: T } | { done: false }> {
        const state = this.state(tabId)
        if (state.manual || state.manualPending || this.durable?.terminalControlRecord(tabId)) return { done: false }
        while (state.automation) await new Promise<void>(resolve => state.waiters.push(resolve))
        if (state.manual || state.manualPending || this.durable?.terminalControlRecord(tabId)) return { done: false }
        state.automation = true
        try { return { done: true, value: await action() } }
        finally {
            state.automation = false
            this.notify(state)
        }
    }

    /** A claim waits for an active paste, but a second manual claimant never steals it. */
    async take(tabId: string, onRevoke?: () => void, options: {
        holder?: string; ttlMs?: number; signal?: AbortSignal; waitMs?: number; binding?: TerminalControlBinding
    } = {}): Promise<ManualTerminalLease> {
        const state = this.state(tabId)
        if (state.manual || state.manualPending || this.durable?.terminalControlRecord(tabId)) throw new TerminalControlBusyError()
        const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS
        if (!Number.isSafeInteger(ttlMs) || ttlMs < 100 || ttlMs > 120_000) throw new RangeError('Invalid control lease lifetime')
        state.manualPending = true
        try {
            if (state.automation) {
                const available = await this.waitForAutomation(tabId, options.waitMs ?? 5_000)
                if (!available) throw new TerminalControlBusyError()
            }
            if (options.signal?.aborted) throw new Error('Terminal claim canceled')
            const id = crypto.randomUUID()
            const holder = options.holder ?? 'Room owner'
            const expiresAt = Date.now() + ttlMs
            if (this.durable) {
                if (!options.binding) throw new Error('Durable terminal control requires an exact Room binding')
                if (!this.durable.reserveTerminalControl({ tabId, ...options.binding, leaseId: id, holder, expiresAt })) {
                    throw new TerminalControlBusyError()
                }
            }
            const makeTimer = () => {
                const timer = setTimeout(() => this.expire(tabId, state, id), ttlMs)
                timer.unref()
                return timer
            }
            state.manual = { id, holder, expiresAt, revoke: onRevoke, revoking: false, timer: makeTimer() }
            return {
                id, holder,
                current: () => state.manual?.id === id && !state.manual.revoking && state.manual.expiresAt > Date.now() &&
                    this.durableCurrent(tabId, id),
                expiresAt: () => state.manual?.id === id ? state.manual.expiresAt : 0,
                renew: () => {
                    if (state.manual?.id !== id || state.manual.revoking || state.manual.expiresAt <= Date.now()) { this.expire(tabId, state, id); return false }
                    const nextExpiresAt = Date.now() + ttlMs
                    if (this.durable && !this.durable.renewTerminalControl(tabId, id, nextExpiresAt)) { this.expire(tabId, state, id); return false }
                    clearTimeout(state.manual.timer)
                    state.manual.expiresAt = nextExpiresAt
                    state.manual.timer = makeTimer()
                    return true
                },
                release: () => this.finish(tabId, state, id),
                requireConfirmation: () => {
                    this.durable?.markTerminalControlNeedsConfirmation(tabId, id)
                    this.expire(tabId, state, id)
                }
            }
        } finally {
            state.manualPending = false
            if (!state.manual) {
                this.notify(state)
                for (const callback of state.released.splice(0)) callback()
            }
        }
    }

    onRelease(tabId: string, callback: () => void): void {
        const state = this.state(tabId)
        if (!state.manual && !state.manualPending && !this.durable?.terminalControlRecord(tabId)) { queueMicrotask(callback); return }
        state.released.push(callback)
    }

    status(tabId: string): { held: boolean; pending: boolean; needsConfirmation: boolean;
        holder: string | null; expiresAt: number | null } {
        const state = this.tabs.get(tabId)
        if (state?.manual && state.manual.expiresAt <= Date.now()) this.expire(tabId, state, state.manual.id)
        const current = this.tabs.get(tabId)
        const saved = this.durable?.terminalControlRecord(tabId)
        const needsConfirmation = saved?.state === 'needs_confirmation'
        return { held: Boolean(current?.manual || saved),
            pending: Boolean(current?.manualPending || current?.manual?.revoking || needsConfirmation), needsConfirmation,
            holder: needsConfirmation ? 'Owner confirmation required' : current?.manual?.revoking ? 'Room terminal view (releasing)' : current?.manual?.holder ?? saved?.holder ?? null,
            expiresAt: current?.manual?.expiresAt ?? saved?.expiresAt ?? null }
    }

    confirmRelease(tabId: string, binding: TerminalControlBinding): boolean {
        const saved = this.durable?.terminalControlRecord(tabId)
        if (!saved || saved.state !== 'needs_confirmation' || saved.roomId !== binding.roomId ||
            saved.memberId !== binding.memberId || saved.epoch !== binding.epoch) return false
        if (!this.durable?.clearTerminalControl(tabId, saved.leaseId)) return false
        const state = this.tabs.get(tabId)
        if (state?.manual?.id === saved.leaseId) {
            clearTimeout(state.manual.timer)
            state.manual = null
        }
        if (state) {
            this.notify(state)
            for (const callback of state.released.splice(0)) callback()
            if (!state.automation && !state.manualPending) this.tabs.delete(tabId)
        }
        return true
    }

    isControlled(tabId: string): boolean {
        const status = this.status(tabId)
        return status.held || status.pending
    }

    revokeTabs(tabIds: string[]): void {
        for (const tabId of tabIds) {
            const state = this.tabs.get(tabId)
            if (state?.manual) this.expire(tabId, state, state.manual.id)
        }
    }

    private async waitForAutomation(tabId: string, timeoutMs: number): Promise<boolean> {
        const state = this.state(tabId)
        if (!state.automation) return true
        let timer: ReturnType<typeof setTimeout> | undefined
        try {
            return await Promise.race([
                new Promise<boolean>(resolve => state.waiters.push(() => resolve(true))),
                new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), timeoutMs) })
            ])
        } finally { if (timer) clearTimeout(timer) }
    }

    private notify(state: TabState): void {
        for (const waiter of state.waiters.splice(0)) waiter()
    }
}
