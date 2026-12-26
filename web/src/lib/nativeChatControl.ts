// Only coordinates this browser's chat lifetimes. The server still validates
// owner/namespace/fixed binding/epoch on every idempotent control request.
const owners = new Map<string, symbol>()
const tails = new Map<string, Promise<unknown>>()

export class NativeChatControl {
    private readonly scope = Symbol('native-chat')
    private held: boolean
    private controlUpdatedAt: number | undefined

    constructor(private readonly key: string, initialHeld: boolean,
        private readonly request: (held: boolean, keepalive: boolean, expectedControlUpdatedAt?: number) => Promise<unknown>,
        private readonly rejected: (error: unknown) => boolean) {
        this.held = initialHeld
    }

    setHeld(held: boolean, keepalive = false): Promise<unknown> {
        return this.schedule(held,keepalive,false)
    }

    private schedule(held: boolean, keepalive: boolean, cleanup: boolean): Promise<unknown> {
        // Explicit ON is also a user choice, including a chat that opened
        // while reception was already paused. It needs no preliminary hold.
        if (held || (!keepalive && !cleanup)) owners.set(this.key, this.scope)
        const run = async () => {
            // A newer chat's hold must survive a late old-window cleanup.
            if (!held && owners.get(this.key) !== this.scope) return
            // Without an acknowledged hold version, automatic cleanup cannot
            // prove it still owns the server state. An explicit switch can resolve it.
            if (!held && keepalive && this.controlUpdatedAt === undefined) return
            try {
                const result = await this.request(held, keepalive, !held && keepalive ? this.controlUpdatedAt : undefined)
                if (result && typeof result === 'object' && 'controlUpdatedAt' in result && typeof result.controlUpdatedAt === 'number')
                    this.controlUpdatedAt = result.controlUpdatedAt
                this.held = held
                if (!held && owners.get(this.key) === this.scope) owners.delete(this.key)
                return result
            } catch (error) {
                if (held && !this.held && this.rejected(error) && owners.get(this.key) === this.scope) owners.delete(this.key)
                throw error
            }
        }
        const next = (tails.get(this.key) ?? Promise.resolve()).catch(() => {}).then(run)
        tails.set(this.key, next)
        void next.finally(() => { if (tails.get(this.key) === next) tails.delete(this.key) }).catch(() => {})
        return next
    }

    release(keepalive = false): Promise<unknown> {
        return this.schedule(false, keepalive, true)
    }

    visibleHeld(snapshotHeld: boolean, updatedAt: number | undefined): boolean {
        return this.controlUpdatedAt !== undefined && (updatedAt === undefined || updatedAt < this.controlUpdatedAt)
            ? this.held : snapshotHeld
    }
}
