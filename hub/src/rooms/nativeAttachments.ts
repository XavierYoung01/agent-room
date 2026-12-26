import { createHash, randomUUID } from 'node:crypto'
import { constants, lstatSync, mkdirSync, openSync, closeSync, fstatSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { roomMediaRoot } from './roomImages'
import { RoomNotFoundError, RoomValidationError } from './errors'

export const MAX_NATIVE_ATTACHMENT_BYTES = 10 * 1024 * 1024
export const nativeAttachmentId = z.string().uuid()
const metadataSchema = z.object({ filename: z.string().min(1).max(200), mimeType: z.string().max(128) })

function diskName(filename: string): string {
    return 'file-' + filename.replace(/[^\p{L}\p{N}._ -]/gu, '_').slice(-60)
}

export function nativeAttachments(roomId: string, sessionId: string) {
    const root = join(roomMediaRoot(), nativeAttachmentId.parse(roomId), 'private-attachments',
        createHash('sha256').update(sessionId).digest('hex'))

    function directory(id: string, sent: boolean) {
        return join(root, nativeAttachmentId.parse(id), sent ? 'sent' : 'draft')
    }

    function verifiedDirectory(path: string): boolean {
        try {
            return realpathSync(path) === path && lstatSync(path).isDirectory()
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
            throw error
        }
    }

    function inspect(id: string, sent: boolean) {
        const dir = directory(id, sent)
        if (!verifiedDirectory(dir)) throw new RoomNotFoundError('Attachment is unavailable in this chat')
        const { filename, mimeType } = metadataSchema.parse(JSON.parse(readFileSync(join(dir, 'metadata.json'), 'utf8')))
        const path = join(dir, diskName(filename))
        const info = lstatSync(path)
        if (!info.isFile() || info.size > MAX_NATIVE_ATTACHMENT_BYTES)
            throw new RoomValidationError('Invalid attachment file')
        return { id, filename, mimeType, size: info.size, path }
    }

    return {
        upload(filename: string, mimeType: string, bytes: Buffer) {
            if (bytes.length > MAX_NATIVE_ATTACHMENT_BYTES) throw new RoomValidationError('Attachment exceeds 10 MiB')
            mkdirSync(root, { recursive: true, mode: 0o700 })
            if (!verifiedDirectory(root)) throw new RoomValidationError('Invalid attachment storage')
            const draftExpiry = Date.now() - 7 * 24 * 60 * 60 * 1000
            for (const entry of readdirSync(root)) {
                if (!nativeAttachmentId.safeParse(entry).success) continue
                const draft = directory(entry, false)
                if (verifiedDirectory(draft) && lstatSync(draft).mtimeMs < draftExpiry)
                    rmSync(join(root, entry), { recursive: true })
            }
            const id = randomUUID()
            const dir = directory(id, false)
            mkdirSync(dir, { recursive: true, mode: 0o700 })
            try {
                const meta = metadataSchema.parse({ filename, mimeType })
                writeFileSync(join(dir, 'metadata.json'), JSON.stringify(meta), { mode: 0o600, flag: 'wx' })
                writeFileSync(join(dir, diskName(filename)), bytes, { mode: 0o400, flag: 'wx' })
            } catch (error) {
                rmSync(join(root, id), { recursive: true, force: true })
                throw error
            }
            return id
        },
        removeDraft(id: string) {
            const dir = directory(id, false)
            if (verifiedDirectory(dir)) rmSync(join(root, id), { recursive: true })
        },
        admit(ids: string[]) {
            for (const id of ids) {
                if (!verifiedDirectory(directory(id, true))) inspect(id, false)
            }
            return ids.map(id => {
                if (!verifiedDirectory(directory(id, true)))
                    renameSync(directory(id, false), directory(id, true))
                return inspect(id, true)
            })
        },
        read(id: string) {
            const metadata = inspect(id, true)
            const fd = openSync(metadata.path, constants.O_NOFOLLOW | constants.O_NONBLOCK | constants.O_RDONLY)
            try {
                const info = fstatSync(fd)
                if (!info.isFile() || info.size !== metadata.size) throw new RoomValidationError('Attachment changed')
                const content = readFileSync(fd)
                if (content.length !== metadata.size) throw new RoomValidationError('Attachment changed')
                return { success: true as const, content: content.toString('base64'), fileName: metadata.filename }
            } finally { closeSync(fd) }
        }
    }
}
