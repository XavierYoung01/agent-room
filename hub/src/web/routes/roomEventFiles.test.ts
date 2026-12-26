import { afterEach, describe, expect, it } from 'bun:test'
import { Database } from 'bun:sqlite'
import { Hono } from 'hono'
import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, realpathSync, renameSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Store } from '../../store'
import { RoomStore } from '../../rooms/store'
import type { SyncEngine } from '../../sync/syncEngine'
import type { WebAppEnv } from '../middleware/auth'
import { createRoomEventFileRoutes, MAX_ROOM_EVENT_FILE_BYTES, roomMessageFileTargets } from './roomEventFiles'
import { createNativeRoomsRoutes } from './nativeRooms'

const cleanups: Array<() => void> = []
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup() })

function fixture() {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'room-event-files-')))
    const dataDir = join(root, 'state'); mkdirSync(dataDir)
    const token = 'private-file-fixture-token'
    writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({ machineId: 'local' }))
    writeFileSync(join(dataDir, 'runner.state.json'), JSON.stringify({ startedWithMachineId: 'local',
        startedWithCliApiTokenHash: createHash('sha256').update(token).digest('hex'), startedWithApiUrl: 'http://127.0.0.1:3017/' }))
    const db = new Database(':memory:')
    db.exec(`PRAGMA foreign_keys=ON;
        CREATE TABLE sessions(id TEXT PRIMARY KEY,namespace TEXT,machine_id TEXT,metadata TEXT);
        CREATE TABLE machines(id TEXT PRIMARY KEY,namespace TEXT,active INTEGER);
        INSERT INTO machines VALUES ('local','test',1);`)
    const rooms = new RoomStore(db)
    const room = rooms.createRoom('test', 1, { commandId: crypto.randomUUID(), name: 'Files', directory: root, arrangement: '' }).snapshot.room
    const sessions = new Map<string, any>()
    let afterSessionRead = () => {}
    const engine = {
        getMachine: () => ({ id: 'local', namespace: 'test', active: true }),
        getSessionByNamespace: (id: string) => { afterSessionRead(); return sessions.get(id) },
        readSessionFile: () => { throw new Error('File previews must not call Agent RPC') }
    } as unknown as SyncEngine
    const app = new Hono<WebAppEnv>()
    app.use('*', async (c, next) => { c.set('namespace', c.req.header('ns') ?? 'test'); c.set('userId', Number(c.req.header('uid') ?? 1)); await next() })
    const localOptions = () => ({ dataDir, listenPort: 3017, cliApiToken: token })
    app.route('/', createRoomEventFileRoutes({ rooms } as Store, () => engine, localOptions))
    app.route('/', createNativeRoomsRoutes({ rooms } as Store, () => engine, undefined, () => dataDir, localOptions))
    function author(name: string, targetRoom = room) {
        const workspace = join(root, name); mkdirSync(workspace)
        const r = rooms.native.reservePermanentAgent('test', targetRoom.id, targetRoom.ownerUserId, { commandId: crypto.randomUUID(), role: 'worker',
            displayName: name, provider: 'codex', workspace, machineId: 'local', contextPolicy: { mode: 'off' } }).reservation
        rooms.native.markLaunchStarted(targetRoom.id, r.commandId)
        const receipt = { roomId: targetRoom.id, commandId: r.commandId, memberId: r.memberId, launchNonce: r.launchNonce,
            provider: 'codex' as const, nativeSessionKey: crypto.randomUUID(), providerStoreFingerprint: 'a'.repeat(64),
            hapiSessionId: crypto.randomUUID(), machineId: 'local', runnerGeneration: 'private-runner' }
        const metadata = { startedBy: 'runner', machineId: 'local', path: workspace, codexSessionId: receipt.nativeSessionKey,
            codexStoreFingerprint: receipt.providerStoreFingerprint, capabilities: { concurrentClients: true } }
        db.prepare('INSERT INTO sessions(id,namespace,machine_id,metadata) VALUES (?,?,?,?)').run(receipt.hapiSessionId, 'test', 'local', JSON.stringify(metadata))
        rooms.native.bindTaskSession('test', receipt)
        const issue = rooms.prepareNativeTaskEnrollment('test', targetRoom.id, r.commandId)
        const member = rooms.activateNativeTaskEnrollment('test', targetRoom.id, r.commandId, issue.credentialId, issue.token, issue.hapiSessionId, 'private-runner')
        sessions.set(receipt.hapiSessionId, { id: receipt.hapiSessionId, active: true, metadata })
        const post = (text: string) => rooms.postWorkerMessage(issue.token, { commandId: crypto.randomUUID(), text: text + '\n[仅通知]', recipientIds: [] }).event
        return { workspace, member, receipt, post }
    }
    const request = (eventId: string, path: string, headers?: Record<string, string>, roomId = room.id) =>
        app.request(`/rooms/${roomId}/events/${eventId}/file?` + new URLSearchParams({ path }), { headers })
    const privateFile = (memberId: string, path: string, headers?: Record<string, string>, roomId = room.id) =>
        app.request(`/rooms/${roomId}/native/agents/${memberId}/file?` + new URLSearchParams({ path }), { headers })
    cleanups.push(() => { db.close(); rmSync(root, { recursive: true, force: true }) })
    return { root, dataDir, db, rooms, room, sessions, engine, author, request, privateFile,
        onSessionRead: (callback: () => void) => { afterSessionRead = callback } }
}

describe('message author workspace file preview', () => {
    it('opens registered storage aliases and rejects redirects, missing mounts, and nested symlinks', async () => {
        const f = fixture(), a = f.author('A')
        const external = join(f.root, 'External'), storage = join(f.root, 'Storage')
        const replacement = join(f.root, 'Replacement')
        for (const directory of [external, storage, replacement]) mkdirSync(directory)
        const alias = join(external, 'Outputs')
        symlinkSync(storage, alias)
        writeFileSync(join(storage, 'report.md'), 'expected report')
        writeFileSync(join(replacement, 'report.md'), 'other report')
        symlinkSync(join(replacement, 'report.md'), join(storage, 'escape.md'))
        symlinkSync(replacement, join(external, 'Unregistered'))
        const stable = join(alias, 'report.md'), canonical = join(storage, 'report.md')
        const nested = join(alias, 'escape.md'), unregistered = join(external, 'Unregistered/report.md')
        const event = a.post([stable, canonical, nested, unregistered].map(path => `[file](<${path}>)`).join(' '))
        writeFileSync(join(f.dataDir, 'room-file-roots.json'), JSON.stringify([external]))
        const config = join(f.dataDir, 'room-file-root-aliases.json')
        const mapping = { path: alias, target: storage }
        writeFileSync(config, JSON.stringify([mapping]))
        for (const path of [stable, canonical]) {
            for (const response of [await f.request(event.id, path), await f.privateFile(a.member.id, path)]) {
                expect(response.status).toBe(200)
                const { content } = await response.json() as { content: string }
                expect(Buffer.from(content, 'base64').toString()).toBe('expected report')
            }
        }
        expect((await f.request(event.id, nested)).status).toBe(403)
        expect((await f.request(event.id, unregistered)).status).toBe(403)
        writeFileSync(config, JSON.stringify([{ ...mapping, mountPoint: storage }]))
        expect((await f.request(event.id, stable)).status).toBe(409)
        writeFileSync(config, JSON.stringify([mapping]))
        rmSync(alias)
        symlinkSync(replacement, alias)
        expect((await f.request(event.id, stable)).status).toBe(409)
        expect((await f.request(event.id, canonical)).status).toBe(409)
    })

    it('uses host file roots in every room and preserves owner, link, and real-path checks', async () => {
        const f = fixture(), a = f.author('A')
        const otherRoom = f.rooms.createRoom('test', 2, { commandId: crypto.randomUUID(), name: 'Other files',
            directory: f.root, arrangement: '' }).snapshot.room
        const b = f.author('B', otherRoom)
        const projects = join(f.root, 'Projects'), research = join(f.root, 'Research')
        mkdirSync(projects)
        mkdirSync(research)
        const projectFile = join(projects, 'plan.md'), researchFile = join(research, 'notes.md')
        const sibling = join(f.root, 'Projects-private')
        mkdirSync(sibling)
        const outside = join(sibling, 'secret.md'), link = join(projects, 'escape.md')
        writeFileSync(projectFile, 'project')
        writeFileSync(researchFile, 'research')
        writeFileSync(outside, 'outside')
        symlinkSync(outside, link)
        const config = join(f.dataDir, 'room-file-roots.json')
        writeFileSync(config, JSON.stringify([projects, research]))
        for (const [room, author, owner] of [[f.room, a, '1'], [otherRoom, b, '2']] as const) {
            const event = author.post(`\`${projectFile}\` \`${researchFile}\` \`${outside}\` \`${link}\``)
            for (const [path, expected] of [[projectFile, 'project'], [researchFile, 'research']] as const) {
                for (const result of [
                    await f.request(event.id, path, { uid: owner }, room.id),
                    await f.privateFile(author.member.id, path, { uid: owner }, room.id)
                ]) {
                    expect(result.status).toBe(200)
                    const { content } = await result.json() as { content: string }
                    expect(Buffer.from(content, 'base64').toString()).toBe(expected)
                }
            }
            expect((await f.request(event.id, projectFile, { uid: '3' }, room.id)).status).toBe(403)
            expect((await f.request(event.id, outside, { uid: owner }, room.id)).status).toBe(403)
            expect((await f.request(event.id, link, { uid: owner }, room.id)).status).toBe(403)
            expect((await f.request(event.id, join(projects, 'unlinked.md'), { uid: owner }, room.id)).status).toBe(422)
        }
        writeFileSync(config, JSON.stringify([research]))
        const event = a.post(`\`${projectFile}\``)
        expect((await f.request(event.id, projectFile)).status).toBe(403)
    })

    it('requires an explicit Room and Runner grant for the same absolute path in public and private messages', async () => {
        const f = fixture(), a = f.author('A')
        const directory = join(f.root, 'Space outside workspace'); mkdirSync(directory)
        const path = join(directory, 'plan#1%?:42')
        writeFileSync(path, 'Full original content 完整')
        writeFileSync(join(directory, 'other.md'), 'ungranted')
        const href = path.split('/').map(encodeURIComponent).join('/')
        const event = a.post(`[plan](<${href}>) [other](<${join(directory, 'other.md')}>)`)
        const authorize = (value: unknown[]) => writeFileSync(join(f.dataDir, 'room-file-grants.json'), JSON.stringify(value))
        const grant = { roomId: f.room.id, machineId: 'local', kind: 'file', path }
        const readBoth = async (expected: number) => {
            for (const response of await Promise.all([f.request(event.id, path), f.privateFile(a.member.id, path)])) {
                expect(response.status).toBe(expected)
                if (expected === 200) {
                    const { content } = await response.json() as { content: string }
                    expect(Buffer.from(content, 'base64').toString()).toBe('Full original content 完整')
                } else expect(await response.text()).not.toContain('content"')
            }
        }
        await readBoth(403)
        authorize([{ ...grant, roomId: 'another-room' }]); await readBoth(403)
        authorize([{ ...grant, machineId: 'another-runner' }]); await readBoth(403)
        authorize([grant]); await readBoth(200)
        expect((await f.privateFile(a.member.id, join(a.workspace, 'missing.md'))).status).toBe(404)
        symlinkSync(path, join(a.workspace, 'redirect.md'))
        expect((await f.privateFile(a.member.id, join(a.workspace, 'redirect.md'))).status).toBe(403)
        expect((await f.request(event.id, join(directory, 'other.md'))).status).toBe(403)
        expect((await f.privateFile(a.member.id, path, { uid: '2' })).status).toBe(403)
        expect((await f.request(event.id, path, { ns: 'another-namespace' })).status).toBe(404)
        authorize([]); await readBoth(403)

        authorize([{ ...grant, kind: 'directory', path: directory }]); await readBoth(200)
        expect((await f.request(event.id, join(directory, 'other.md'))).status).toBe(200)
        const unlinked = join(directory, 'unlinked.md'); writeFileSync(unlinked, '# Unlinked')
        expect((await f.request(event.id, unlinked)).status).toBe(422)

        authorize([{ ...grant, mountPoint: directory }]); await readBoth(409)
        authorize([grant])
        const another = join(f.root, 'seen-only-in-another-directory'); writeFileSync(another, 'outside')
        rmSync(path); symlinkSync(another, path); await readBoth(403)
        rmSync(path); await readBoth(404)
    })

    it('reads complete relative/absolute files from the original author only, retaining Unicode and BOM bytes', async () => {
        const f = fixture(), a = f.author('A'), b = f.author('B')
        const text = '\uFEFF# Full README\n\n' + '全文中文。'.repeat(6000) + '\nEND_MARKER\n'
        writeFileSync(join(a.workspace, 'README.md'), text); writeFileSync(join(b.workspace, 'README.md'), '# Wrong Agent')
        const event = a.post('[README](README.md) and [absolute](<' + join(a.workspace, 'README.md') + '>)')
        for (const path of ['README.md', join(a.workspace, 'README.md')]) {
            const response = await f.request(event.id, path)
            expect(response.status).toBe(200)
            expect(response.headers.get('cache-control')).toContain('no-store')
            const body = await response.json() as { content: string; size: number }
            expect(Buffer.from(body.content, 'base64')).toEqual(Buffer.from(text))
            expect(body.size).toBeGreaterThan(65536)
        }
        const other = await f.request(event.id, join(b.workspace, 'README.md'))
        expect(other.status).toBe(422)
    })

    it('rejects paths not linked exactly, external URLs, traversal, static symlink escape, and missing files', async () => {
        const f = fixture(), a = f.author('A')
        writeFileSync(join(f.root, 'secret.md'), 'outside'); writeFileSync(join(a.workspace, 'private-README.md'), '# private')
        symlinkSync(join(f.root, 'secret.md'), join(a.workspace, 'escape.md'))
        const event = a.post('[file](private-README.md) [escape](escape.md) [up](../secret.md) [missing](missing.md) [remote](https://example.test/remote.md)')
        for (const [path, status] of [['README.md', 422], ['remote.md', 422], ['https://example.test/remote.md', 422],
            ['../secret.md', 403], ['escape.md', 403], ['missing.md', 404]] as const)
            expect((await f.request(event.id, path)).status).toBe(status)
    })

    it('drops a redundant workspace name once when the exact relative path is missing', async () => {
        const f = fixture(), author = f.author('relational-ai')
        const path = 'relational-ai/docs/plan.md'
        mkdirSync(join(author.workspace, 'docs'))
        writeFileSync(join(author.workspace, 'docs/plan.md'), '# Workspace plan')
        const event = author.post('Read `relational-ai/docs/plan.md` and [the same plan](./relational-ai/docs/plan.md).')
        const read = async (requested: string) => {
            const response = await f.request(event.id, requested)
            expect(response.status).toBe(200)
            const { content } = await response.json() as { content: string }
            return Buffer.from(content, 'base64').toString()
        }
        expect(await read(path)).toBe('# Workspace plan')
        expect(await read('./' + path)).toBe('# Workspace plan')
        expect((await f.request(event.id, 'docs/plan.md')).status).toBe(422)

        mkdirSync(join(author.workspace, 'relational-ai/docs'), { recursive: true })
        writeFileSync(join(author.workspace, path), '# Exact nested plan')
        expect(await read(path)).toBe('# Exact nested plan')
    })

    it('rejects redundant-prefix traversal and symlink escapes without rewriting absolute paths', async () => {
        const f = fixture(), author = f.author('relational-ai')
        const outside = join(f.root, 'outside.md')
        writeFileSync(outside, '# Outside workspace')
        symlinkSync(outside, join(author.workspace, 'escape.md'))
        writeFileSync(join(author.workspace, 'plan.md'), '# Workspace plan')
        const absolute = join(author.workspace, 'relational-ai/plan.md')
        const event = author.post('`relational-ai/escape.md` `relational-ai/../outside.md` `other/plan.md` `relational-ai/relational-ai/plan.md` `' + absolute + '`')
        for (const [path, status] of [['relational-ai/escape.md', 403], ['relational-ai/../outside.md', 403],
            ['other/plan.md', 404], ['relational-ai/relational-ai/plan.md', 404], [absolute, 404]] as const)
            expect((await f.request(event.id, path)).status).toBe(status)
    })

    it('keeps owner/namespace/event isolation, and has no human or removed-author fallback', async () => {
        const f = fixture(), a = f.author('A'); writeFileSync(join(a.workspace, 'README.md'), '# author')
        const event = a.post('[file](README.md)')
        expect((await f.request(event.id, 'README.md', { uid: '2' })).status).toBe(403)
        expect((await f.request(event.id, 'README.md', { ns: 'other' })).status).toBe(404)
        expect((await f.request(crypto.randomUUID(), 'README.md')).status).toBe(404)
        const human = f.rooms.postHumanMessage('test', f.room.id, 1, { commandId: crypto.randomUUID(), text: '[file](README.md)', recipientIds: [] }).event
        expect((await f.request(human.id, 'README.md')).status).toBe(422)
        f.db.prepare("UPDATE room_members SET state='removed' WHERE id=?").run(a.member.id)
        expect((await f.request(event.id, 'README.md')).status).toBe(409)
    })

    it('rejects directories, FIFOs, and oversized files before reading or allocating a file body', async () => {
        const f = fixture(), a = f.author('A')
        mkdirSync(join(a.workspace, 'directory.md'))
        execFileSync('mkfifo', [join(a.workspace, 'pipe.md')])
        writeFileSync(join(a.workspace, 'large.md'), '')
        truncateSync(join(a.workspace, 'large.md'), MAX_ROOM_EVENT_FILE_BYTES + 1)
        const event = a.post('[directory](directory.md) [pipe](pipe.md) [large](large.md)')
        for (const path of ['directory.md', 'pipe.md', 'large.md']) {
            const response = await f.request(event.id, path)
            expect(response.status).toBe(422)
            expect(await response.text()).not.toContain('content"')
        }
    })

    it('rejects a canonical workspace replaced with a symlink', async () => {
        const f = fixture(), a = f.author('A')
        writeFileSync(join(a.workspace, 'README.md'), '# original')
        const event = a.post('[README](README.md)')
        const outside = join(f.root, 'outside'); mkdirSync(outside); writeFileSync(join(outside, 'README.md'), '# outside')
        renameSync(a.workspace, a.workspace + '-old'); symlinkSync(outside, a.workspace)
        const response = await f.request(event.id, 'README.md')
        expect(response.status).toBe(409)
        expect(await response.text()).not.toContain('content"')
    })

    it('allows held reception and refuses offline sessions, stale bindings, and unregistered machines', async () => {
        const f = fixture(), a = f.author('A'); writeFileSync(join(a.workspace, 'README.md'), '# author')
        const event = a.post('[file](README.md)')
        f.db.prepare('UPDATE room_members SET automation_held=1 WHERE id=?').run(a.member.id)
        expect((await f.request(event.id, 'README.md')).status).toBe(200)
        const session = f.sessions.get(a.receipt.hapiSessionId)!
        session.active = false
        expect((await f.request(event.id, 'README.md')).status).toBe(409)
        session.active = true
        session.metadata.codexStoreFingerprint = 'b'.repeat(64)
        expect((await f.request(event.id, 'README.md')).status).toBe(409)
        session.metadata.codexStoreFingerprint = 'a'.repeat(64)
        writeFileSync(join(f.dataDir, 'settings.json'), JSON.stringify({ machineId: 'foreign' }))
        expect((await f.request(event.id, 'README.md')).status).toBe(409)
    })

    it('rechecks the exact author binding after asynchronous reads', async () => {
        const f = fixture(), a = f.author('A'); writeFileSync(join(a.workspace, 'README.md'), '# author')
        const event = a.post('[file](README.md)')
        let calls = 0
        f.onSessionRead(() => { if (++calls === 2) f.db.prepare('UPDATE room_members SET control_epoch=control_epoch+1 WHERE id=?').run(a.member.id) })
        const response = await f.request(event.id, 'README.md')
        expect(response.status).toBe(409)
        expect(await response.text()).not.toContain('content')
    })

    it('checks the local machine again after file closure and all asynchronous work', async () => {
        const f = fixture(), a = f.author('A'); writeFileSync(join(a.workspace, 'README.md'), '# author')
        const event = a.post('[file](README.md)')
        let calls = 0
        f.engine.getMachine = () => ({ id: 'local', namespace: 'test', active: ++calls <= 4 } as any)
        const response = await f.request(event.id, 'README.md')
        expect(response.status).toBe(409)
        expect(await response.text()).not.toContain('content"')
    })
})

it('opens a workspace-prefixed path in the exact Agent private chat after an exact workspace miss', async () => {
    const f = fixture(), a = f.author('relational-ai'), b = f.author('another-agent')
    writeFileSync(join(a.workspace, 'plan.md'), '# Full private file\n完整内容。')
    writeFileSync(join(b.workspace, 'plan.md'), '# Different workspace')
    writeFileSync(join(f.root, 'outside.md'), '# Outside workspace')
    symlinkSync(join(f.root, 'outside.md'), join(a.workspace, 'escape.md'))
    const path = 'relational-ai/plan.md'
    const response = await f.privateFile(a.member.id, path)
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    const data = await response.json() as { success: boolean; content: string }
    expect(data.success).toBe(true)
    expect(Buffer.from(data.content, 'base64').toString()).toBe('# Full private file\n完整内容。')
    expect(await (await f.privateFile(b.member.id, path)).json()).toMatchObject({ success: false })
    expect((await f.privateFile(a.member.id, 'relational-ai/escape.md')).status).toBe(403)
    expect((await f.privateFile(a.member.id, 'relational-ai/../outside.md')).status).toBe(403)
    expect((await f.privateFile(a.member.id, path, { uid: '2' })).status).toBe(403)

    mkdirSync(join(a.workspace, 'relational-ai'))
    writeFileSync(join(a.workspace, path), '# Exact workspace path')
    expect(await (await f.privateFile(a.member.id, path)).json()).toMatchObject({
        success:true, content:btoa('# Exact workspace path'), resolvedPath:join(a.workspace,path)
    })

    let changed = false
    f.onSessionRead(() => {
        if (changed) return
        changed = true
        f.db.prepare('UPDATE room_members SET control_epoch=control_epoch+1 WHERE id=?').run(a.member.id)
    })
    expect((await f.privateFile(a.member.id, path)).status).toBe(409)
})

it('extracts complete Markdown destinations, code paths, reference links and parenthesized/encoded filenames', () => {
    const paths = roomMessageFileTargets('[r](docs/README.md#intro) [s](<docs/My README.md>) [p](docs/README(2).md)\n`README`\n[r]: docs/other%20README.md\nhttps://example.test/remote.md\n```sh\nignored.md\n```')
    for (const path of ['docs/README.md', 'docs/My README.md', 'docs/README(2).md', 'README', 'docs/other README.md']) expect(paths.has(path)).toBe(true)
    expect(paths.has('remote.md')).toBe(false)
    expect(paths.has('ignored.md')).toBe(false)
})
