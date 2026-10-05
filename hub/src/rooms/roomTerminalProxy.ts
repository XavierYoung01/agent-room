import { createHmac, randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { ServerWebSocket } from 'bun'
import type { RoomStore } from './store'
import type { ManualTerminalLease } from './terminalControlLease'
import { RoomAuthorizationError, RoomConflictError, RoomNotFoundError, RoomValidationError } from './errors'

export type RoomTerminalBinding = {
    roomId: string
    memberId: string
    tabId: string
    epoch: number
    origin: 'owned' | 'attached'
    kind: 'manager' | 'worker'
    namespace: string
    userId: number
    accountId?: string
    authExpiresAt?: number
}

/** A new Hub must never claim control against an older Web Terminal bridge. */
export async function terminalBridgeAvailable(internalUrl: string, tokenFile: string,
    fetcher: (input: string | URL | Request, init?: RequestInit) => Promise<Response> = fetch): Promise<boolean> {
    const base = new URL(internalUrl)
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname)) return false
    try {
        const response = await fetcher(new URL('/api/internal/agent-room/capabilities', base), {
            headers: { 'x-agent-room-token': readFileSync(tokenFile, 'utf8').trim() },
            signal: AbortSignal.timeout(2_000)
        })
        if (!response.ok) return false
        const capability = await response.json() as { terminal_bridge?: boolean }
        return capability.terminal_bridge === true
    } catch { return false }
}

export function validateRoomTerminalBinding(store: RoomStore, binding: RoomTerminalBinding,
    authorizeAccount?: (accountId: string) => boolean): void {
    if (binding.authExpiresAt !== undefined && Date.now() >= binding.authExpiresAt) throw new RoomAuthorizationError('Room login expired')
    if (binding.accountId && authorizeAccount && !authorizeAccount(binding.accountId)) throw new RoomAuthorizationError('Room account access revoked')
    const snapshot = store.getSnapshot(binding.namespace, binding.roomId)
    if (snapshot.room.ownerUserId !== binding.userId) throw new RoomAuthorizationError('Only the Room owner can control a terminal')
    if (snapshot.room.lifecycleState !== 'active') throw new RoomConflictError('Room is closing')
    const member = snapshot.members.find(item => item.id === binding.memberId)
    if (!member) throw new RoomNotFoundError('Room member is unavailable')
    if (member.machineId !== `web-terminal:${binding.tabId}` || member.controlEpoch !== binding.epoch || member.origin !== binding.origin || member.kind !== binding.kind) {
        throw new RoomConflictError('Terminal binding changed; refresh before taking control')
    }
    if (!/^tab-[a-z0-9]{12}$/.test(binding.tabId)) throw new RoomValidationError('Invalid terminal tab')
}

export type RoomTerminalSocketData = {
    _roomTerminal: true
    binding: RoomTerminalBinding
    lease: ManualTerminalLease
    revoked: { close: ((code: number) => void) | null }
    releaseConfirmed: boolean
}

/** WT must prove that the Room PTY, not every ordinary WT viewer, detached. */
export async function roomTerminalAttachment(internalUrl: string, tokenFile: string, tabId: string):
    Promise<{ attached: boolean; occupied: boolean } | null> {
    try {
        const base = new URL(internalUrl)
        if (!['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname)) return null
        const response = await fetch(new URL(`/api/internal/agent-room/tabs/${tabId}/control-attached`, base), {
            headers: { 'x-agent-room-token': readFileSync(tokenFile, 'utf8').trim() },
            signal: AbortSignal.timeout(2_000)
        })
        if (!response.ok) return null
        const status = await response.json() as { attached?: boolean; occupied?: boolean }
        if (typeof status.attached !== 'boolean' || typeof status.occupied !== 'boolean') return null
        return { attached: status.attached, occupied: status.occupied }
    } catch { return null }
}

export class RoomTerminalProxy {
    private readonly upstream = new WeakMap<ServerWebSocket<RoomTerminalSocketData>, WebSocket>()
    private readonly watches = new WeakMap<ServerWebSocket<RoomTerminalSocketData>, ReturnType<typeof setInterval>>()
    private readonly settling = new WeakSet<ServerWebSocket<RoomTerminalSocketData>>()

    constructor(private readonly store: RoomStore, private readonly tokenFile: string,
        private readonly internalUrl: string, private readonly onRelease: () => void,
        private readonly authorizeAccount?: (accountId: string) => boolean,
        private readonly settleTimeoutMs = 7_000) {}

    open(ws: ServerWebSocket<RoomTerminalSocketData>): void {
        const { binding, lease, revoked } = ws.data
        revoked.close = code => ws.close(code)
        if (!lease.current()) { ws.close(4409); return }
        try { validateRoomTerminalBinding(this.store, binding, this.authorizeAccount) }
        catch { ws.close(4403); return }
        const issued = Math.floor(Date.now() / 1000)
        const nonce = randomBytes(16).toString('hex')
        let token: string
        try { token = readFileSync(this.tokenFile, 'utf8').trim() }
        catch { ws.close(1011); return }
        if (!token) { ws.close(1011); return }
        const assertion = `${binding.roomId}:${binding.memberId}:${binding.tabId}:${binding.epoch}:${binding.origin}:${binding.kind}:${issued}:${nonce}`
        const signature = createHmac('sha256', token).update(assertion).digest('hex')
        const url = new URL(this.internalUrl.replace(/^http/, 'ws'))
        if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) { ws.close(1011); return }
        url.pathname = `/ws/internal/agent-room/${binding.roomId}/${binding.memberId}/${binding.tabId}`
        url.searchParams.set('epoch', String(binding.epoch))
        url.searchParams.set('origin', binding.origin)
        url.searchParams.set('kind', binding.kind)
        url.searchParams.set('issued', String(issued))
        try {
            const upstream = new WebSocket(url.toString(), { headers: {
                'x-agent-room-token': token,
                'x-agent-room-nonce': nonce,
                'x-agent-room-signature': signature
            } } as never)
            upstream.binaryType = 'arraybuffer'
            this.upstream.set(ws, upstream)
            const connectTimeout = setTimeout(() => {
                if (upstream.readyState !== WebSocket.OPEN) ws.close(1011)
            }, 5_000)
            connectTimeout.unref()
            upstream.onopen = () => clearTimeout(connectTimeout)
            upstream.onmessage = event => {
                if (!lease.current()) return
                if (typeof event.data === 'string') ws.send(event.data)
                else if (event.data instanceof ArrayBuffer) ws.send(event.data)
            }
            upstream.onclose = event => {
                clearTimeout(connectTimeout)
                ws.close(event.code === 4409 ? 4409 : 1011)
                void this.settle(ws)
            }
            upstream.onerror = () => ws.close(1011)
            const timer = setInterval(() => {
                try { validateRoomTerminalBinding(this.store, binding, this.authorizeAccount) }
                catch { ws.close(4403) }
            }, 1000)
            timer.unref()
            this.watches.set(ws, timer)
        } catch { ws.close(1011) }
    }

    message(ws: ServerWebSocket<RoomTerminalSocketData>, data: string | ArrayBuffer | Uint8Array): void {
        if (!ws.data.lease.current()) { ws.close(4409); return }
        try { validateRoomTerminalBinding(this.store, ws.data.binding, this.authorizeAccount) }
        catch { ws.close(4403); return }
        const upstream = this.upstream.get(ws)
        if (!upstream || upstream.readyState !== WebSocket.OPEN) return
        if (typeof data !== 'string') {
            if (data.byteLength > 64 * 1024) { ws.close(1009); return }
            upstream.send(data)
            return
        }
        if (data.length > 64 * 1024) { ws.close(1009); return }
        try {
            const control = JSON.parse(data) as { type?: string }
            if (!['input', 'resize', 'copy', 'ping', 'release'].includes(control.type ?? '')) return
            if (control.type === 'ping' && !ws.data.lease.renew()) { ws.close(4409); return }
            upstream.send(data)
            if (control.type === 'release') {
                if ((control as { confirmedInputClear?: unknown }).confirmedInputClear !== true) return
                ws.data.releaseConfirmed = true
                ws.close(1000)
            }
        } catch { /* unstructured text is never forwarded as a control frame */ }
    }

    close(ws: ServerWebSocket<RoomTerminalSocketData>): void {
        const timer = this.watches.get(ws)
        if (timer) clearInterval(timer)
        ws.data.revoked.close = null
        void this.settle(ws)
    }

    private async settle(ws: ServerWebSocket<RoomTerminalSocketData>): Promise<void> {
        if (this.settling.has(ws)) return
        this.settling.add(ws)
        const upstream = this.upstream.get(ws)
        if (!upstream) { ws.data.lease.release(); this.onRelease(); return }
        try { upstream.close() } catch { /* The WT status check below is authoritative. */ }
        const { tabId } = ws.data.binding
        const deadline = Date.now() + this.settleTimeoutMs
        while (Date.now() < deadline) {
            if (upstream.readyState === WebSocket.CLOSED) {
                const status = await roomTerminalAttachment(this.internalUrl, this.tokenFile, tabId)
                if (status?.attached === false) {
                    if (ws.data.releaseConfirmed) {
                        ws.data.lease.release()
                        this.onRelease()
                    } else ws.data.lease.requireConfirmation()
                    return
                }
            }
            await Bun.sleep(500)
        }
        ws.data.lease.requireConfirmation()
        console.error(JSON.stringify({ level: 'error', component: 'room-terminal-control',
            tabId, result: 'detach-unconfirmed', message: 'Owner must verify the terminal input is clear before Room delivery resumes' }))
    }
}
