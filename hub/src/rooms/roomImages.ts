import { createHash } from 'node:crypto'
import { chmodSync, closeSync, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, readdirSync, renameSync, rmSync, writeFileSync, constants } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import type { RoomImage } from '@hapi/protocol/rooms'

export const ROOM_IMAGE_INPUT_MAX = 10 * 1024 * 1024
const ROOM_IMAGE_PIXEL_MAX = 20_000_000
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const NORMALIZE_TEMP_PREFIX = 'agent-room-image-normalize-'

function cleanInterruptedNormalizationTemps(): void {
    for (const name of readdirSync(tmpdir())) {
        if (!name.startsWith(NORMALIZE_TEMP_PREFIX)) continue
        const path = join(tmpdir(), name)
        try {
            const stat = lstatSync(path)
            if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o700
                || Date.now() - stat.mtimeMs < 60 * 60 * 1000) continue
            rmSync(path, { recursive: true, force: true })
        } catch { /* A concurrent cleanup or inaccessible directory is left alone. */ }
    }
}

export function roomMediaRoot(): string {
    return resolve(process.env.AGENT_ROOM_MEDIA_ROOT ?? join(process.env.HAPI_HOME ?? join(process.env.HOME ?? '', 'Library/Application Support/AgentRoom/state'), 'room-media'))
}

function privateDirectory(path: string): void {
    if (existsSync(path) && lstatSync(path).isSymbolicLink()) throw new Error('Room media symlink is forbidden')
    mkdirSync(path, { recursive: true, mode: 0o700 })
    chmodSync(path, 0o700)
}

export function roomImagePath(image: Pick<RoomImage, 'id' | 'roomId' | 'mimeType'>): string {
    if (!UUID.test(image.roomId) || !UUID.test(image.id)) throw new Error('Invalid Room image identity')
    const root = roomMediaRoot()
    const extension = image.mimeType === 'image/jpeg' ? 'jpg' : image.mimeType === 'image/png' ? 'png' : null
    if (!extension) throw new Error('Invalid Room image MIME type')
    const path = resolve(root, image.roomId, `${image.id}.${extension}`)
    if (!path.startsWith(root + sep)) throw new Error('Room image path escaped its store')
    return path
}

function inputMime(bytes: Uint8Array): 'image/png' | 'image/jpeg' | 'image/webp' | null {
    if (bytes.length >= 8 && bytes.subarray(0, 8).every((byte, index) => byte === [137, 80, 78, 71, 13, 10, 26, 10][index])) return 'image/png'
    if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
    if (bytes.length >= 12 && Buffer.from(bytes.subarray(0, 4)).toString() === 'RIFF' && Buffer.from(bytes.subarray(8, 12)).toString() === 'WEBP') return 'image/webp'
    return null
}

function isAnimated(bytes: Uint8Array, mime: 'image/png' | 'image/jpeg' | 'image/webp'): boolean {
    if (mime === 'image/png') {
        let offset = 8
        while (offset + 12 <= bytes.length) {
            const size = Buffer.from(bytes.buffer, bytes.byteOffset + offset, 4).readUInt32BE(0)
            if (size > bytes.length - offset - 12) break
            const kind = Buffer.from(bytes.subarray(offset + 4, offset + 8)).toString('ascii')
            if (kind === 'acTL') return true
            if (kind === 'IDAT' || kind === 'IEND') break
            offset += size + 12
        }
    }
    if (mime === 'image/webp') {
        let offset = 12
        while (offset + 8 <= bytes.length) {
            const size = Buffer.from(bytes.buffer, bytes.byteOffset + offset + 4, 4).readUInt32LE(0)
            if (size > bytes.length - offset - 8) break
            const kind = Buffer.from(bytes.subarray(offset, offset + 4)).toString('ascii')
            if (kind === 'ANIM' || kind === 'ANMF') return true
            if (kind === 'VP8X' && size >= 1 && (bytes[offset + 8]! & 0x02) !== 0) return true
            offset += 8 + size + (size & 1)
        }
    }
    return false
}

export async function normalizeRoomImage(bytes: Uint8Array, claimedMime: string): Promise<{ bytes: Buffer; mimeType: 'image/png' | 'image/jpeg'; width: number; height: number; sha256: string }> {
    if (!bytes.length || bytes.length > ROOM_IMAGE_INPUT_MAX) throw new Error('Image exceeds the 10 MiB input limit')
    const sniffed = inputMime(bytes)
    if (!sniffed || claimedMime.toLowerCase().split(';')[0]?.trim() !== sniffed) throw new Error('Image MIME type does not match PNG, JPEG or WebP bytes')
    if (isAnimated(bytes, sniffed)) throw new Error('Animated images are unsupported')
    const packagedTool = resolve(dirname(process.execPath), 'ops/rooms/room-image-normalize')
    const tool = resolve(process.env.AGENT_ROOM_IMAGE_NORMALIZER ?? packagedTool)
    if (!existsSync(tool) || !lstatSync(tool).isFile() || lstatSync(tool).isSymbolicLink()) throw new Error('Room image normalizer is unavailable')
    cleanInterruptedNormalizationTemps()
    const temp = mkdtempSync(join(tmpdir(), NORMALIZE_TEMP_PREFIX))
    chmodSync(temp, 0o700)
    const input = join(temp, 'input'), output = join(temp, 'output')
    try {
        writeFileSync(input, bytes, { mode: 0o600, flag: 'wx' })
        const child = Bun.spawn([tool, input, output], { cwd: temp, stdout: 'pipe', stderr: 'pipe', env: { PATH: '/usr/bin:/bin', HOME: temp } })
        const timer = setTimeout(() => child.kill(), 10_000)
        const [exitCode, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]).finally(() => clearTimeout(timer))
        if (exitCode !== 0) throw new Error(stderr.trim() || 'Image decode failed')
        const result = JSON.parse(stdout) as { mimeType: string; width: string; height: string }
        const width = Number(result.width), height = Number(result.height)
        if ((result.mimeType !== 'image/png' && result.mimeType !== 'image/jpeg') || !Number.isInteger(width) || !Number.isInteger(height)
            || width < 1 || height < 1 || width > 8000 || height > 8000 || width * height > ROOM_IMAGE_PIXEL_MAX) throw new Error('Normalized image is invalid')
        const normalized = readFileSync(output)
        if (!normalized.length || normalized.length > ROOM_IMAGE_INPUT_MAX || inputMime(normalized) !== result.mimeType) throw new Error('Normalized image exceeds the 10 MiB limit or has invalid output type')
        return { bytes: normalized, mimeType: result.mimeType, width, height,
            sha256: createHash('sha256').update(normalized).digest('hex') }
    } finally { rmSync(temp, { recursive: true, force: true }) }
}

export function installRoomImage(image: RoomImage, bytes: Uint8Array): void {
    const path = roomImagePath(image)
    privateDirectory(roomMediaRoot())
    privateDirectory(dirname(path))
    const temp = `${path}.partial`
    if (existsSync(temp) || existsSync(path)) throw new Error('Image storage collision')
    try {
        writeFileSync(temp, bytes, { mode: 0o600, flag: 'wx' })
        chmodSync(temp, 0o600)
        renameSync(temp, path)
    } catch (error) { rmSync(temp, { force: true }); throw error }
}

export function removeRoomImageFile(image: RoomImage): void {
    rmSync(roomImagePath(image), { force: true })
}

export function verifiedRoomImagePath(image: RoomImage): string {
    const path = roomImagePath(image)
    readVerifiedRoomImage(image)
    return path
}

export function readVerifiedRoomImage(image: RoomImage): Buffer {
    const path = roomImagePath(image)
    for (const directory of [roomMediaRoot(), dirname(path)]) {
        const directoryStat = lstatSync(directory)
        if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) throw new Error('Room image storage is unavailable or changed')
    }
    if (realpathSync(dirname(path)) !== join(realpathSync(roomMediaRoot()), image.roomId)) throw new Error('Room image storage is unavailable or changed')
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
    let bytes: Buffer
    let stat: ReturnType<typeof fstatSync>
    try { stat = fstatSync(fd); bytes = readFileSync(fd) }
    finally { closeSync(fd) }
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size !== image.size || stat.size < 1 || stat.size > ROOM_IMAGE_INPUT_MAX) {
        throw new Error('Room image storage is unavailable or changed')
    }
    if (bytes.length !== stat.size) throw new Error('Room image storage changed while reading')
    if (createHash('sha256').update(bytes).digest('hex') !== image.sha256) throw new Error('Room image checksum changed')
    const dimensions = storedImageDimensions(bytes, image.mimeType)
    if (!dimensions || dimensions.width !== image.width || dimensions.height !== image.height
        || dimensions.width * dimensions.height > ROOM_IMAGE_PIXEL_MAX) throw new Error('Room image dimensions changed')
    return bytes
}

function storedImageDimensions(bytes: Buffer, mimeType: string): { width: number; height: number } | null {
    if (mimeType === 'image/png') {
        if (bytes.length < 24 || inputMime(bytes) !== 'image/png' || bytes.toString('ascii', 12, 16) !== 'IHDR') return null
        return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) }
    }
    if (mimeType !== 'image/jpeg' || inputMime(bytes) !== 'image/jpeg') return null
    let offset = 2
    while (offset + 9 <= bytes.length) {
        if (bytes[offset] !== 0xff) return null
        const marker = bytes[offset + 1]!
        if (marker === 0xff) { offset++; continue }
        if (marker === 0xd9 || marker === 0xda) return null
        const segmentLength = bytes.readUInt16BE(offset + 2)
        if (segmentLength < 2 || offset + 2 + segmentLength > bytes.length) return null
        if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker)) {
            if (segmentLength < 7) return null
            return { width: bytes.readUInt16BE(offset + 7), height: bytes.readUInt16BE(offset + 5) }
        }
        offset += 2 + segmentLength
    }
    return null
}
