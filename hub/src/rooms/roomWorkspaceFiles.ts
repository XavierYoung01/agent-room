import { constants } from 'node:fs'
import { open, readFile, realpath, stat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { z } from 'zod'
import type { Store } from '../store'
import type { SyncEngine } from '../sync/syncEngine'
import { getConfiguration } from '../configuration'
import { hasLocalRunnerRegistration, type LocalClaudeHistoryOptions } from './claudeInputReceipts'
import { RoomAuthorizationError, RoomConflictError, RoomNotFoundError, RoomValidationError } from './errors'

export const MAX_ROOM_EVENT_FILE_BYTES = 64 * 1024 * 1024

export function roomFileLocalOptions(): LocalClaudeHistoryOptions {
    const config = getConfiguration()
    return { dataDir: config.dataDir, listenPort: config.listenPort, cliApiToken: config.cliApiToken }
}

export function workspacePathWithoutRepeatedName(workspace: string, path: string): string | null {
    if (isAbsolute(path)) return null
    const prefix = basename(workspace) + sep
    const relativePath = path.replace(/^(?:\.\/)+/, '')
    return relativePath.startsWith(prefix) ? relativePath.slice(prefix.length) || null : null
}

function contained(root: string, path: string): boolean {
    const rel = relative(root, path)
    return Boolean(rel) && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

function cleanAbsolutePath(path: string): boolean {
    return isAbsolute(path) && path === resolve(path) && !/[\x00-\x1f\x7f]/.test(path)
}

const absolutePath = z.string().max(4096).refine(cleanAbsolutePath)
const grants = z.array(z.object({
    roomId: z.string().min(1),
    machineId: z.string().min(1),
    kind: z.enum(['file', 'directory']),
    path: absolutePath,
    mountPoint: absolutePath.optional()
}).strict().refine(grant => !grant.mountPoint || grant.path === grant.mountPoint
    || contained(grant.mountPoint, grant.path))).max(256)
const sharedRoots = z.array(absolutePath).max(256)
const rootAliases = z.array(z.object({
    path: absolutePath,
    target: absolutePath,
    mountPoint: absolutePath.optional()
}).strict().refine(alias => alias.path !== alias.target && (
    !alias.mountPoint || alias.mountPoint === alias.target || contained(alias.mountPoint, alias.target)
))).max(256)

async function readFilePolicy<T>(dataDir: string, file: string, schema: z.ZodType<T>): Promise<T | null> {
    let raw: unknown
    try { raw = JSON.parse(await readFile(join(dataDir, file), 'utf8')) }
    catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
        throw new RoomConflictError(`Unable to read ${file} on the Runner host.`)
    }
    const parsed = schema.safeParse(raw)
    if (!parsed.success)
        throw new RoomConflictError(`Invalid ${file} on the Runner host.`)
    return parsed.data
}

async function findFileGrant(dataDir: string, roomId: string, machineId: string, path: string) {
    const configured = await readFilePolicy(dataDir, 'room-file-grants.json', grants)
    const grant = configured?.find(grant => grant.roomId === roomId && grant.machineId === machineId && (
        grant.kind === 'file' ? grant.path === path : contained(grant.path, path)
    ))
    if (grant) return grant
    const aliases = await readFilePolicy(dataDir, 'room-file-root-aliases.json', rootAliases)
    const alias = aliases?.find(alias => contained(alias.path, path) || contained(alias.target, path))
    if (alias) return alias
    const roots = await readFilePolicy(dataDir, 'room-file-roots.json', sharedRoots)
    const root = roots?.find(root => contained(root, path))
    return root ? { kind: 'directory' as const, path: root, mountPoint: undefined } : null
}

async function checkGrantMount(mountPoint: string): Promise<void> {
    try {
        const mounted = await stat(mountPoint)
        const parent = await stat(dirname(mountPoint))
        if (mounted.isDirectory() && mounted.dev !== parent.dev && await realpath(mountPoint) === mountPoint) return
    } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'ENODEV' && code !== 'ENXIO') throw error
    }
    throw new RoomConflictError('The volume authorized for this file is not mounted on the Runner host.')
}

async function realpathIfPresent(path: string): Promise<string | null> {
    try { return await realpath(path) }
    catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code === 'ENOENT' || code === 'ENOTDIR') return null
        throw error
    }
}

type FileGrant = NonNullable<Awaited<ReturnType<typeof findFileGrant>>>

async function checkFileGrant(grant: FileGrant): Promise<void> {
    if (grant.mountPoint) await checkGrantMount(grant.mountPoint)
    if ('target' in grant && await realpathIfPresent(grant.path) !== grant.target)
        throw new RoomConflictError('The configured file directory no longer points to its authorized target.')
}

/** Read a complete file from the attested local Runner and recheck its scope. */
export async function readRoomWorkspaceFile(binding: () => ReturnType<Store['rooms']['nativeOwnerSession']>,
    engine: SyncEngine | null, namespace: string, path: string, options: LocalClaudeHistoryOptions) {
    try { return await readBoundRoomFile(binding, engine, namespace, path, options) }
    catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code === 'EACCES' || code === 'EPERM')
            throw new RoomAuthorizationError('The Runner host does not have filesystem permission to read this file.')
        if (code === 'ENODEV' || code === 'ENXIO' || code === 'ENOTCONN' || code === 'ESTALE')
            throw new RoomConflictError('The volume containing this file is unavailable on the Runner host.')
        throw error
    }
}

async function readBoundRoomFile(binding: () => ReturnType<Store['rooms']['nativeOwnerSession']>,
    engine: SyncEngine | null, namespace: string, path: string, options: LocalClaudeHistoryOptions) {
    const target = binding(), r = target.reservation
    if (!r.machineId || !engine?.getMachine(r.machineId)?.active
        || engine.getMachine(r.machineId)?.namespace !== namespace
        || !await hasLocalRunnerRegistration(r.machineId, options))
        throw new RoomConflictError('The message author’s registered local workspace is unavailable')
    const sessionIdentity = () => {
        const session = engine.getSessionByNamespace(target.member.sessionId!, namespace)
        const metadata = session?.metadata
        const nativeId = r.provider === 'claude' ? metadata?.claudeSessionId
            : r.provider === 'pi' ? metadata?.piSessionId
            : r.provider === 'agy' ? metadata?.agySessionId : metadata?.codexSessionId
        const fingerprint = r.provider === 'claude' ? metadata?.claudeStoreFingerprint
            : r.provider === 'pi' ? metadata?.piStoreFingerprint
            : r.provider === 'agy' ? metadata?.agyStoreFingerprint : metadata?.codexStoreFingerprint
        if (!session?.active || nativeId !== r.nativeSessionKey || fingerprint !== r.providerStoreFingerprint
            || typeof metadata?.path !== 'string' || !metadata.path)
            throw new RoomConflictError('Connect the message author’s same Agent to preview this current file')
        return metadata.path
    }
    const sessionPath = sessionIdentity()
    const signature = (value: ReturnType<typeof binding>) => JSON.stringify([
        value.member.id, value.member.sessionId, value.member.controlEpoch, value.member.machineId,
        value.reservation.commandId, value.reservation.workspace, value.reservation.nativeSessionKey,
        value.reservation.providerStoreFingerprint, value.credentialId
    ])
    const original = signature(target)
    const root = await realpath(r.workspace)
    if (root !== resolve(r.workspace)) throw new RoomConflictError('The message author’s workspace directory changed')
    if (await realpath(sessionPath) !== root)
        throw new RoomConflictError('The message author’s workspace identity changed')
    if (/[\x00-\x1f\x7f]/.test(path) || (!isAbsolute(path) && (/^[a-z][a-z\d+.-]*:|^~/i.test(path) || path.split('/').includes('..'))))
        throw new RoomAuthorizationError('Invalid workspace-relative file path. Use the verified absolute path.')
    let lexical = resolve(root, path)
    let grant: Awaited<ReturnType<typeof findFileGrant>> = null
    if (!contained(root, lexical)) {
        if (!cleanAbsolutePath(path)) throw new RoomAuthorizationError('File is outside the message author’s workspace')
        grant = await findFileGrant(options.dataDir, r.roomId, r.machineId, path)
        if (!grant) throw new RoomAuthorizationError('This absolute path is outside the workspace and has no Room file grant.')
        await checkFileGrant(grant)
    }
    let canonical = await realpathIfPresent(lexical)
    if (canonical === null) {
        // Prefer an actual nested file and remove at most one prefix.
        const alternative = workspacePathWithoutRepeatedName(root, path)
        if (alternative) {
            lexical = resolve(root, alternative)
            if (!contained(root, lexical)) throw new RoomAuthorizationError('File is outside the message author’s workspace')
            canonical = await realpathIfPresent(lexical)
        }
    }
    if (canonical === null) throw new RoomNotFoundError(isAbsolute(path)
        ? 'The linked file does not exist at that absolute path.'
        : 'The linked file was not found in the author’s workspace. Ask the Agent for its verified absolute path.')
    const expected = grant && 'target' in grant && contained(grant.path, lexical)
        ? resolve(grant.target, relative(grant.path, lexical)) : lexical
    if (grant ? canonical !== expected : !contained(root, canonical))
        throw new RoomAuthorizationError(grant
            ? 'The authorized absolute path resolves through a symbolic link. Link to the verified real path.'
            : 'File is outside the message author’s workspace')
    const initial = await stat(canonical)
    const requirePreviewable = (info: typeof initial) => {
        if (!info.isFile()) throw new RoomValidationError('Only regular files can be previewed')
        if (info.size > MAX_ROOM_EVENT_FILE_BYTES)
            throw new RoomValidationError('This file exceeds the 64 MiB preview limit; no content was truncated')
    }
    requirePreviewable(initial)
    const file = await open(canonical, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    let result: { success: true; content: string; size: number; modified: number; resolvedPath: string }
    try {
        const before = await file.stat()
        requirePreviewable(before)
        const actual = await stat(canonical)
        if (actual.dev !== before.dev || actual.ino !== before.ino || await realpath(lexical) !== canonical
            || await realpath(r.workspace) !== root)
            throw new RoomConflictError('File changed while opening; try again')
        // Bound allocation and reads even if the file grows after stat.
        // One sentinel byte detects growth; a partial file is never shown.
        const buffer = Buffer.alloc(before.size + 1)
        let length = 0
        while (length < buffer.length) {
            const { bytesRead } = await file.read(buffer, length, buffer.length - length, null)
            if (!bytesRead) break
            length += bytesRead
        }
        const bytes = buffer.subarray(0, length)
        const after = await file.stat(), current = binding()
        if (signature(current) !== original || !engine.getMachine(r.machineId)?.active
            || engine.getMachine(r.machineId)?.namespace !== namespace || sessionIdentity() !== sessionPath
            || !await hasLocalRunnerRegistration(r.machineId, options))
            throw new RoomConflictError('Agent binding changed; reopen this file')
        if (grant) {
            await checkFileGrant(grant)
            const currentGrant = await findFileGrant(options.dataDir, r.roomId, r.machineId, path)
            if (!currentGrant || JSON.stringify(currentGrant) !== JSON.stringify(grant))
                throw new RoomAuthorizationError('The Room file grant changed while reading. Reopen this file.')
        }
        const finalPath = await stat(canonical)
        if (before.size !== bytes.length || after.size !== before.size || after.mtimeMs !== before.mtimeMs
            || finalPath.dev !== after.dev || finalPath.ino !== after.ino || finalPath.ctimeMs !== after.ctimeMs
            || await realpath(lexical) !== canonical || await realpath(r.workspace) !== root)
            throw new RoomConflictError('File changed while reading; try again')
        result = { success: true, content: bytes.toString('base64'), size: bytes.length, modified: after.mtimeMs, resolvedPath: canonical }
    } finally { await file.close() }
    // No asynchronous work follows this final authorization check.
    const machine = engine.getMachine(r.machineId)
    if (signature(binding()) !== original || sessionIdentity() !== sessionPath
        || !machine?.active || machine.namespace !== namespace)
        throw new RoomConflictError('Agent binding changed; reopen this file')
    return result
}
