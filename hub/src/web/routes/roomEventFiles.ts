import { Hono } from 'hono'
import type { Store } from '../../store'
import type { SyncEngine } from '../../sync/syncEngine'
import type { WebAppEnv } from '../middleware/auth'
import { readRoomWorkspaceFile, roomFileLocalOptions } from '../../rooms/roomWorkspaceFiles'
import type { LocalClaudeHistoryOptions } from '../../rooms/claudeInputReceipts'
import { RoomAuthorizationError, RoomConflictError, RoomNotFoundError, RoomValidationError } from '../../rooms/errors'

export { MAX_ROOM_EVENT_FILE_BYTES } from '../../rooms/roomWorkspaceFiles'

function localPath(value: string, href = false, request = false): string | null {
    let path = (href || request) && value.startsWith('/') ? value : value.trim()
    if (href || !request || !path.startsWith('/')) path = path.replace(/\\([\\()[\] ])/g, '$1')
    if (href) {
        path = path.split(/[?#]/, 1)[0]!
        try { path = decodeURIComponent(path) } catch { return null }
    }
    if (!path.startsWith('/') || (!href && !request)) path = path.replace(/:\d+(?::\d+)?$/, '')
    if (!path || path.length > 4096 || /[\x00-\x1f\x7f]/.test(path)
        || path.startsWith('//') || /^[a-z][a-z\d+.-]*:/i.test(path) || path.startsWith('~')) return null
    return path
}

/** Only complete targets in this message can be requested. This is a small
 * destination scanner, not an HTML renderer; fenced code is never autolinked. */
export function roomMessageFileTargets(text: string): Set<string> {
    let fence = '', fenceLength = 0
    const body = text.split('\n').map(line => {
        const mark = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1]
        if (mark && (!fence || (mark[0] === fence && mark.length >= fenceLength))) {
            if (fence) fence = ''
            else { fence = mark[0]!; fenceLength = mark.length }
            return ''
        }
        return fence ? '' : line
    }).join('\n')
    const paths = new Set<string>()
    const add = (raw: string, href = false) => { const path = localPath(raw, href); if (path) paths.add(path) }
    for (const match of body.matchAll(/(`+)([^`\n]+)\1/g)) add(match[2]!)
    for (const match of body.matchAll(/\]\(\s*/g)) {
        let index = match.index! + match[0].length, raw = '', depth = 0
        const angle = body[index] === '<'
        if (angle) index++
        for (; index < body.length; index++) {
            const char = body[index]!
            if (char === '\\' && index + 1 < body.length) { raw += char + body[++index]; continue }
            if (angle ? char === '>' : (char === ')' && depth === 0) || /\s/.test(char)) break
            if (!angle && char === '(') depth++
            if (!angle && char === ')') depth--
            raw += char
        }
        add(raw, true)
    }
    for (const match of body.matchAll(/^ {0,3}\[[^\]\n]+\]:\s*(?:<([^>\n]+)>|(\S+))/gm)) add(match[1] ?? match[2]!, true)
    // Plain paths and inline-code citations used by Agents. Do not accept a
    // suffix of an external URL or a substring such as private-README.md.
    for (const match of body.matchAll(/[^\s`"'<>()[\]]+/g)) {
        const raw = match[0].replace(/[.,;!]+$/, '')
        if (/(?:^|\/)README$/i.test(raw) || /\.[a-z\d]{1,12}(?::\d+(?::\d+)?)?$/i.test(raw)) add(raw)
    }
    return paths
}

/** Owner-only current files, bound to the original message author. No Agent
 * input/RPC, historical content claim, or fallback to another workspace. */
export function createRoomEventFileRoutes(store: Store, getEngine: () => SyncEngine | null,
    getLocalOptions: () => LocalClaudeHistoryOptions = roomFileLocalOptions): Hono<WebAppEnv> {
    const app = new Hono<WebAppEnv>()
    app.onError((error, c) => {
        if (error instanceof RoomAuthorizationError) return c.json({ error: error.message }, 403)
        if (error instanceof RoomNotFoundError) return c.json({ error: error.message }, 404)
        if (error instanceof RoomConflictError) return c.json({ error: error.message }, 409)
        if (error instanceof RoomValidationError) return c.json({ error: error.message }, 422)
        return c.json({ error: 'Unable to read this file from the message author’s workspace.' }, 503)
    })
    app.get('/rooms/:id/events/:eventId/file', async c => {
        c.header('Cache-Control', 'private, no-store')
        const namespace = c.get('namespace'), roomId = c.req.param('id'), userId = c.get('userId')
        const snapshot = store.rooms.getSnapshot(namespace, roomId)
        if (snapshot.room.ownerUserId !== userId) throw new RoomAuthorizationError('Room owner required')
        const event = store.rooms.getRoomEvent(namespace, roomId, c.req.param('eventId'))
        if (event.kind !== 'message' || !['worker', 'manager'].includes(event.actor.kind))
            throw new RoomValidationError('This message has no Agent workspace file')
        const path = localPath(c.req.query('path') ?? '', false, true)
        if (!path || !roomMessageFileTargets(String(event.payload.text ?? '')).has(path))
            throw new RoomValidationError('Choose a local file linked in this message')
        const binding = () => {
            const current = store.rooms.getSnapshot(namespace, roomId).members.find(member => member.id === event.actor.id)
            if (!current || current.executionBackend !== 'native-hapi' || !current.sessionId || current.archivedAt)
                throw new RoomConflictError('The message author’s workspace is unavailable')
            return store.rooms.nativeOwnerSession(namespace, roomId, userId, current.id, current.controlEpoch)
        }
        const result = await readRoomWorkspaceFile(binding, getEngine(), namespace, path, getLocalOptions())
        const currentEvent = store.rooms.getRoomEvent(namespace, roomId, event.id)
        if (currentEvent.kind !== event.kind || currentEvent.actor.kind !== event.actor.kind
            || currentEvent.actor.id !== event.actor.id || currentEvent.payload.text !== event.payload.text)
            throw new RoomConflictError('Message changed; reopen this file')
        return c.json(result)
    })
    return app
}
