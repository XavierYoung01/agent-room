import { timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { Hono } from 'hono'
import { z } from 'zod'
import type { Store } from '../../store'
import { RoomAuthorizationError, RoomConflictError, RoomNotFoundError, RoomValidationError } from '../../store'
import { resolveWebTerminalTab, webTerminalInventoryConfig } from '../../rooms/webTerminalInventory'
import type { SSEManager } from '../../sse/sseManager'
import type { WebAppEnv } from '../middleware/auth'

const identitySchema = z.object({
    roomId: z.string().uuid(), memberId: z.string().uuid(), sessionId: z.string().min(1).max(200),
    paneId: z.string().regex(/^%\d+$/), socket: z.string().min(1).max(200)
})
const questionSchema = identitySchema.extend({
    toolUseId: z.string().min(1).max(200), question: z.string().trim().min(1).max(2000),
    options: z.array(z.string().trim().min(1).max(500)).min(2).max(4)
})
function questionWaitMs(): number {
    const configured = Number(process.env.AGENT_ROOM_CLAUDE_QUESTION_WAIT_MS ?? 90_000)
    return Number.isFinite(configured) ? Math.max(15_000, Math.min(180_000, Math.round(configured))) : 90_000
}
type Identity = z.infer<typeof identitySchema>

function safeToken(received: string | undefined, expected: string): boolean {
    if (!received || !expected) return false
    const a = Buffer.from(received), b = Buffer.from(expected)
    return a.length === b.length && timingSafeEqual(a, b)
}

export function createRoomClaudeHookRoutes(
    store: Store,
    tokenFile: string,
    getSseManager: () => SSEManager | null,
    wakeManager?: (namespace: string, roomId: string) => void,
    wakeDeliveries?: () => void,
    resolvePane: (tabId: string, socket: string) => Promise<string | null> = async (tabId, socket) => {
        const config = webTerminalInventoryConfig()
        if (socket !== config.tmuxSocket) return null
        const tab = resolveWebTerminalTab(tabId, config)
        if (!tab) return null
        const child = Bun.spawn([config.tmuxBin, '-L', socket, 'display-message', '-p', '-t', tab.tmux_session, '#{pane_id}'], { stdout: 'pipe', stderr: 'ignore' })
        const [output, exitCode] = await Promise.all([new Response(child.stdout).text(), child.exited])
        return exitCode === 0 ? output.trim() : null
    }
): Hono<WebAppEnv> {
    const app = new Hono<WebAppEnv>()
    app.use('*', async (c, next) => {
        let expected = ''
        try { expected = readFileSync(tokenFile, 'utf8').trim() } catch { /* fail closed */ }
        if (!safeToken(c.req.header('x-agent-room-token'), expected)) return c.json({ error: 'Invalid local Agent Room hook credential' }, 401)
        return next()
    })
    const fail = (c: Parameters<Parameters<Hono<WebAppEnv>['onError']>[0]>[1], error: unknown): Response => {
        if (error instanceof RoomAuthorizationError) return c.json({ error: error.message }, 403)
        if (error instanceof RoomNotFoundError) return c.json({ error: error.message }, 404)
        if (error instanceof RoomConflictError) return c.json({ error: error.message }, 409)
        if (error instanceof RoomValidationError) return c.json({ error: error.message }, 422)
        throw error
    }
    const parseBody = async (c: Parameters<Parameters<Hono<WebAppEnv>['onError']>[0]>[1]) => identitySchema.safeParse(await c.req.json().catch(() => null))
    const announce = (identity: Identity) => {
        const snapshot = store.rooms.getSnapshot(store.rooms.readForLocalWorker(identity.roomId, identity.memberId, Number.MAX_SAFE_INTEGER, 1).snapshot.room.namespace, identity.roomId)
        getSseManager()?.broadcast({ type: 'room-inventory-changed', namespace: snapshot.room.namespace, observedAt: Date.now() })
    }

    app.post('/session-start', async c => {
        const parsed = await parseBody(c)
        if (!parsed.success) return c.json({ error: 'Invalid hook identity' }, 400)
        try {
            const input = parsed.data
            const target = store.rooms.claudeBindingTarget(input.roomId, input.memberId)
            if (input.socket !== webTerminalInventoryConfig().tmuxSocket || await resolvePane(target.tabId, input.socket) !== input.paneId) {
                return c.json({ error: 'Claude hook pane does not match the enrolled Web Terminal tab' }, 403)
            }
            store.rooms.bindClaudeSession(input.roomId, input.memberId, { ...input, controlEpoch: target.controlEpoch })
            announce(input)
            return c.json({ bound: true, controlEpoch: target.controlEpoch })
        } catch (error) { return fail(c, error) }
    })

    app.post('/context', async c => {
        const parsed = await parseBody(c)
        if (!parsed.success) return c.json({ error: 'Invalid hook identity' }, 400)
        try {
            const x = parsed.data
            const context = store.rooms.claudeNativeContext(x.roomId, x.memberId, x.sessionId, x.paneId, x.socket)
            const turnId = store.rooms.beginClaudeReachTurn(x.roomId, x.memberId, x.sessionId, x.paneId, x.socket)
            store.rooms.setClaudeNativeState(x.roomId, x.memberId, x.sessionId, x.paneId, x.socket, 'running')
            announce(x)
            c.header('Cache-Control', 'no-store')
            return c.json({ ...context, turnId })
        } catch (error) { return fail(c, error) }
    })

    // Room roster/unread context remains available even when the local native
    // turn lock is stale or contended. This route never begins quota evidence.
    app.post('/context-only', async c => {
        const parsed = await parseBody(c)
        if (!parsed.success) return c.json({ error: 'Invalid hook identity' }, 400)
        try {
            const x = parsed.data
            const context = store.rooms.claudeNativeContext(x.roomId, x.memberId, x.sessionId, x.paneId, x.socket)
            c.header('Cache-Control', 'no-store')
            return c.json(context)
        } catch (error) { return fail(c, error) }
    })

    app.post('/turn-end', async c => {
        const parsed = identitySchema.extend({ turnId: z.string().uuid(), outcome: z.enum(['success', 'rate_limit', 'other_failure']) })
            .safeParse(await c.req.json().catch(() => null))
        if (!parsed.success) return c.json({ error: 'Invalid native turn evidence' }, 400)
        try {
            const x = parsed.data
            const changed = store.rooms.finishClaudeReachTurn(x.roomId, x.memberId, x.sessionId, x.paneId,
                x.socket, x.turnId, x.outcome)
            if (changed) { announce(x); wakeDeliveries?.() }
            return c.json({ changed })
        } catch (error) { return fail(c, error) }
    })

    app.post('/state', async c => {
        const parsed = identitySchema.extend({ state: z.enum(['running', 'idle', 'waiting_user', 'waiting_approval', 'offline']) }).safeParse(await c.req.json().catch(() => null))
        if (!parsed.success) return c.json({ error: 'Invalid hook state' }, 400)
        try {
            const x = parsed.data
            store.rooms.setClaudeNativeState(x.roomId, x.memberId, x.sessionId, x.paneId, x.socket, x.state)
            announce(x)
            return c.json({ ok: true })
        } catch (error) { return fail(c, error) }
    })

    app.post('/question', async c => {
        const parsed = questionSchema.safeParse(await c.req.json().catch(() => null))
        if (!parsed.success) return c.json({ error: 'Only a bounded single-choice AskUserQuestion is supported' }, 422)
        try {
            const x = parsed.data
            const result = store.rooms.registerClaudeQuestion(x.roomId, x.memberId, x.sessionId, x.paneId, x.socket, {
                toolUseId: x.toolUseId, question: x.question, options: x.options, expiresAt: Date.now() + questionWaitMs()
            })
            if (result.inserted) {
                getSseManager()?.broadcast({ type: 'room-event', namespace: result.namespace, roomId: x.roomId, eventId: result.event.id, seq: result.event.seq })
                wakeManager?.(result.namespace, x.roomId)
            }
            return c.json({ requestId: result.question.requestId, expiresAt: result.question.expiresAt, state: result.question.state }, result.inserted ? 201 : 200)
        } catch (error) { return fail(c, error) }
    })

    app.post('/question/consume', async c => {
        const parsed = identitySchema.extend({ requestId: z.string().uuid() }).safeParse(await c.req.json().catch(() => null))
        if (!parsed.success) return c.json({ error: 'Invalid question lookup' }, 400)
        try {
            const x = parsed.data
            c.header('Cache-Control', 'no-store')
            const result = store.rooms.consumeClaudeQuestion(x.roomId, x.memberId, x.sessionId, x.paneId, x.socket, x.requestId)
            if (result.answer) announce(x)
            return c.json(result)
        } catch (error) { return fail(c, error) }
    })
    const permissionSchema = identitySchema.extend({
        requestId: z.string().uuid(), toolName: z.string().min(1).max(100),
        toolInput: z.record(z.string(), z.unknown()), cwd: z.string().max(2_000), expiresAt: z.number().int().positive()
    })
    app.post('/permission/register', async c => {
        const parsed = permissionSchema.safeParse(await c.req.json().catch(() => null))
        if (!parsed.success) return c.json({ error: 'Invalid native permission request' }, 400)
        const x = parsed.data
        if (x.expiresAt <= Date.now() || x.expiresAt > Date.now() + 90_000 || JSON.stringify(x.toolInput).length > 32_000)
            return c.json({ error: 'Permission request exceeds bounds' }, 422)
        try {
            const result = store.rooms.registerClaudePermission(x.roomId, x.memberId, x.sessionId, x.paneId, x.socket, x)
            if (result.inserted) getSseManager()?.broadcast({ type: 'room-event', namespace: result.namespace,
                roomId: x.roomId, eventId: result.event.id, seq: result.event.seq })
            c.header('Cache-Control', 'no-store')
            return c.json(result.prompt, result.inserted ? 201 : 200)
        } catch (error) { return fail(c, error) }
    })
    app.post('/permission/poll', async c => {
        const parsed = identitySchema.extend({ requestId: z.string().uuid() }).safeParse(await c.req.json().catch(() => null))
        if (!parsed.success) return c.json({ error: 'Invalid native permission poll' }, 400)
        try {
            const x = parsed.data
            c.header('Cache-Control', 'no-store')
            return c.json(store.rooms.pollClaudePermission(x.roomId, x.memberId, x.sessionId, x.paneId, x.socket, x.requestId))
        } catch (error) { return fail(c, error) }
    })
    app.post('/attention', async c => {
        const parsed = identitySchema.extend({ type: z.enum(['permission_prompt', 'elicitation_dialog', 'elicitation_url_dialog', 'agent_needs_input', 'quota_auto_resume_stale', 'quota_auto_resume_disabled']) }).safeParse(await c.req.json().catch(() => null))
        if (!parsed.success) return c.json({ error: 'Invalid native attention event' }, 400)
        try {
            const x = parsed.data
            if (x.type === 'permission_prompt' && store.rooms.hasRecentClaudePermission(x.roomId, x.memberId, x.sessionId, x.paneId, x.socket))
                return c.json({ inserted: false, coveredByNativePrompt: true })
            const result = store.rooms.reportClaudeAttention(x.roomId, x.memberId, x.sessionId, x.paneId, x.socket, x.type)
            if (result.inserted) {
                getSseManager()?.broadcast({ type: 'room-event', namespace: result.namespace, roomId: x.roomId, eventId: result.event.id, seq: result.event.seq })
                wakeManager?.(result.namespace, x.roomId)
            }
            announce(x)
            return c.json({ eventId: result.event.id, inserted: result.inserted })
        } catch (error) { return fail(c, error) }
    })

    const waiterSchema = identitySchema.extend({ waiterId: z.string().uuid() })
    app.post('/waiter/register', async c => {
        const parsed = waiterSchema.safeParse(await c.req.json().catch(() => null))
        if (!parsed.success) return c.json({ error: 'Invalid waiter registration' }, 400)
        try {
            const x = parsed.data
            const registered = store.rooms.registerClaudeWaiter(x.roomId, x.memberId, x.sessionId, x.paneId, x.socket, x.waiterId)
            wakeDeliveries?.()
            announce(x)
            return c.json(registered)
        } catch (error) { return fail(c, error) }
    })
    app.post('/waiter/poll', async c => {
        const parsed = waiterSchema.safeParse(await c.req.json().catch(() => null))
        if (!parsed.success) return c.json({ error: 'Invalid waiter poll' }, 400)
        try {
            const x = parsed.data
            c.header('Cache-Control', 'no-store')
            return c.json(store.rooms.pollClaudeWaiter(x.roomId, x.memberId, x.sessionId, x.paneId, x.socket, x.waiterId))
        } catch (error) { return fail(c, error) }
    })
    app.post('/waiter/ack', async c => {
        const parsed = waiterSchema.extend({ eventId: z.string().uuid(), turnId: z.string().uuid() })
            .safeParse(await c.req.json().catch(() => null))
        if (!parsed.success) return c.json({ error: 'Invalid waiter acknowledgement' }, 400)
        try {
            const x = parsed.data
            const acknowledged = store.rooms.acknowledgeClaudeWake(x.roomId, x.memberId, x.sessionId,
                x.paneId, x.socket, x.waiterId, x.eventId, x.turnId)
            return acknowledged ? c.json({ acknowledged: true }) : c.json({ error: 'Wake identity changed' }, 409)
        } catch (error) { return fail(c, error) }
    })
    app.post('/waiter/close', async c => {
        const parsed = waiterSchema.safeParse(await c.req.json().catch(() => null))
        if (!parsed.success) return c.json({ error: 'Invalid waiter close' }, 400)
        try {
            const x = parsed.data
            store.rooms.closeClaudeWaiter(x.roomId, x.memberId, x.sessionId, x.paneId, x.socket, x.waiterId)
            return c.json({ ok: true })
        } catch (error) { return fail(c, error) }
    })
    return app
}
