import { readFile, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { CommandDefinition } from './types'

type RoomAgentAction = 'read' | 'members' | 'post' | 'image-path'
export type RoomAgentOptions = {
    action: RoomAgentAction
    roomId: string
    memberId: string
    text?: string
    afterSeq?: number
    replyToEventId?: string
    imageId?: string
    limit: number
}

function argument(args: string[], name: string): string | undefined {
    const index = args.indexOf(name)
    return index >= 0 ? args[index + 1] : undefined
}

export function parseRoomAgentOptions(args: string[]): RoomAgentOptions {
    const action = args[0]
    if (action !== 'read' && action !== 'members' && action !== 'post' && action !== 'image-path') {
        throw new Error('Usage: hapi room-agent <read|members|post|image-path> --room <room-id> --member <member-id> [--text <message> --reply-to <event-uuid|#seq|seq>|--image <image-id>]')
    }
    const roomId = argument(args, '--room')
    const memberId = argument(args, '--member')
    if (!roomId || !memberId) throw new Error('--room and --member are required')
    const text = argument(args, '--text')
    const imageId = argument(args, '--image')
    if (action === 'post' && !text?.trim()) throw new Error('--text is required for room-agent post')
    if (action === 'image-path' && (!imageId || !/^[0-9a-f-]{36}$/i.test(imageId))) throw new Error('--image must be an image UUID')
    if (args.includes('--all') && args.includes('--after')) throw new Error('Use either --all or --after, not both')
    const afterSeq = args.includes('--all') ? 0 : args.includes('--after') ? Number(argument(args, '--after')) : undefined
    const replyToEventId = argument(args, '--reply-to')
    if (args.filter(value => value === '--reply-to').length > 1) throw new Error('Use exactly one --reply-to source event')
    if (args.includes('--reply-to') && action !== 'post') throw new Error('--reply-to is only valid for post')
    const validUuid = replyToEventId && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(replyToEventId)
    const validSeq = replyToEventId && /^#?[1-9][0-9]*$/.test(replyToEventId)
        && Number.isSafeInteger(Number(replyToEventId.replace('#', '')))
    if (args.includes('--reply-to') && !validUuid && !validSeq) {
        throw new Error('--reply-to must be an event UUID, #seq, or seq; choose the source explicitly')
    }
    const limit = Number(argument(args, '--limit') ?? '100')
    if (afterSeq !== undefined && (!Number.isSafeInteger(afterSeq) || afterSeq < 0)) throw new Error('--after must be a non-negative integer')
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw new Error('--limit must be between 1 and 200')
    return { action, roomId, memberId, text, imageId, afterSeq, replyToEventId, limit }
}

export async function runRoomAgent(args: string[], fetcher: typeof fetch = fetch): Promise<unknown> {
    const options = parseRoomAgentOptions(args)
    const baseUrl = (process.env.AGENT_ROOM_API_URL ?? 'http://127.0.0.1:3006').replace(/\/$/, '')
    const tokenFile = process.env.AGENT_ROOM_INTEGRATION_TOKEN_FILE
        ?? process.env.WEB_TERMINAL_INTEGRATION_TOKEN_FILE
        ?? join(homedir(), 'Library/Application Support/AgentRoom/state/credentials/web-terminal-integration-token')
    const stagingRoot = process.env.AGENT_ROOM_STAGING_ROOT
    if (stagingRoot) {
        if (!isAbsolute(stagingRoot) || !process.env.AGENT_ROOM_API_URL || !process.env.AGENT_ROOM_INTEGRATION_TOKEN_FILE
            || !isAbsolute(tokenFile)) throw new Error('Staging room-agent requires an explicit API URL and token file')
        const url = new URL(baseUrl)
        if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.port === '3006'
            || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
            throw new Error('Staging room-agent refuses the production Hub endpoint')
        }
        const root = await realpath(stagingRoot)
        const token = await realpath(tokenFile)
        const child = relative(root, token)
        if (!child || child === '..' || child.startsWith(`..${sep}`) || isAbsolute(child)
            || resolve(token) === resolve(join(homedir(), 'Library/Application Support/AgentRoom/state/credentials/web-terminal-integration-token'))) {
            throw new Error('Staging room-agent token must stay inside the staging root')
        }
    }
    const credential = (await readFile(tokenFile, 'utf8')).trim()
    if (!credential) throw new Error('The local Agent Room bridge credential is empty')
    const query = new URLSearchParams({ roomId: options.roomId, memberId: options.memberId })
    let path = `/api/internal/agent-room/member-tools/${options.action}`
    let init: RequestInit = { headers: { 'x-agent-room-token': credential } }
    if (options.action === 'read') {
        if (options.afterSeq !== undefined) query.set('afterSeq', String(options.afterSeq))
        query.set('limit', String(options.limit))
        path += `?${query}`
    } else if (options.action === 'members') {
        path += `?${query}`
    } else if (options.action === 'image-path') {
        query.set('imageId', options.imageId!)
        path += `?${query}`
    } else {
        init = {
            method: 'POST',
            headers: { 'x-agent-room-token': credential, 'content-type': 'application/json' },
            body: JSON.stringify({ roomId: options.roomId, memberId: options.memberId, commandId: crypto.randomUUID(), text: options.text, replyToEventId: options.replyToEventId })
        }
    }
    const response = await fetcher(`${baseUrl}${path}`, init)
    const body = await response.text()
    if (!response.ok) throw new Error(`Agent Room ${response.status}: ${body}`)
    const parsed = JSON.parse(body) as unknown
    process.stdout.write(`${JSON.stringify(parsed, null, 2)}\n`)
    return parsed
}

export const roomAgentCommand: CommandDefinition = {
    name: 'room-agent',
    requiresRuntimeAssets: false,
    run: async ({ commandArgs }) => { await runRoomAgent(commandArgs) }
}
