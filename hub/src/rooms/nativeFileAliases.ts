import { constants } from 'node:fs'
import { lstat, open, readFile, realpath } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { z } from 'zod'
import type { FileReadResponse } from '@hapi/protocol/apiTypes'

const MAX_PREVIEW_BYTES = 64 * 1024 * 1024
const absolutePath = z.string().max(4096).refine(path => isAbsolute(path) && resolve(path) === path)
const aliases = z.array(z.object({
    roomId: z.string().min(1),
    memberId: z.string().min(1),
    workspace: absolutePath,
    path: z.string().min(1).max(4096),
    target: absolutePath,
})).max(256)

type Conversation = { roomId: string; memberId: string; workspace: string }

/** A Hub operator can link exact files to a conversation in native-file-aliases.json.
 * Neither the conversation nor the request can supply a destination. */
export async function readNativeFileAlias(dataDir: string, conversation: Conversation, requestedPath: string): Promise<FileReadResponse | null> {
    if (requestedPath.split('/').includes('..')) return null
    const path = relative(conversation.workspace, resolve(conversation.workspace, requestedPath))
    if (!path || path === '..' || path.startsWith('../') || isAbsolute(path)) return null

    const configPath = join(dataDir, 'native-file-aliases.json')
    let config: string, configured: unknown
    try {
        config = await readFile(configPath, 'utf8')
        configured = JSON.parse(config)
    } catch {
        return null
    }
    const parsed = aliases.safeParse(configured)
    if (!parsed.success) return null
    const matches = parsed.data.filter(alias => alias.roomId === conversation.roomId && alias.memberId === conversation.memberId
        && alias.workspace === conversation.workspace && alias.path === path)
    if (matches.length !== 1) return null
    const { target } = matches[0]!

    const unavailable = { success: false, error: 'The linked source file is unavailable or changed while opening.' }
    try {
        if (await realpath(target) !== target) return unavailable
        const file = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
        try {
            const before = await file.stat()
            if (!before.isFile()) return unavailable
            if (before.size > MAX_PREVIEW_BYTES) return { success: false, error: 'This file exceeds the 64 MiB preview limit.' }
            const buffer = Buffer.alloc(before.size + 1)
            let length = 0
            while (length < buffer.length) {
                const { bytesRead } = await file.read(buffer, length, buffer.length - length, null)
                if (!bytesRead) break
                length += bytesRead
            }
            const after = await lstat(target)
            if (!after.isFile() || after.dev !== before.dev || after.ino !== before.ino || length !== before.size
                || after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs
                || await realpath(target) !== target || await readFile(configPath, 'utf8') !== config) return unavailable
            return { success: true, content: buffer.subarray(0, length).toString('base64'), size: length, modified: after.mtimeMs, resolvedPath: target }
        } finally {
            await file.close()
        }
    } catch {
        return unavailable
    }
}
