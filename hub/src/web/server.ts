import { NativeRoomRecovery } from '../rooms/nativeRecovery'
import { NativeRoomContextScheduler } from '../rooms/nativeContextScheduler'
import { Hono } from 'hono'
import { compress } from 'hono/compress'
import { cors } from 'hono/cors'
import { join } from 'node:path'
import { existsSync } from 'node:fs'
import { serveStatic } from 'hono/bun'
import { getConfiguration } from '../configuration'
import { PROTOCOL_VERSION } from '@hapi/protocol'
import { buildGeminiLiveSetupMessage, QWEN_REALTIME_MODEL } from '@hapi/protocol/voice'
import { getProviderEnvironment } from '../config/providerCredentials'
import { readTitleProviderConfig } from '../sync/titleSuggestion'
import { createQwenProxyWebSocketHandler } from './qwenProxyHandler'
import { decodeVoiceSystemPromptParam } from '../voiceSystemPromptParam'
import type { SyncEngine } from '../sync/syncEngine'
import { createAuthMiddleware, type WebAppEnv } from './middleware/auth'
import { createSafeAccessLogger } from './middleware/accessLogger'
import { createAuthRoutes } from './routes/auth'
import { createBindRoutes } from './routes/bind'
import { createEventsRoutes } from './routes/events'
import { createMachinesRoutes } from './routes/machines'
import { createStorageRoutes } from './routes/storage'
import { createUsageRoutes } from './routes/usage'
import { createCliRoutes } from './routes/cli'
import { createPushRoutes } from './routes/push'
import { createVoiceRoutes } from './routes/voice'
import { createModelApisRoutes } from './routes/modelApis'
import { createHubSettingsRoutes } from './routes/hubSettings'
import { createWorkGraphRoutes } from './routes/workGraph'
import { createRoomsRoutes } from './routes/rooms'
import { createRoomToolRoutes } from './routes/roomTools'
import { createRoomReminderBridgeRoutes } from './routes/roomReminderBridge'
import type { SSEManager } from '../sse/sseManager'
import type { VisibilityTracker } from '../visibility/visibilityTracker'
import type { Server as BunServer, ServerWebSocket } from 'bun'
import { applyDefaultWsCompression } from './wsCompression'
import { acceptsGzip } from './sseCompression'
import type { Server as SocketEngine } from '@socket.io/bun-engine'
import { jwtVerify } from 'jose'
import type { WebSocketData } from '@socket.io/bun-engine'
import { loadEmbeddedAssetMap, type EmbeddedWebAsset } from './embeddedAssets'
import { isBunCompiled } from '../utils/bunCompiled'
import type { Store } from '../store'
import { HapiRoomDeliveryAdapter, RoomDeliveryPump } from '../rooms/hapiDeliveryAdapter'
import { ClaudeInputReceiptReconciler, readLocalClaudeInputHistory } from '../rooms/claudeInputReceipts'
import { RoomDeliveryDispatcher } from '../rooms/dispatcher'
import { isAccountJwtSessionActive, type AccountCenterAuth } from '../auth/accountCenterAuth'

// Normalise upstream close codes before forwarding to the browser client.
// Codes 1005/1006/1015 are reserved and cannot be sent in a close frame;
// abnormal upstream drops commonly produce 1006, which would throw on clientWs.close().
function toClientCloseCode(code: number): number {
    return code >= 1000 && code <= 4999 && code !== 1005 && code !== 1006 && code !== 1015
        ? code
        : 1011
}

function decodeWsText(message: string | ArrayBuffer | Uint8Array): string {
    if (typeof message === 'string') return message
    const bytes = message instanceof Uint8Array ? message : new Uint8Array(message)
    return new TextDecoder().decode(bytes)
}

function isGeminiSetupFrame(message: string | ArrayBuffer | Uint8Array): boolean {
    try {
        const parsed = JSON.parse(decodeWsText(message)) as unknown
        return parsed !== null && typeof parsed === 'object' && 'setup' in (parsed as object)
    } catch {
        return false
    }
}

function isGeminiSetupCompleteFrame(message: string | ArrayBuffer | Uint8Array): boolean {
    try {
        const parsed = JSON.parse(decodeWsText(message)) as unknown
        return parsed !== null && typeof parsed === 'object' && 'setupComplete' in (parsed as object)
    } catch {
        return false
    }
}

const MAX_GEMINI_PENDING_BYTES = 1024 * 1024 // 1 MiB — rejects setup-window floods
function frameByteSize(msg: string | ArrayBuffer | Uint8Array): number {
    return typeof msg === 'string' ? msg.length : (msg as ArrayBuffer | Uint8Array).byteLength
}

// Gemini Live WebSocket proxy — relays browser WS to Google, bypassing region restrictions
function createGeminiProxyWebSocketHandler() {
    const GEMINI_WS_BASE = 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent'
    const upstreamMap = new WeakMap<ServerWebSocket<unknown>, WebSocket>()
    // pendingMap holds queued client frames until Google acknowledges setup via setupComplete.
    // Flushed on setupComplete; until then message() queues rather than forwards.
    const pendingMap = new WeakMap<ServerWebSocket<unknown>, Array<string | ArrayBuffer | Uint8Array>>()
    const pendingBytesMap = new WeakMap<ServerWebSocket<unknown>, number>()

    return {
        open(clientWs: ServerWebSocket<unknown>) {
            const data = clientWs.data as {
                _geminiProxy: boolean
                apiKey: string
                language?: string
                voiceName?: string
                systemInstruction?: string
                affectiveDialog?: boolean
            }
            const upstreamUrl = `${process.env.GEMINI_LIVE_WS_URL || GEMINI_WS_BASE}?key=${encodeURIComponent(data.apiKey)}`
            const pending: Array<string | ArrayBuffer | Uint8Array> = []
            pendingMap.set(clientWs, pending)
            pendingBytesMap.set(clientWs, 0)

            const upstream = new WebSocket(upstreamUrl)
            upstreamMap.set(clientWs, upstream)

            upstream.onopen = () => {
                // Hub-owned setup only — never forward client setup (prevents generic Gemini proxy abuse).
                // Do NOT flush pending here: wait for Google's setupComplete before forwarding client frames.
                upstream.send(JSON.stringify(buildGeminiLiveSetupMessage(
                    data.language,
                    data.voiceName,
                    data.systemInstruction,
                    { affectiveDialog: data.affectiveDialog }
                )))
            }
            upstream.onmessage = (event) => {
                try {
                    if (clientWs.readyState === 1) {
                        clientWs.send(typeof event.data === 'string' ? event.data : new Uint8Array(event.data as ArrayBuffer))
                    }
                } catch { /* client gone */ }
                // Flush queued client frames only after Google acknowledges setup.
                const pending = pendingMap.get(clientWs)
                if (pending && isGeminiSetupCompleteFrame(event.data as string | ArrayBuffer)) {
                    pendingMap.delete(clientWs)
                    pendingBytesMap.delete(clientWs)
                    for (const queued of pending) {
                        try { upstream.send(queued) } catch { /* upstream gone */ }
                    }
                }
            }
            upstream.onerror = () => {
                pendingMap.delete(clientWs)
                pendingBytesMap.delete(clientWs)
                try { clientWs.close(1011, 'Upstream error') } catch { /* */ }
            }
            upstream.onclose = (event) => {
                pendingMap.delete(clientWs)
                pendingBytesMap.delete(clientWs)
                try { clientWs.close(toClientCloseCode(event.code), event.reason || 'Upstream closed') } catch { /* client gone */ }
                upstreamMap.delete(clientWs)
            }
        },
        message(clientWs: ServerWebSocket<unknown>, message: string | ArrayBuffer | Uint8Array) {
            if (isGeminiSetupFrame(message)) {
                try { clientWs.close(1008, 'Client-provided Gemini setup is not allowed') } catch { /* */ }
                return
            }
            const upstream = upstreamMap.get(clientWs)
            const pending = pendingMap.get(clientWs)
            if (pending) {
                // Still awaiting setupComplete — queue, but cap to prevent setup-window floods.
                const total = (pendingBytesMap.get(clientWs) ?? 0) + frameByteSize(message)
                if (total > MAX_GEMINI_PENDING_BYTES) {
                    try { clientWs.close(1009, 'Setup-window frame budget exceeded') } catch { /* */ }
                    return
                }
                pendingBytesMap.set(clientWs, total)
                pending.push(message)
            } else if (upstream?.readyState === WebSocket.OPEN) {
                upstream.send(message)
            }
        },
        close(clientWs: ServerWebSocket<unknown>, code: number, reason: string) {
            const upstream = upstreamMap.get(clientWs)
            pendingMap.delete(clientWs)
            pendingBytesMap.delete(clientWs)
            if (upstream) {
                try { upstream.close(toClientCloseCode(code), (reason || 'Client closed').slice(0, 123)) } catch { /* */ }
                upstreamMap.delete(clientWs)
            }
        }
    }
}

// Qwen Realtime WebSocket proxy — bridges browser (no custom headers) to DashScope
// (requires Authorization header). Implementation extracted to `./qwenProxyHandler` so
// the ack-gating behaviour is unit-testable; `createQwenProxyWebSocketHandler` is imported above.

function findWebappDistDir(): { distDir: string; indexHtmlPath: string } {
    const candidates = [
        join(process.cwd(), '..', 'web', 'dist'),
        join(import.meta.dir, '..', '..', '..', 'web', 'dist'),
        join(process.cwd(), 'web', 'dist')
    ]

    for (const distDir of candidates) {
        const indexHtmlPath = join(distDir, 'index.html')
        if (existsSync(indexHtmlPath)) {
            return { distDir, indexHtmlPath }
        }
    }

    const distDir = candidates[0]
    return { distDir, indexHtmlPath: join(distDir, 'index.html') }
}

function serveEmbeddedAsset(asset: EmbeddedWebAsset): Response {
    const headers: Record<string, string> = {
        'Content-Type': asset.mimeType
    }

    if (asset.path === '/sw.js' || asset.path === '/index.html') {
        headers['Cache-Control'] = 'no-store, no-cache, must-revalidate'
        headers['CDN-Cache-Control'] = 'no-store'
        headers['Cloudflare-CDN-Cache-Control'] = 'no-store'
    }

    return new Response(Bun.file(asset.sourcePath), {
        headers
    })
}

function createWebApp(options: {
    getSyncEngine: () => SyncEngine | null
    getSseManager: () => SSEManager | null
    getVisibilityTracker: () => VisibilityTracker | null
    jwtSecret: Uint8Array
    store: Store
    accountAuth?: AccountCenterAuth | null
    vapidPublicKey: string
    corsOrigins?: string[]
    embeddedAssetMap: Map<string, EmbeddedWebAsset> | null
    relayMode?: boolean
    officialWebUrl?: string
}): Hono<WebAppEnv> {
    const app = new Hono<WebAppEnv>()
    const nativeFallback=process.env.AGENT_ROOM_NATIVE_FALLBACK==='1'
    const roomAutomationHeld = nativeFallback || ['1', 'true', 'yes'].includes((process.env.ROOM_AUTOMATION_HELD ?? '').toLowerCase())
    const contextScheduler=new NativeRoomContextScheduler(options.store.rooms,options.getSyncEngine)
    if (!nativeFallback) options.getSyncEngine()?.subscribe(event => {
        if (event.type === 'session-updated' || event.type === 'messages-consumed') contextScheduler.wake()
    })
    const roomDeliveryPump = new RoomDeliveryPump(
        new RoomDeliveryDispatcher(options.store.rooms, new HapiRoomDeliveryAdapter(options.store.rooms,
            options.getSyncEngine),
            Date.now, Math.random, roomAutomationHeld),
        options.store.rooms,
        (delivery) => {
            const latest = options.store.rooms.latestEventEnvelope(delivery.roomId)
            if (latest) options.getSseManager()?.broadcast({ type: 'room-event', namespace: latest.namespace, roomId: delivery.roomId, eventId: latest.event.id, seq: latest.event.seq })
        },
        roomAutomationHeld,
        ()=>nativeFallback?Promise.resolve():contextScheduler.sweep()
    )
    // The native delivery queue is the only Room execution path. No implicit Manager wake.
    const wakeRoomManager = (_namespace: string, _roomId: string) => roomDeliveryPump.wake()
    const recovery=new NativeRoomRecovery(options.store.rooms,options.getSyncEngine)
    const configuration = getConfiguration()
    const inputReceipts = new ClaudeInputReceiptReconciler(options.store.claudeInputReceipts, change => {
        // Receipt progress must not clear thinking, complete a turn, or resend.
        options.getSyncEngine()?.handleRealtimeEvent({ type: 'messages-consumed', sessionId: change.sessionId,
            localIds: change.localIds, invokedAt: change.invokedAt })
    }, target => readLocalClaudeInputHistory(target, {
        dataDir: configuration.dataDir, listenPort: configuration.listenPort, cliApiToken: configuration.cliApiToken
    }))
    setInterval(()=>{!nativeFallback&&void inputReceipts.sweep().catch(error=>console.error('[native-input-receipt]',error.message))},5_000).unref()
    setInterval(()=>{!nativeFallback&&void recovery.sweep().catch(error=>console.error('[native-recovery]',error.message))},10_000).unref()
    setInterval(()=>{!nativeFallback&&void recovery.settle().catch(error=>console.error('[native-settle]',error.message))},10_000).unref()
    setInterval(()=>{!nativeFallback&&void contextScheduler.sweep().catch(error=>console.error('[native-context]',error.message))},5_000).unref()
    // Manager supervision (#2362): one due round per room at a time; restart-safe because it is DB-driven.
    const superviseRooms = () => {
        if(nativeFallback)return
        try {
            const posted = options.store.rooms.claimDueSupervisionWakes()
            for (const item of posted) {
                options.getSseManager()?.broadcast({ type: 'room-event', namespace: item.namespace, roomId: item.event.roomId, eventId: item.event.id, seq: item.event.seq })
            }
            if (posted.some(item => item.deliveries.length)) roomDeliveryPump.wake()
        } catch (error) {
            console.error(JSON.stringify({ level: 'error', component: 'room-supervision', error: error instanceof Error ? error.message : String(error) }))
        }
    }
    setInterval(superviseRooms, 30_000).unref()
    app.use('*', createSafeAccessLogger())
    app.use('*', async (c, next) => {
        await next()
        c.header('X-Content-Type-Options', 'nosniff')
        c.header('X-Frame-Options', 'DENY')
        c.header('Referrer-Policy', 'no-referrer')
        c.header('Permissions-Policy', 'camera=(), geolocation=()')
    })

    const corsOrigins = options.corsOrigins ?? configuration.corsOrigins
    const corsOriginOption = corsOrigins.includes('*') ? '*' : corsOrigins
    const corsMiddleware = cors({
        origin: corsOriginOption,
        allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
        // last-event-id: browsers attach it to EventSource reconnects for
        // SSE replay; allow it in case a browser preflights the request.
        allowHeaders: ['authorization', 'content-type', 'last-event-id']
    })
    app.use('/health', corsMiddleware)
    app.use('/api/*', corsMiddleware)
    app.use('/cli/*', corsMiddleware)

    // Health check endpoint (no auth required).
    // Capabilities are additive so older clients can ignore unknown fields.
    app.get('/health', (c) => c.json({
        status: 'ok',
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {
            workGraph: true,
            rooms: true, nativeRoom:true,nativeRoomFallback:nativeFallback,
            titleSuggestion: readTitleProviderConfig() !== null
        }
    }))

    // Gzip JSON API responses. Over the relay tunnel every byte is metered
    // twice (the SNI proxy copies in both directions), and API payloads are
    // repetitive JSON that compresses to roughly a quarter of its size.
    //
    // This deliberately does not touch /api/events: streamSSE sets
    // Transfer-Encoding, which hono's compress() skips, and that stream is
    // already gzipped by compressSseResponse with an explicit sync flush.
    // Binary uploads/downloads are skipped too - compress() only handles
    // content types it knows are compressible.
    //
    // Gated on the q-aware parser because hono's compress() matches the
    // Accept-Encoding value by substring: `gzip;q=0` - an explicit refusal -
    // would otherwise still get a gzip body it cannot consume.
    const gzipCompress = compress({ encoding: 'gzip' })
    app.use('/api/*', async (c, next) => {
        if (acceptsGzip(c.req.header('Accept-Encoding'))) {
            return gzipCompress(c, next)
        }
        return next()
    })

    app.route('/cli', createCliRoutes(options.getSyncEngine))

    app.route('/api', createAuthRoutes(options.jwtSecret, options.store, options.accountAuth))
    app.route('/api', createBindRoutes(options.jwtSecret, options.store))
    const monitorBridgeTokenFile = process.env.AGENT_ROOM_MONITOR_TOKEN_FILE
        ?? join(process.env.HOME ?? '', 'Library/Application Support/AgentRoom/state/credentials/monitor-room-token')
    const roomReminderRoutes = createRoomReminderBridgeRoutes(options.store, options.getSseManager, monitorBridgeTokenFile, wakeRoomManager, () => roomDeliveryPump.wake())
    app.route('/api/internal/agent-room', roomReminderRoutes.internal)

    app.use('/api/*', createAuthMiddleware(options.jwtSecret, options.accountAuth))
    app.route('/api', createEventsRoutes(options.getSseManager, options.getSyncEngine, options.getVisibilityTracker))
    app.route('/api', createMachinesRoutes(options.getSyncEngine))
    app.route('/api', createStorageRoutes(configuration.dbPath))
    app.route('/api', createHubSettingsRoutes(configuration.dataDir))
    app.route('/api', createUsageRoutes(options.store))
    app.route('/api', createPushRoutes(options.store, options.vapidPublicKey))
    app.route('/api', createVoiceRoutes({ dataDir: configuration.dataDir }))
    app.route('/api', createModelApisRoutes(options.store))
    // Path is intentionally NOT `/api/events` — that route is the SSE stream.
    app.route('/api', createWorkGraphRoutes(options.store))
    const artifactRoot = join(configuration.dataDir, 'room-artifacts')
    app.route('/api', createRoomsRoutes(options.store, options.getSseManager, wakeRoomManager, artifactRoot,
        options.getSyncEngine, () => roomDeliveryPump.wake()))
    app.route('/api', createRoomToolRoutes(options.store, options.getSseManager, artifactRoot, wakeRoomManager,
        () => roomDeliveryPump.wake(), async () => [], null, options.getSyncEngine))
    app.route('/api', roomReminderRoutes.owner)
    app.all('/api/*', c => c.json({ error:'Room API route not found' },404))
    roomDeliveryPump.wake()

    // Skip static serving in relay mode, show helpful message on root
    if (options.relayMode) {
        const officialUrl = options.officialWebUrl || 'https://app.hapi.run'
        app.get('/', (c) => {
            return c.html(`<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><title>HAPI Hub</title></head>
<body style="font-family: system-ui; padding: 2rem; max-width: 600px;">
<h1>HAPI Hub</h1>
<p>This hub is running in relay mode. Please use the official web app:</p>
<p><a href="${officialUrl}">${officialUrl}</a></p>
<details>
<summary>Why am I seeing this?</summary>
<p style="margin-top: 0.5rem; color: #666;">
When relay mode is enabled, all traffic flows through our relay infrastructure with end-to-end encryption.
To reduce bandwidth and improve performance, the frontend is served separately
from GitHub Pages instead of through the relay tunnel.
</p>
</details>
</body>
</html>`)
        })
        return app
    }

    if (options.embeddedAssetMap) {
        const embeddedAssetMap = options.embeddedAssetMap
        const indexHtmlAsset = embeddedAssetMap.get('/index.html')

        if (!indexHtmlAsset) {
            app.get('*', (c) => {
                return c.text(
                    'Embedded Mini App is missing index.html. Rebuild the executable after running bun run build:web.',
                    503
                )
            })
            return app
        }

        app.use('*', async (c, next) => {
            if (c.req.path.startsWith('/api')) {
                return await next()
            }

            if (c.req.method !== 'GET' && c.req.method !== 'HEAD') {
                return await next()
            }

            const asset = embeddedAssetMap.get(c.req.path)
            if (asset) {
                return serveEmbeddedAsset(asset)
            }

            return await next()
        })

        app.get('*', async (c, next) => {
            if (c.req.path.startsWith('/api')) {
                await next()
                return
            }

            return serveEmbeddedAsset(indexHtmlAsset)
        })

        return app
    }

    const { distDir, indexHtmlPath } = findWebappDistDir()

    if (!existsSync(indexHtmlPath)) {
        app.get('/', (c) => {
            return c.text(
                'Mini App is not built.\n\nRun:\n  cd web\n  bun install\n  bun run build\n',
                503
            )
        })
        return app
    }

    app.use('/assets/*', serveStatic({ root: distDir }))

    app.use('*', async (c, next) => {
        if (c.req.path.startsWith('/api')) {
            await next()
            return
        }

        return await serveStatic({ root: distDir })(c, next)
    })

    app.get('*', async (c, next) => {
        if (c.req.path.startsWith('/api')) {
            await next()
            return
        }

        return await serveStatic({ root: distDir, path: 'index.html' })(c, next)
    })

    return app
}

export async function startWebServer(options: {
    getSyncEngine: () => SyncEngine | null
    getSseManager: () => SSEManager | null
    getVisibilityTracker: () => VisibilityTracker | null
    jwtSecret: Uint8Array
    store: Store
    accountAuth?: AccountCenterAuth | null
    vapidPublicKey: string
    socketEngine: SocketEngine
    corsOrigins?: string[]
    relayMode?: boolean
    officialWebUrl?: string
}): Promise<BunServer<WebSocketData>> {
    const isCompiled = isBunCompiled()
    const embeddedAssetMap = isCompiled ? await loadEmbeddedAssetMap() : null
    const app = createWebApp({
        getSyncEngine: options.getSyncEngine,
        getSseManager: options.getSseManager,
        getVisibilityTracker: options.getVisibilityTracker,
        jwtSecret: options.jwtSecret,
        store: options.store,
        accountAuth: options.accountAuth,
        vapidPublicKey: options.vapidPublicKey,
        corsOrigins: options.corsOrigins,
        embeddedAssetMap,
        relayMode: options.relayMode,
        officialWebUrl: options.officialWebUrl
    })

    const configuration = getConfiguration()
    const socketHandler = options.socketEngine.handler()

    // Wrap socket.io websocket handler to also support Gemini/Qwen proxy connections
    const originalWsHandler = socketHandler.websocket
    const geminiProxyHandler = createGeminiProxyWebSocketHandler()
    const qwenProxyHandler = createQwenProxyWebSocketHandler()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const server = (Bun.serve as any)({
        hostname: configuration.listenHost,
        port: configuration.listenPort,
        idleTimeout: Math.max(30, socketHandler.idleTimeout),
        maxRequestBodySize: Math.max(socketHandler.maxRequestBodySize, 68 * 1024 * 1024),
        websocket: {
            ...originalWsHandler,
            // Advertise permessage-deflate. Negotiation alone compresses
            // nothing in Bun — each send() opts in — so open() below also
            // makes compression the default for flagless sends. See
            // wsCompression.ts for the contract.
            perMessageDeflate: true,
            open(ws: unknown) {
                applyDefaultWsCompression(ws as ServerWebSocket<unknown>)
                const wsAny = ws as ServerWebSocket<{ _qwenProxy?: boolean; _geminiProxy?: boolean }>
                if (wsAny.data?._geminiProxy) {
                    geminiProxyHandler.open(wsAny)
                } else if (wsAny.data?._qwenProxy) {
                    qwenProxyHandler.open(wsAny)
                } else {
                    originalWsHandler.open?.(ws as never)
                }
            },
            message(ws: unknown, message: unknown) {
                const wsAny = ws as ServerWebSocket<{ _qwenProxy?: boolean; _geminiProxy?: boolean }>
                if (wsAny.data?._geminiProxy) {
                    geminiProxyHandler.message(wsAny, message as string)
                } else if (wsAny.data?._qwenProxy) {
                    qwenProxyHandler.message(wsAny, message as string)
                } else {
                    originalWsHandler.message?.(ws as never, message as never)
                }
            },
            close(ws: unknown, code: number, reason: string) {
                const wsAny = ws as ServerWebSocket<{ _qwenProxy?: boolean; _geminiProxy?: boolean }>
                if (wsAny.data?._geminiProxy) {
                    geminiProxyHandler.close(wsAny, code, reason)
                } else if (wsAny.data?._qwenProxy) {
                    qwenProxyHandler.close(wsAny, code, reason)
                } else {
                    originalWsHandler.close?.(ws as never, code as never, reason as never)
                }
            }
        },
        fetch: async (req: Request, server: { upgrade: (req: Request, opts?: unknown) => boolean }) => {
            const url = new URL(req.url)
            if (url.pathname.startsWith('/socket.io/')) {
                return socketHandler.fetch(req, server as never)
            }

            // Voice WebSocket proxies — require JWT auth via query param
            // (browser WebSocket API cannot set custom headers)
            if (url.pathname === '/api/voice/gemini-ws' || url.pathname === '/api/voice/qwen-ws') {
                const token = url.searchParams.get('token')
                if (!token) {
                    return new Response('Missing authorization token', { status: 401 })
                }
                try {
                    const verified = await jwtVerify(token, options.jwtSecret, { algorithms: ['HS256'] })
                    const claims = {
                        aid: typeof verified.payload.aid === 'string' ? verified.payload.aid : undefined,
                        sid: typeof verified.payload.sid === 'string' ? verified.payload.sid : undefined
                    }
                    if (!isAccountJwtSessionActive(options.accountAuth, claims)) {
                        return new Response('Account session has ended', { status: 401 })
                    }
                } catch {
                    return new Response('Invalid token', { status: 401 })
                }
            }

            // Gemini Live WebSocket proxy
            if (url.pathname === '/api/voice/gemini-ws') {
                const env = getProviderEnvironment()
                const apiKey = env.GEMINI_API_KEY || env.GOOGLE_API_KEY
                if (!apiKey) {
                    return new Response('Gemini API key not configured', { status: 400 })
                }
                const language = url.searchParams.get('language') ?? undefined
                const voiceParam = url.searchParams.get('voice')?.trim() || undefined
                const systemInstruction = decodeVoiceSystemPromptParam(url.searchParams.get('systemPrompt'))
                const affectiveDialog = url.searchParams.get('affectiveDialog') === '1'
                const upgraded = (server as unknown as { upgrade: (req: Request, opts: unknown) => boolean }).upgrade(req, {
                    data: { _geminiProxy: true, apiKey, language, voiceName: voiceParam, systemInstruction, affectiveDialog }
                })
                if (!upgraded) {
                    return new Response('WebSocket upgrade failed', { status: 500 })
                }
                return undefined as unknown as Response
            }
            // Qwen Realtime WebSocket proxy
            if (url.pathname === '/api/voice/qwen-ws') {
                const env = getProviderEnvironment()
                const apiKey = env.DASHSCOPE_API_KEY || env.QWEN_API_KEY
                const model = QWEN_REALTIME_MODEL
                const language = url.searchParams.get('language') ?? undefined
                const voiceParam = url.searchParams.get('voice')?.trim() || undefined
                const systemInstruction = decodeVoiceSystemPromptParam(url.searchParams.get('systemPrompt'))
                if (!apiKey) {
                    return new Response('DashScope API key not configured', { status: 400 })
                }
                const upgraded = (server as unknown as { upgrade: (req: Request, opts: unknown) => boolean }).upgrade(req, {
                    data: { _qwenProxy: true, apiKey, model, language, voiceName: voiceParam, systemInstruction }
                })
                if (!upgraded) {
                    return new Response('WebSocket upgrade failed', { status: 500 })
                }
                return undefined as unknown as Response
            }

            return app.fetch(req)
        }
    })

    console.log(`[Web] hub listening on ${configuration.listenHost}:${configuration.listenPort}`)
    console.log(`[Web] public URL: ${configuration.publicUrl}`)

    return server
}
