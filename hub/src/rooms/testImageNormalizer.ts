import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

// Compile the same tracked Swift source shipped by the Mac release builder.
if (!process.env.AGENT_ROOM_IMAGE_NORMALIZER) {
    const directory = mkdtempSync(join(tmpdir(), 'agent-room-image-test-build-'))
    const source = resolve(import.meta.dir, '../../scripts/room-image-normalize.swift')
    const executable = join(directory, 'room-image-normalize')
    const result = Bun.spawnSync(['/usr/bin/xcrun', 'swiftc', source, '-o', executable])
    if (result.exitCode !== 0) {
        rmSync(directory, { recursive: true, force: true })
        throw new Error(result.stderr.toString())
    }
    process.env.AGENT_ROOM_IMAGE_NORMALIZER = executable
    process.on('exit', () => rmSync(directory, { recursive: true, force: true }))
}
