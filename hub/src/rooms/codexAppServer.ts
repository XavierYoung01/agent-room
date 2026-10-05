import { lstatSync } from 'node:fs'
import { dirname } from 'node:path'

type RpcMessage = { id?: number | string; method?: string; params?: unknown; result?: unknown; error?: { code: number; message: string } }
export type CodexNotification = { generation: string; method: string; params: Record<string, unknown>; requestId?: number | string }

export class CodexAppServerRejectedError extends Error {
    constructor(readonly method: string, readonly code: number, message: string) {
        super(`Codex App Server ${method} rejected (${code}): ${message}`)
    }
}

export class CodexAppServerNotSentError extends Error {}

export function requirePrivateCodexSocket(path: string): void {
    if (!path.startsWith('/') || path.includes('\0')) throw new Error('Codex socket path must be absolute')
    const parent = lstatSync(dirname(path))
    const socket = lstatSync(path)
    if (!parent.isDirectory() || (parent.mode & 0o777) !== 0o700 || parent.uid !== process.getuid?.()) throw new Error('Codex socket directory must belong to this user and be mode 0700')
    if (!socket.isSocket() || (socket.mode & 0o777) !== 0o600 || socket.uid !== process.getuid?.()) throw new Error('Codex socket must belong to this user and be mode 0600')
}

export class CodexAppServerClient {
    private socket: WebSocket | null = null
    private connecting: Promise<void> | null = null
    private nextId = 1
    private pending = new Map<number, { method: string; resolve: (value: any) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>()
    private listeners = new Set<(event: CodexNotification) => void>()
    private epoch = ''

    constructor(readonly socketPath: string) {}
    get generation(): string { return this.epoch }
    get connected(): boolean { return this.socket?.readyState === WebSocket.OPEN && !!this.epoch }
    onNotification(listener: (event: CodexNotification) => void): () => void {
        this.listeners.add(listener)
        return () => this.listeners.delete(listener)
    }

    async connect(): Promise<void> {
        if (this.connected) return
        if (this.connecting) return this.connecting
        this.connecting = this.open().finally(() => { this.connecting = null })
        return this.connecting
    }

    private async open(): Promise<void> {
        requirePrivateCodexSocket(this.socketPath)
        const socket = new WebSocket(`ws+unix://${this.socketPath}:/`)
        this.socket = socket
        await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('Codex App Server connection timed out')), 3_000)
            socket.onopen = () => { clearTimeout(timer); resolve() }
            socket.onerror = () => { clearTimeout(timer); reject(new Error('Codex App Server connection failed')) }
        }).catch(error => { socket.close(); throw error })
        socket.onmessage = event => this.receive(String(event.data))
        socket.onclose = () => this.disconnected(socket)
        socket.onerror = () => this.disconnected(socket)
        try {
            await this.requestRaw('initialize', { clientInfo: { name: 'agent-room', version: '0.157.0' }, capabilities: { experimentalApi: true } }, 3_000)
            socket.send(JSON.stringify({ method: 'initialized' }))
            this.epoch = crypto.randomUUID()
        } catch (error) {
            socket.close()
            throw error
        }
    }

    private disconnected(socket: WebSocket): void {
        if (this.socket !== socket) return
        this.socket = null
        this.epoch = ''
        for (const entry of this.pending.values()) { clearTimeout(entry.timer); entry.reject(new Error('Codex App Server disconnected; request outcome is uncertain')) }
        this.pending.clear()
        for (const listener of this.listeners) listener({ generation: '', method: 'agentroom/disconnected', params: {} })
    }

    private receive(raw: string): void {
        let message: RpcMessage
        try { message = JSON.parse(raw) as RpcMessage } catch { return }
        if (typeof message.id === 'number' && !message.method) {
            const entry = this.pending.get(message.id)
            if (!entry) return
            clearTimeout(entry.timer)
            this.pending.delete(message.id)
            if (message.error) entry.reject(new CodexAppServerRejectedError(entry.method, message.error.code, message.error.message))
            else entry.resolve(message.result)
            return
        }
        if (message.method) {
            const event = { generation: this.epoch, method: message.method, params: (message.params ?? {}) as Record<string, unknown>, requestId: message.id }
            for (const listener of this.listeners) {
                try { listener(event) }
                catch (error) { console.error('[Room] Codex App Server notification failed:', error instanceof Error ? error.message : String(error)) }
            }
        }
    }

    private requestRaw<T>(method: string, params: unknown, timeoutMs: number): Promise<T> {
        const socket = this.socket
        if (!socket || socket.readyState !== WebSocket.OPEN) throw new CodexAppServerNotSentError('Codex App Server is offline')
        const id = this.nextId++
        return new Promise<T>((resolve, reject) => {
            const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`Codex App Server ${method} timed out; outcome is uncertain`)) }, timeoutMs)
            this.pending.set(id, { method, resolve, reject, timer })
            try { socket.send(JSON.stringify({ id, method, params })) }
            catch (error) { clearTimeout(timer); this.pending.delete(id); reject(new CodexAppServerNotSentError(error instanceof Error ? error.message : String(error))) }
        })
    }

    async request<T>(method: string, params: unknown, timeoutMs = 10_000): Promise<T> {
        try { await this.connect() }
        catch (error) { throw new CodexAppServerNotSentError(error instanceof Error ? error.message : String(error)) }
        return this.requestRaw<T>(method, params, timeoutMs)
    }
    respond(requestId: string | number, result: unknown): void {
        if (!this.connected) throw new Error('Codex App Server is offline')
        this.socket!.send(JSON.stringify({ id: requestId, result }))
    }
    close(): void { this.socket?.close(); if (this.socket) this.disconnected(this.socket) }
}
