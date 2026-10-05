import { afterEach, describe, expect, it } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RoomStore } from './store'
import { WebTerminalRoomManager, webTerminalManagerPrompt } from './webTerminalManager'
import { TerminalControlLease } from './terminalControlLease'

const temporary: string[] = []
afterEach(() => { for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true }) })

async function waitFor(condition: () => boolean): Promise<void> {
    const deadline = Date.now() + 2_000
    while (!condition()) {
        if (Date.now() >= deadline) throw new Error('Manager wake did not reach the expected state within 2 seconds')
        await Bun.sleep(20)
    }
}

function room() {
    const store = new RoomStore(new Database(':memory:'))
    const created = store.createRoom('account:test', 1, {
        commandId: crypto.randomUUID(), name: 'Research', directory: '', arrangement: ''
    })
    return { store, snapshot: created.snapshot }
}

describe('Web Terminal room manager', () => {
    it('marks posted image event numbers in wake without exposing file paths or image bytes', async () => {
        const { store, snapshot } = room()
        store.attachManagerTerminal('account:test', snapshot.room.id, 'web-terminal:tab-manager')
        const image = store.reserveRoomImage('account:test', snapshot.room.id, 1, {
            mimeType: 'image/png', width: 1, height: 1, size: 12, sha256: 'a'.repeat(64), originalName: 'secret-marker.png'
        })
        store.finishRoomImage('account:test', snapshot.room.id, 1, image.id)
        const message = store.postHumanMessage('account:test', snapshot.room.id, 1, {
            commandId: crypto.randomUUID(), text: '', imageIds: [image.id], recipientIds: []
        })
        const sent: string[] = []
        const manager = new WebTerminalRoomManager(store, {
            internalUrl: 'http://terminal.test', integrationTokenFile: '/unused', wakeOnly: true,
            inventory: (() => [{ machineId: 'web-terminal:tab-manager', provider: 'codex', state: 'connected', pid: 123 }] as any) as any,
            send: (async (_tab: string, body: string) => { sent.push(body); return { receipt: 'sent' } }) as any,
            screen: (async () => ({ text: '' })) as any
        })
        manager.wake('account:test', snapshot.room.id)
        await waitFor(() => sent.length === 1)
        expect(sent[0]).toContain(`#${message.event.seq}`)
        expect(sent[0]).toContain('room_image')
        expect(sent[0]).not.toContain('secret-marker')
        expect(sent[0]).not.toContain(image.sha256)
        manager.wake('account:test', snapshot.room.id)
        await waitFor(() => sent.length === 2)
        expect(sent[1]).not.toContain('image-bearing events')

        const second = store.reserveRoomImage('account:test', snapshot.room.id, 1, {
            mimeType: 'image/png', width: 1, height: 1, size: 12, sha256: 'b'.repeat(64), originalName: 'second.png'
        })
        store.finishRoomImage('account:test', snapshot.room.id, 1, second.id)
        const secondPost = store.postHumanMessage('account:test', snapshot.room.id, 1, {
            commandId: crypto.randomUUID(), text: '', imageIds: [second.id], recipientIds: []
        })
        const credential = store.createManagerCredential('account:test', snapshot.room.id)
        const read = store.readForWorker(credential.token, 0, 100, true)
        expect(read.events.some(event => event.id === secondPost.event.id)).toBe(true)
        expect(store.managerReadSeq('account:test', snapshot.room.id)).toBeGreaterThanOrEqual(secondPost.event.seq)
        manager.wake('account:test', snapshot.room.id)
        await waitFor(() => sent.length === 3)
        expect(sent[2]).not.toContain('image-bearing events')

        const third = store.reserveRoomImage('account:test', snapshot.room.id, 1, {
            mimeType: 'image/png', width: 1, height: 1, size: 12, sha256: 'c'.repeat(64), originalName: 'third.png'
        })
        store.finishRoomImage('account:test', snapshot.room.id, 1, third.id)
        const thirdPost = store.postHumanMessage('account:test', snapshot.room.id, 1, {
            commandId: crypto.randomUUID(), text: '', imageIds: [third.id], recipientIds: []
        })
        manager.wake('account:test', snapshot.room.id)
        await waitFor(() => sent.length === 4)
        expect(sent[3]).toContain(`image-bearing events since the last wake/read cursor: #${thirdPost.event.seq}`)
        expect(sent[3]).not.toContain(`image-bearing events since the last wake/read cursor: #${message.event.seq}`)
    })
    it('bounds the first image hint to the latest 100 events while room_read can still reach old images', async () => {
        const { store, snapshot } = room()
        store.attachManagerTerminal('account:test', snapshot.room.id, 'web-terminal:tab-manager')
        const image = store.reserveRoomImage('account:test', snapshot.room.id, 1, {
            mimeType: 'image/png', width: 1, height: 1, size: 12, sha256: 'd'.repeat(64), originalName: 'old.png'
        })
        store.finishRoomImage('account:test', snapshot.room.id, 1, image.id)
        const old = store.postHumanMessage('account:test', snapshot.room.id, 1, {
            commandId: crypto.randomUUID(), text: '', imageIds: [image.id], recipientIds: []
        })
        for (let i = 0; i < 101; i++) store.postHumanMessage('account:test', snapshot.room.id, 1, {
            commandId: crypto.randomUUID(), text: `message ${i}`, recipientIds: []
        })
        const sent: string[] = []
        const manager = new WebTerminalRoomManager(store, {
            internalUrl: 'http://terminal.test', integrationTokenFile: '/unused', wakeOnly: true,
            inventory: (() => [{ machineId: 'web-terminal:tab-manager', provider: 'codex', state: 'connected', pid: 123 }] as any) as any,
            send: (async (_tab: string, body: string) => { sent.push(body); return { receipt: 'sent' } }) as any,
            screen: (async () => ({ text: '' })) as any
        })
        manager.wake('account:test', snapshot.room.id)
        await waitFor(() => sent.length === 1)
        expect(sent[0]).not.toContain('image-bearing events')
        const credential = store.createManagerCredential('account:test', snapshot.room.id)
        const firstPage = store.readForWorker(credential.token, 0, 100, true)
        expect(firstPage.events.some(event => event.id === old.event.id)).toBe(true)
        expect(firstPage.hasMore).toBe(true)
        expect(store.managerReadSeq('account:test', snapshot.room.id)).toBe(firstPage.nextAfterSeq)
        const secondPage = store.readForWorker(credential.token, firstPage.nextAfterSeq, 100, true)
        expect(secondPage.hasMore).toBe(false)
        expect(store.managerReadSeq('account:test', snapshot.room.id)).toBe(secondPage.nextAfterSeq)
    })
    it('drops a pending Manager wake when the room is archived before its timer fires', async () => {
        const { store, snapshot } = room()
        store.attachManagerTerminal('account:test', snapshot.room.id, 'web-terminal:tab-manager')
        const sent: string[] = []
        const manager = new WebTerminalRoomManager(store, {
            internalUrl: 'http://terminal.test', integrationTokenFile: '/unused', wakeOnly: true,
            inventory: (() => [{ machineId: 'web-terminal:tab-manager', provider: 'codex', state: 'connected', pid: 123 }] as any) as any,
            send: (async (_tab: string, message: string) => { sent.push(message); return { receipt: 'sent' } }) as any,
            screen: (async () => ({ text: '' })) as any
        })
        manager.wake('account:test', snapshot.room.id)
        store.deleteRoom('account:test', snapshot.room.id, 1, { commandId: crypto.randomUUID(), confirmation: 'Research' })
        await Bun.sleep(350)
        expect(sent).toEqual([])
        expect(store.listManagerRooms()).toEqual([])
    })

    it('persists command id and generation across a reconstructed store', () => {
        const database = new Database(':memory:')
        const store = new RoomStore(database)
        const roomId = store.createRoom('account:test', 1, { commandId: crypto.randomUUID(), name: 'Recovered', directory: '', arrangement: '' }).snapshot.room.id
        const firstId = crypto.randomUUID()
        const first = store.reserveManagerLaunch('account:test', roomId, 1, firstId, 'start')
        expect(first).toMatchObject({ generation: 1, state: 'reserved', inserted: true })
        const reopened = new RoomStore(database)
        expect(reopened.reserveManagerLaunch('account:test', roomId, 1, firstId, 'start')).toMatchObject({ generation: 1, inserted: false })
        expect(() => reopened.reserveManagerLaunch('account:test', roomId, 1, crypto.randomUUID(), 'start')).toThrow('unresolved')
        reopened.finishManagerLaunch('account:test', roomId, firstId, 'launched', 'tab-manager')
        store.attachManagerTerminal('account:test', roomId, 'web-terminal:tab-manager')
        expect(() => reopened.reserveManagerLaunch('account:test', roomId, 1, crypto.randomUUID(), 'restart')).toThrow('offline')
        store.reportManagerOffline('account:test', roomId)
        const secondId = crypto.randomUUID()
        expect(reopened.reserveManagerLaunch('account:test', roomId, 1, secondId, 'restart'))
            .toMatchObject({ generation: 2, expectedTabId: 'tab-manager', inserted: true })
        expect(reopened.reserveManagerLaunch('account:test', roomId, 1, secondId, 'restart')).toMatchObject({ generation: 2, inserted: false })
        reopened.finishManagerLaunch('account:test', roomId, secondId, 'unknown')
        expect(() => reopened.reserveManagerLaunch('account:test', roomId, 1, crypto.randomUUID(), 'restart')).toThrow('unresolved')
        database.close()
    })

    it('merges the same confirmed command and wakes after an owner-confirmed restart', async () => {
        const { store, snapshot } = room()
        const dir = mkdtempSync(join(tmpdir(), 'manual-restart-'))
        temporary.push(dir)
        const token = join(dir, 'token')
        writeFileSync(token, 'integration-secret', { mode: 0o600 })
        let active = false, fetches = 0
        let releaseFirst!: () => void
        const firstGate = new Promise<void>(resolve => { releaseFirst = resolve })
        const sent: string[] = []
        const manager = new WebTerminalRoomManager(store, {
            internalUrl: 'http://terminal.test', integrationTokenFile: token, wakeOnly: true,
            inventory: (() => active ? [{ machineId: 'web-terminal:tab-manager', provider: 'codex', state: 'connected', pid: 123 }] as any : []) as any,
            fetcher: (async (_url, init) => {
                fetches++
                const input = JSON.parse(String(init?.body))
                expect(input).toMatchObject({ manual_start: true, generation: fetches, action: fetches === 1 ? 'start' : 'restart' })
                if (fetches === 1) await firstGate
                active = true
                return new Response(JSON.stringify({ tab: { id: 'tab-manager' }, launched: true }), { status: 201 })
            }) as typeof fetch,
            send: (async (_tab: string, text: string) => { sent.push(text); return { receipt: 'sent' } }) as any,
            screen: (async () => ({ text: '' })) as any
        })
        const firstId = crypto.randomUUID()
        const pending = manager.startManually('account:test', snapshot.room.id, 1, firstId, 'start')
        expect(manager.startManually('account:test', snapshot.room.id, 1, firstId, 'start')).toBe(pending)
        expect(() => manager.startManually('account:test', snapshot.room.id, 1, crypto.randomUUID(), 'start')).toThrow('in progress')
        releaseFirst()
        await pending
        expect(await manager.startManually('account:test', snapshot.room.id, 1, firstId, 'start')).toMatchObject({ tabId: 'tab-manager' })
        expect(fetches).toBe(1)
        active = false
        store.reportManagerOffline('account:test', snapshot.room.id)
        const restartId = crypto.randomUUID()
        await manager.startManually('account:test', snapshot.room.id, 1, restartId, 'restart')
        expect(fetches).toBe(2)
        manager.wake('account:test', snapshot.room.id)
        await waitFor(() => sent.length === 1)
        expect(sent[0]).toContain('read the unread room events')
    })

    it('keeps an ambiguous Manager launch unknown across Hub reconstruction and never replays it', async () => {
        const database = new Database(':memory:')
        const store = new RoomStore(database)
        const roomId = store.createRoom('account:test', 1, { commandId: crypto.randomUUID(), name: 'Unknown', directory: '', arrangement: '' }).snapshot.room.id
        const dir = mkdtempSync(join(tmpdir(), 'unknown-manager-'))
        temporary.push(dir)
        const token = join(dir, 'token')
        writeFileSync(token, 'integration-secret', { mode: 0o600 })
        let sends = 0
        const first = new WebTerminalRoomManager(store, {
            internalUrl: 'http://terminal.test', integrationTokenFile: token, wakeOnly: true,
            inventory: (() => []) as any,
            fetcher: (async () => { sends++; throw new Error('ack lost') }) as unknown as typeof fetch
        })
        const id = crypto.randomUUID()
        await expect(first.startManually('account:test', roomId, 1, id, 'start')).rejects.toThrow('ack lost')
        const restartedStore = new RoomStore(database)
        const afterRestart = new WebTerminalRoomManager(restartedStore, {
            internalUrl: 'http://terminal.test', integrationTokenFile: token, wakeOnly: true,
            inventory: (() => []) as any,
            fetcher: (async () => { sends++; throw new Error('must not replay') }) as unknown as typeof fetch
        })
        expect(() => afterRestart.startManually('account:test', roomId, 1, id, 'start')).toThrow('needs inspection')
        expect(() => afterRestart.startManually('account:test', roomId, 1, crypto.randomUUID(), 'start')).toThrow('unresolved')
        expect(sends).toBe(1)
        database.close()
    })

    it('keeps the running Manager credential valid when Web Terminal rejects a stale restart', async () => {
        const database = new Database(':memory:')
        const store = new RoomStore(database)
        const roomId = store.createRoom('account:test', 1, { commandId: crypto.randomUUID(), name: 'Still running', directory: '', arrangement: '' }).snapshot.room.id
        const old = store.createManagerCredential('account:test', roomId)
        store.attachManagerTerminal('account:test', roomId, 'web-terminal:tab-manager')
        store.reportManagerOffline('account:test', roomId)
        const dir = mkdtempSync(join(tmpdir(), 'rejected-manager-'))
        temporary.push(dir)
        const token = join(dir, 'token')
        writeFileSync(token, 'integration-secret', { mode: 0o600 })
        const manager = new WebTerminalRoomManager(store, {
            internalUrl: 'http://terminal.test', integrationTokenFile: token, wakeOnly: true,
            inventory: (() => []) as any,
            fetcher: (async () => new Response(JSON.stringify({ detail: 'Codex still running' }), { status: 409 })) as unknown as typeof fetch
        })
        await expect(manager.startManually('account:test', roomId, 1, crypto.randomUUID(), 'restart')).rejects.toThrow('409')
        const credentials = database.prepare('SELECT id,revoked_at FROM room_worker_credentials WHERE room_id=? ORDER BY created_at,id').all(roomId) as Array<{ id: string; revoked_at: number | null }>
        expect(credentials).toHaveLength(2)
        expect(credentials.find(item => item.id === old.id)?.revoked_at).toBeNull()
        expect(credentials.find(item => item.id !== old.id)?.revoked_at).not.toBeNull()
        database.close()
    })

    it('never provisions from create, wake, or reconcile, but permits a separately confirmed start once', async () => {
        const { store, snapshot } = room()
        const dir = mkdtempSync(join(tmpdir(), 'manual-manager-'))
        temporary.push(dir)
        const token = join(dir, 'token')
        writeFileSync(token, 'integration-secret', { mode: 0o600 })
        let calls = 0
        const manager = new WebTerminalRoomManager(store, {
            internalUrl: 'http://terminal.test', integrationTokenFile: token, wakeOnly: true,
            inventory: (() => []) as any,
            fetcher: (async (_url, init) => {
                calls++
                expect(JSON.parse(String(init?.body))).toMatchObject({ manual_start: true })
                return new Response(JSON.stringify({ tab: { id: 'tab-manual' }, launched: true, terminal_url: 'https://terminal.test/' }), { status: 201 })
            }) as typeof fetch
        })
        manager.reconcile()
        await expect(manager.ensure('account:test', snapshot.room.id)).rejects.toThrow('not attached')
        expect(calls).toBe(0)
        const launchCommand = crypto.randomUUID()
        const result = await manager.startManually('account:test', snapshot.room.id, 1, launchCommand, 'start')
        expect(result).toEqual({ launched: true, tabId: 'tab-manual' })
        expect(calls).toBe(1)
        expect(() => manager.startManually('account:test', snapshot.room.id, 1, crypto.randomUUID(), 'start')).toThrow('already has a terminal')
        expect(calls).toBe(1)
    })

    it('does not provision a missing Manager tab and posts one visible offline notice', async () => {
        const { store, snapshot } = room()
        let provisions = 0, sends = 0
        const manager = new WebTerminalRoomManager(store, {
            internalUrl: 'http://terminal.test', integrationTokenFile: '/unused', wakeOnly: true,
            inventory: (() => []) as any,
            fetcher: (async () => { provisions++; throw new Error('must not provision') }) as unknown as typeof fetch,
            send: (async () => { sends++; throw new Error('must not send') }) as any
        })
        manager.reconcile()
        await expect(manager.ensure('account:test', snapshot.room.id)).rejects.toThrow('not attached')
        manager.wake('account:test', snapshot.room.id)
        await waitFor(() => store.listEvents('account:test', snapshot.room.id, 1, 10).events.length === 1)
        manager.reconcile()
        manager.wake('account:test', snapshot.room.id)
        await Bun.sleep(300)
        expect(store.listEvents('account:test', snapshot.room.id, 1, 10).events).toHaveLength(1)
        expect(store.listEvents('account:test', snapshot.room.id, 1, 10).events[0]).toMatchObject({ kind: 'attention_required' })
        expect(provisions).toBe(0)
        expect(sends).toBe(0)
    })

    it('treats a Manager tab with only a shell as offline without launching Codex', async () => {
        const { store, snapshot } = room()
        store.attachManagerTerminal('account:test', snapshot.room.id, 'web-terminal:tab-shell')
        let provisions = 0, sends = 0
        const manager = new WebTerminalRoomManager(store, {
            internalUrl: 'http://terminal.test', integrationTokenFile: '/unused', wakeOnly: true,
            inventory: (() => []) as any,
            fetcher: (async () => { provisions++; throw new Error('must not provision') }) as unknown as typeof fetch,
            send: (async () => { sends++; throw new Error('must not send') }) as any
        })
        manager.reconcile()
        manager.wake('account:test', snapshot.room.id)
        await waitFor(() => store.getSnapshot('account:test', snapshot.room.id).members[0]?.state === 'offline')
        expect(store.listEvents('account:test', snapshot.room.id, 1, 10).events).toHaveLength(1)
        expect(provisions).toBe(0)
        expect(sends).toBe(0)
    })

    it('wakes an existing Codex Manager, then reports a later offline transition once', async () => {
        const { store, snapshot } = room()
        store.attachManagerTerminal('account:test', snapshot.room.id, 'web-terminal:tab-manager')
        let running = true, provisions = 0
        const sent: string[] = []
        const manager = new WebTerminalRoomManager(store, {
            internalUrl: 'http://terminal.test', integrationTokenFile: '/unused', wakeOnly: true,
            inventory: (() => running ? [{ machineId: 'web-terminal:tab-manager', provider: 'codex', state: 'connected', pid: 123 }] as any : []) as any,
            fetcher: (async () => { provisions++; throw new Error('must not provision') }) as unknown as typeof fetch,
            send: (async (_tabId: string, text: string) => { sent.push(text); return { receipt: 'sent' } }) as any,
            screen: (async () => ({ text: '' })) as any
        })
        manager.reconcile()
        expect(await manager.ensure('account:test', snapshot.room.id)).toEqual({ launched: false, tabId: 'tab-manager' })
        manager.wake('account:test', snapshot.room.id)
        await waitFor(() => sent.length === 1)
        expect(sent[0]).toContain('read the unread room events')
        expect(store.getSnapshot('account:test', snapshot.room.id).members[0]?.state).toBe('ready')
        running = false
        manager.reconcile()
        await waitFor(() => store.getSnapshot('account:test', snapshot.room.id).members[0]?.state === 'offline')
        manager.reconcile()
        expect(store.listEvents('account:test', snapshot.room.id, 1, 10).events).toHaveLength(1)
        expect(provisions).toBe(0)
    })

    it('uses an explicit, room-bound prompt with strict tool and authority rules', () => {
        const { snapshot } = room()
        const prompt = webTerminalManagerPrompt(snapshot)
        expect(prompt).toContain(`Room ID: ${snapshot.room.id}`)
        expect(prompt).toContain('human\'s newest room message is authoritative')
        expect(prompt).toContain('Do not use shell commands')
        expect(prompt).toContain('Never invent a member ID')
        expect(prompt).toContain('do not answer your own Manager messages')
        expect(prompt).toContain('room_post')
        expect(prompt).toContain('exact @handle')
        expect(prompt).toContain('Supervise each human request through completion')
        expect(prompt).toContain('independent verification')
        expect(prompt).toContain('what remains unverified')
    })

    it('provisions one manager credential, attaches the exact tab, and wakes it without reprovisioning', async () => {
        const { store, snapshot } = room()
        const directory = mkdtempSync(join(tmpdir(), 'room-manager-test-'))
        temporary.push(directory)
        const tokenFile = join(directory, 'integration-token')
        writeFileSync(tokenFile, 'integration-secret\n', { mode: 0o600 })
        let active = false
        let provisions = 0
        const sent: Array<{ tabId: string; text: string }> = []
        const manager = new WebTerminalRoomManager(store, {
            internalUrl: 'http://terminal.test', integrationTokenFile: tokenFile,
            fetcher: (async (_input: unknown, init?: RequestInit) => {
                provisions++
                expect(new Headers(init?.headers).get('x-agent-room-token')).toBe('integration-secret')
                const body = JSON.parse(String(init?.body))
                expect(body.room_id).toBe(snapshot.room.id)
                expect(body.room_worker_token).toMatch(/^room_/)
                expect(body.prompt).toContain('Supervise each human request through completion')
                expect(body.prompt).toContain('independent verification')
                expect(body.prompt).toContain('what remains unverified')
                active = true
                return new Response(JSON.stringify({ tab: { id: 'tab-manager' }, terminal_url: 'https://terminal.test/?tab=tab-manager', launched: true }), { status: 201 })
            }) as typeof fetch,
            inventory: (() => active ? [{ machineId: 'web-terminal:tab-manager' }] as any : []) as any,
            send: ((tabId: string, text: string) => { sent.push({ tabId, text }); return { receipt: 'sent' } }) as any
        })

        expect(await manager.ensure('account:test', snapshot.room.id)).toEqual({ launched: true, tabId: 'tab-manager' })
        const attached = store.getSnapshot('account:test', snapshot.room.id).members.find(member => member.kind === 'manager')!
        expect(attached).toMatchObject({ displayName: 'Manager', provider: 'codex', machineId: 'web-terminal:tab-manager', state: 'ready' })

        manager.wake('account:test', snapshot.room.id)
        await waitFor(() => sent.length === 1)
        expect(provisions).toBe(1)
        expect(sent).toHaveLength(1)
        expect(sent[0]).toMatchObject({ tabId: 'tab-manager' })
        expect(sent[0]!.text).toContain('read the unread room events')
        expect(sent[0]!.text).toContain('visible @handle')
        expect(sent[0]!.text).toContain('independent verification')
        expect(sent[0]!.text).toContain('return incomplete work with a specific correction')
    })

    it('makes a failed Codex sign-in visible once without exposing credentials', async () => {
        const { store, snapshot } = room()
        store.attachManagerTerminal('account:test', snapshot.room.id, 'web-terminal:tab-manager')
        const human = store.postHumanMessage('account:test', snapshot.room.id, 1, {
            commandId: crypto.randomUUID(), text: 'Please reply.', recipientIds: []
        })
        let screenText = ''
        const manager = new WebTerminalRoomManager(store, {
            internalUrl: 'http://terminal.test', integrationTokenFile: '/unused',
            inventory: (() => [{ machineId: 'web-terminal:tab-manager' }] as any) as any,
            send: (async () => { screenText = 'unexpected status 401 Unauthorized: Incorrect API key provided: [hidden]\nrequest id: req-new'; return { receipt: 'sent' } }) as any,
            screen: (async () => ({ text: screenText })) as any,
            authCheckDelayMs: 5
        })
        manager.wake('account:test', snapshot.room.id)
        await waitFor(() => store.listEvents('account:test', snapshot.room.id, human.event.seq, 10).events.length === 1)
        const notices = store.listEvents('account:test', snapshot.room.id, human.event.seq, 10).events
        expect(notices).toHaveLength(1)
        expect(notices[0]).toMatchObject({ kind: 'attention_required', causeEventId: human.event.id, recipientIds: [] })
        expect(notices[0]?.payload.text).toContain('authentication 401')
        expect(notices[0]?.payload.text).not.toContain('[hidden]')
        expect(store.reportManagerAuthFailure('account:test', snapshot.room.id, human.event.seq).inserted).toBe(false)
    })

    it('does not report an old 401 still visible on the Manager screen', async () => {
        const { store, snapshot } = room()
        store.attachManagerTerminal('account:test', snapshot.room.id, 'web-terminal:tab-manager')
        const screenText = 'unexpected status 401 Unauthorized\nrequest id: req-old'
        let sends = 0
        let screens = 0
        const manager = new WebTerminalRoomManager(store, {
            internalUrl: 'http://terminal.test', integrationTokenFile: '/unused',
            inventory: (() => [{ machineId: 'web-terminal:tab-manager' }] as any) as any,
            send: (async () => { sends++; return { receipt: 'sent' } }) as any,
            screen: (async () => { screens++; return { text: screenText } }) as any,
            authCheckDelayMs: 5
        })
        manager.wake('account:test', snapshot.room.id)
        await waitFor(() => sends === 1)
        await waitFor(() => screens >= 2)
        expect(store.listEvents('account:test', snapshot.room.id, snapshot.room.eventSeq, 10).events).toHaveLength(0)
    })

    it('holds Manager wake while a human types in its terminal and resumes after release', async () => {
        const { store, snapshot } = room()
        store.attachManagerTerminal('account:test', snapshot.room.id, 'web-terminal:tab-manager')
        const control = new TerminalControlLease()
        const lease = await control.take('tab-manager')
        const sent: string[] = []
        let screens = 0
        const manager = new WebTerminalRoomManager(store, {
            internalUrl: 'http://terminal.test', integrationTokenFile: '/unused', control,
            inventory: (() => [{ machineId: 'web-terminal:tab-manager' }] as any) as any,
            send: (async (_tabId: string, text: string) => { sent.push(text); return { receipt: 'sent' } }) as any,
            screen: (async () => { screens++; return { text: '' } }) as any
        })
        manager.wake('account:test', snapshot.room.id)
        await waitFor(() => screens >= 1)
        expect(sent).toHaveLength(0)
        lease.release()
        await waitFor(() => sent.length === 1)
        expect(sent).toHaveLength(1)
        expect(sent[0]).toContain('Track every human requirement through completion')
    })
})

describe('Manager wake respects owner hold and the current tab', () => {
    function wakeOnly(store: RoomStore, sent: Array<{ tab: string; body: string }>, onScreen?: () => void) {
        return new WebTerminalRoomManager(store, {
            internalUrl: 'http://terminal.test', integrationTokenFile: '/unused', wakeOnly: true,
            inventory: (() => [
                { machineId: 'web-terminal:tab-manager', provider: 'codex', state: 'connected', pid: 123 },
                { machineId: 'web-terminal:tab-new', provider: 'codex', state: 'connected', pid: 456 }
            ] as any) as any,
            send: (async (tab: string, body: string) => { sent.push({ tab, body }); return { receipt: 'sent' } }) as any,
            screen: (async () => { onScreen?.(); return { text: '' } }) as any
        })
    }
    function manager(store: RoomStore, roomId: string) {
        return store.getSnapshot('account:test', roomId).members.find(member => member.kind === 'manager')!
    }

    it('never pastes a wake into a held Manager, and wakes once after release', async () => {
        const { store, snapshot } = room()
        store.attachManagerTerminal('account:test', snapshot.room.id, 'web-terminal:tab-manager')
        const sent: Array<{ tab: string; body: string }> = []
        const wakes = wakeOnly(store, sent)
        store.controlMember('account:test', snapshot.room.id, snapshot.room.managerMemberId, 1, {
            commandId: crypto.randomUUID(), expectedControlEpoch: manager(store, snapshot.room.id).controlEpoch, action: 'hold'
        })
        // Human, worker and reminder triggers all funnel into wake(); none may paste while held.
        store.postHumanMessage('account:test', snapshot.room.id, 1, { commandId: crypto.randomUUID(), text: '@manager please check', recipientIds: [snapshot.room.managerMemberId] })
        for (let i = 0; i < 3; i++) { wakes.wake('account:test', snapshot.room.id); await wakes.waitForIdle(snapshot.room.id); await Bun.sleep(300); await wakes.waitForIdle(snapshot.room.id) }
        expect(sent).toHaveLength(0)
        store.controlMember('account:test', snapshot.room.id, snapshot.room.managerMemberId, 1, {
            commandId: crypto.randomUUID(), expectedControlEpoch: manager(store, snapshot.room.id).controlEpoch, action: 'release'
        })
        wakes.wake('account:test', snapshot.room.id)
        await waitFor(() => sent.length === 1)
        await Bun.sleep(400)
        expect(sent).toHaveLength(1)
        expect(sent[0]?.tab).toBe('tab-manager')
    })

    it('re-checks the hold at the paste itself', async () => {
        const { store, snapshot } = room()
        store.attachManagerTerminal('account:test', snapshot.room.id, 'web-terminal:tab-manager')
        const sent: Array<{ tab: string; body: string }> = []
        let screens = 0
        // The owner holds the Manager after the wake has started but before it pastes.
        const wakes = wakeOnly(store, sent, () => {
            screens++
            store.controlMember('account:test', snapshot.room.id, snapshot.room.managerMemberId, 1, {
                commandId: crypto.randomUUID(), expectedControlEpoch: manager(store, snapshot.room.id).controlEpoch, action: 'hold'
            })
        })
        wakes.wake('account:test', snapshot.room.id)
        await waitFor(() => screens === 1)
        await Bun.sleep(100)
        await wakes.waitForIdle(snapshot.room.id)
        expect(sent).toHaveLength(0)
    })

    it('does not paste into the previous tab after the Manager is re-attached', async () => {
        const { store, snapshot } = room()
        store.attachManagerTerminal('account:test', snapshot.room.id, 'web-terminal:tab-manager')
        const sent: Array<{ tab: string; body: string }> = []
        const wakes = wakeOnly(store, sent, () => { store.attachManagerTerminal('account:test', snapshot.room.id, 'web-terminal:tab-new') })
        wakes.wake('account:test', snapshot.room.id)
        await Bun.sleep(400)
        await wakes.waitForIdle(snapshot.room.id)
        expect(sent.filter(item => item.tab === 'tab-manager')).toHaveLength(0)
        wakes.wake('account:test', snapshot.room.id)
        await waitFor(() => sent.length === 1)
        expect(sent[0]?.tab).toBe('tab-new')
    })
})
