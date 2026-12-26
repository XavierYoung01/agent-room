import { describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { inspectAgentRoomHistory, removeAgentRoomHistory, removeRoomOperationJournals } from './removeAgentRoomHistory'

function fixture() {
    const root = mkdtempSync(join(tmpdir(), 'room-history-'))
    mkdirSync(join(root, 'state'))
    const file = (path: string, text = 'private Room history') => {
        const target = join(root, path)
        mkdirSync(dirname(target), { recursive: true })
        writeFileSync(target, text, { mode: 0o600 })
        return target
    }
    return { root, state: join(root, 'state'), file, close: () => rmSync(root, { recursive: true, force: true }) }
}

describe('Agent Room managed historical erasure', () => {
    it('clears migrated copies but preserves current/old binaries, tools, source pins and neighbor live data', async () => {
        const f = fixture()
        const erased = ['project-archives/old/snapshot.tar.gz', 'review-candidates/old/screenshot.png',
            'review-candidates/old/hapi.db', 'quarantine/old/transcript.json', 'builds/v79/evidence/capture.stdout',
            'builds/v79/private-fixture/room.db', 'builds/v79/browser.png', 'releases/old.tar.gz',
            'releases/old/ops/rooms/evidence/messages.json', 'releases/old/ops/rooms/evidence/screenshot.png',
            'releases/old/source/ops/rooms/report.md']
        const kept = ['state/hapi.db', 'native-runner/room-native-launches/launches.db',
            'native-runner/room-operations/neighbor.json', 'provider/transcript.json', 'workspace/code.ts',
            'releases/current/hapi', 'releases/old/hapi', 'releases/current/source-files.json',
            'releases/old/source/web/icon.png', 'releases/old/ops/rooms/room-image-normalize',
            'releases/old/ops/rooms/helpers/runtime.py', 'builds/v79/deploy.py', 'builds/v79/PACKAGE.json',
            'builds/v79/TOOLS.json', 'builds/v79/candidate-final/hapi', 'builds/v79/staged/next/source/index.ts']
        for (const path of erased) f.file(path)
        for (const path of kept) f.file(path, 'keep exact bytes')
        try {
            expect(await removeAgentRoomHistory(f.state)).toBeGreaterThan(erased.length)
            for (const path of erased) expect(existsSync(join(f.root, path))).toBe(false)
            for (const path of kept) expect(readFileSync(join(f.root, path), 'utf8')).toBe('keep exact bytes')
            expect(await removeAgentRoomHistory(f.state)).toBe(0)
        } finally { f.close() }
    })

    it.each(['project-archives', 'review-candidates', 'quarantine', 'builds/v79/evidence', 'releases/old/ops'])
        ('unlinks a historical symlink in %s without following its target', async path => {
            const f = fixture()
            const first = f.file('project-archives/first.tar.gz')
            const outside = f.file('outside/private.txt', 'outside remains')
            mkdirSync(join(f.root, path), { recursive: true })
            symlinkSync(outside, join(f.root, path, 'unsafe'))
            try {
                expect(await removeAgentRoomHistory(f.state)).toBeGreaterThan(0)
                expect(existsSync(join(f.root, path, 'unsafe'))).toBe(false)
                expect(existsSync(first)).toBe(false)
                expect(readFileSync(outside, 'utf8')).toBe('outside remains')
            } finally { f.close() }
        })

    it('unlinks a named pipe left inside build evidence', async () => {
        const f = fixture()
        const pipe = join(f.root, 'builds/v79/evidence/pipe.md')
        const retained = f.file('builds/v79/deploy.py', 'keep runtime')
        mkdirSync(dirname(pipe), { recursive: true })
        execFileSync('mkfifo', [pipe])
        try {
            expect(await inspectAgentRoomHistory(f.state)).toEqual({ files: 1, directories: 1 })
            expect(existsSync(pipe)).toBe(true)
            expect(await removeAgentRoomHistory(f.state)).toBe(2)
            expect(existsSync(pipe)).toBe(false)
            expect(readFileSync(retained, 'utf8')).toBe('keep runtime')
        } finally { f.close() }
    })

    it('clears loose build evidence while retaining standalone runtime files', async () => {
        const f = fixture()
        const report = f.file('builds/regression-test-output.txt')
        const script = f.file('builds/deploy.py', 'keep runtime')
        const nested = f.file('builds/v79/evidence/results.json')
        try {
            expect(await removeAgentRoomHistory(f.state)).toBe(3)
            expect(existsSync(report)).toBe(false)
            expect(existsSync(nested)).toBe(false)
            expect(readFileSync(script, 'utf8')).toBe('keep runtime')
        } finally { f.close() }
    })

    it('rejects a symlink retained as live runtime code', async () => {
        const f = fixture()
        const outside = f.file('outside/runtime.py', 'outside remains')
        mkdirSync(join(f.root, 'releases/current/ops/rooms'), { recursive: true })
        symlinkSync(outside, join(f.root, 'releases/current/ops/rooms/runtime.py'))
        try {
            await expect(removeAgentRoomHistory(f.state)).rejects.toThrow('unsafe path')
            expect(readFileSync(outside, 'utf8')).toBe('outside remains')
        } finally { f.close() }
    })

    it('rejects root/state aliases and wrong state identity', async () => {
        const f = fixture()
        const alias = f.root + '-alias'
        symlinkSync(f.root, alias)
        try {
            await expect(removeAgentRoomHistory(join(alias, 'state'))).rejects.toThrow('unsafe path')
            await expect(removeAgentRoomHistory(join(f.root, 'other'))).rejects.toThrow('identity')
            rmSync(f.state, { recursive: true })
            mkdirSync(join(f.root, 'actual-state'))
            symlinkSync(join(f.root, 'actual-state'), f.state)
            await expect(removeAgentRoomHistory(f.state)).rejects.toThrow('unsafe path')
        } finally { rmSync(alias); f.close() }
    })

    it('treats absent optional history directories as a successful no-op', async () => {
        const f = fixture()
        try { expect(await removeAgentRoomHistory(f.state)).toBe(0) } finally { f.close() }
    })

    it('preflights a large history without writes and yields to the event loop during cleanup', async () => {
        const f = fixture()
        for (let i = 0; i < 1_000; i++) f.file(`project-archives/old/${i}.json`)
        let ticks = 0
        const timer = setInterval(() => ticks++, 1)
        try {
            expect((await inspectAgentRoomHistory(f.state)).files).toBe(1_000)
            expect(readFileSync(join(f.root, 'project-archives/old/0.json'), 'utf8')).toBe('private Room history')
            const before = ticks
            expect(await removeAgentRoomHistory(f.state)).toBe(1_001)
            expect(ticks).toBeGreaterThan(before)
        } finally { clearInterval(timer); f.close() }
    })

    it('clears exact MCP result/temp files and credential-hash journals, keeping neighbor results', async () => {
        const f = fixture(), hash = 'a'.repeat(64)
        const paths = ['native-runner/room-operations/target-id.json',
            'native-runner/room-operations/target-id.json.crashed-tmp',
            `native-runner/room-operations/standalone-${hash}.json`]
        for (const path of paths) f.file(path)
        const neighbor = f.file('native-runner/room-operations/target-id-neighbor.json', 'keep neighbor')
        try {
            expect(await removeRoomOperationJournals({ sessions: ['target-id'], credentialHashes: [hash] }, f.state)).toBe(3)
            for (const path of paths) expect(existsSync(join(f.root, path))).toBe(false)
            expect(readFileSync(neighbor, 'utf8')).toBe('keep neighbor')
            expect(await removeRoomOperationJournals({ sessions: ['target-id'], credentialHashes: [hash] }, f.state)).toBe(0)
        } finally { f.close() }
    })

    it('keeps a busy target journal until retry, rejects symlinks and unsafe identities', async () => {
        const f = fixture()
        const target = f.file('native-runner/room-operations/target.json')
        const marker = execFileSync('/bin/ps', ['-p', String(process.pid), '-o', 'lstart='],
            { env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' } }).toString().trim()
        const lock = f.file('native-runner/room-operations/target.json.lock', JSON.stringify({ pid: process.pid, marker }))
        try {
            await expect(removeRoomOperationJournals({ sessions: ['target'], credentialHashes: [] }, f.state)).rejects.toThrow('busy')
            expect(existsSync(target)).toBe(true)
            rmSync(lock)
            expect(await removeRoomOperationJournals({ sessions: ['target'], credentialHashes: [] }, f.state)).toBe(1)
            const outside = f.file('outside.json', 'do not erase')
            symlinkSync(outside, target)
            await expect(removeRoomOperationJournals({ sessions: ['target'], credentialHashes: [] }, f.state)).rejects.toThrow('not a regular file')
            expect(readFileSync(outside, 'utf8')).toBe('do not erase')
            await expect(removeRoomOperationJournals({ sessions: ['../target'], credentialHashes: [] }, f.state)).rejects.toThrow('identity')
            await expect(removeRoomOperationJournals({ sessions: [], credentialHashes: ['bad-hash'] }, f.state)).rejects.toThrow('identity')
        } finally { f.close() }
    })

    it('recovers a proven-dead cleanup lock without a process signal and clears the journal', async () => {
        const f = fixture()
        f.file('native-runner/room-operations/target.json')
        f.file('native-runner/room-operations/target.json.lock', JSON.stringify({ pid: 1_000_000_000, marker: 'exited process' }))
        try {
            expect(await removeRoomOperationJournals({ sessions: ['target'], credentialHashes: [] }, f.state)).toBe(1)
            expect(existsSync(join(f.root, 'native-runner/room-operations/target.json.lock'))).toBe(false)
        } finally { f.close() }
    })
})
