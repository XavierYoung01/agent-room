import { createHash, randomUUID } from 'node:crypto'
import { mkdir, writeFile, rename, readFile, readdir, realpath, lstat, open } from 'node:fs/promises'
import { join } from 'node:path'
import { constants } from 'node:fs'
import { configuration } from '@/configuration'
import { PiConnectionSchema, type PiConnection } from '@hapi/protocol/piConnection'
import type { RoomNativeTaskProcessBinding } from '@hapi/protocol/roomAgentPolicy'

type Identity = Pick<RoomNativeTaskProcessBinding, 'namespace' | 'roomId' | 'memberId'>
export function piRoomDirectory(identity: Identity, root = configuration.happyHomeDir): string {
    const key = createHash('sha256').update(JSON.stringify([identity.namespace, identity.roomId, identity.memberId])).digest('hex')
    return join(root, 'pi-room', key)
}
export async function writePrivateJson(path: string, value: unknown): Promise<void> {
    const temporary = `${path}.${randomUUID()}.tmp`
    await writeFile(temporary, JSON.stringify(value), { mode: 0o600, flag: 'wx' })
    await rename(temporary, path)
}
export async function preparePiRoomProfile(identity: Identity, raw: PiConnection, root?: string): Promise<string> {
    const connection = PiConnectionSchema.parse(raw)
    const dir = piRoomDirectory(identity, root)
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const stat = await lstat(dir)
    if (!stat.isDirectory() || (stat.mode & 0o077)) throw new Error('Pi Agent profile must be private')
    await mkdir(join(dir, 'sessions'), { recursive: true, mode: 0o700 })
    await writePrivateJson(join(dir, 'connection.json'), connection)
    await writePrivateJson(join(dir, 'models.json'), { providers: { 'agent-room': {
        baseUrl: connection.baseUrl.replace(/\/+$/, ''), api: 'openai-completions',
        // The configured key is always data, never a shell command or Pi interpolation expression.
        apiKey: '$AGENT_ROOM_PI_API_KEY', authHeader: true,
        models: [{ id: connection.model, name: connection.model, reasoning: false, input: ['text'],
            contextWindow: connection.contextWindow, maxTokens: connection.maxTokens,
            compat: { supportsStore: false, supportsDeveloperRole: false, supportsReasoningEffort: false, maxTokensField: 'max_tokens' } }]
    } } })
    await writePrivateJson(join(dir, 'settings.json'), { defaultProvider: 'agent-room', defaultModel: connection.model, defaultThinkingLevel: 'off' })
    return dir
}
export async function loadPiRoomProfile(identity: Identity, root?: string) {
    const dir = piRoomDirectory(identity, root)
    const connection = PiConnectionSchema.parse(JSON.parse(await readFile(join(dir, 'connection.json'), 'utf8')))
    const fingerprint = createHash('sha256').update(await realpath(dir)).digest('hex')
    return { dir, connection, fingerprint }
}
/** Only our private per-member store; never search another user's Pi home or fork a missing session. */
export async function findPiRoomSession(identity: Identity, id: string, workspace: string, root?: string): Promise<string> {
    const { dir } = await loadPiRoomProfile(identity, root)
    for (const file of await readdir(join(dir, 'sessions'))) {
        if (!file.endsWith('.jsonl')) continue
        const path = join(dir, 'sessions', file)
        const stat = await lstat(path)
        if (!stat.isFile() || stat.isSymbolicLink()) continue
        const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
        let first: string
        try {
            const buffer = Buffer.alloc(16_384)
            const {bytesRead} = await handle.read(buffer, 0, buffer.length, 0)
            first = buffer.subarray(0,bytesRead).toString('utf8').split('\n',1)[0]
        } finally { await handle.close() }
        try {
            const header = JSON.parse(first)
            if (header.type === 'session' && header.id === id && header.cwd && await realpath(header.cwd) === workspace) return path
        } catch { /* Malformed/unrelated file cannot establish this identity. */ }
    }
    throw new Error('Exact saved Pi conversation is unavailable in this Agent workspace')
}
