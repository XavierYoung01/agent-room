import { afterEach, describe, expect, it } from 'bun:test'
import { Database } from 'bun:sqlite'
import { Hono } from 'hono'
import { RoomStore } from '../../rooms/store'
import { createRoomToolRoutes } from './roomTools'

const uuid = () => crypto.randomUUID(), fingerprint = 'a'.repeat(64)
const dbs: Database[] = []
afterEach(() => { for (const db of dbs.splice(0)) db.close() })

const codexModels = { success: true, models: [
    { id: 'gpt-6-sol', displayName: 'GPT-6 Sol', isDefault: true, defaultReasoningEffort: 'medium', supportedReasoningEfforts: ['low', 'medium', 'high'] },
    { id: 'gpt-6-mini', displayName: 'GPT-6 Mini', isDefault: false, supportedReasoningEfforts: [] }
] }
const claudeModels = { success: true as const, source: 'provider-api' as const, freshness: 'live' as const, observedAt: 5, models: [
    { value: 'default', displayName: 'Default', supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high'] },
    { value: 'opus', displayName: 'Opus', supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high', 'max'] },
    { value: 'haiku', displayName: 'Haiku', supportsEffort: false }
] }

/** A real RoomStore and the real tool routes; only the native Runner/session side is faked. The Manager is a Codex Agent. */
function setup(machineCatalog = codexModels) {
    const db = new Database(':memory:'); dbs.push(db); db.exec('PRAGMA foreign_keys=ON')
    db.exec("CREATE TABLE sessions(id TEXT PRIMARY KEY,namespace TEXT,machine_id TEXT,metadata TEXT); CREATE TABLE machines(id TEXT PRIMARY KEY,namespace TEXT,active INTEGER); INSERT INTO machines VALUES ('machine','test',1)")
    const store = new RoomStore(db)
    const room = store.createRoom('test', 1, { commandId: uuid(), name: 'Models', directory: '/tmp', arrangement: 'Work', native: true }).snapshot.room
    const r = store.native.reservePermanentAgent('test', room.id, 1, { commandId: uuid(), role: 'manager', displayName: 'Manager', provider: 'codex',
        workspace: '/tmp', machineId: 'machine', contextPolicy: { mode: 'off' } }).reservation
    store.native.markLaunchStarted(room.id, r.commandId)
    const receipt = { roomId: room.id, commandId: r.commandId, memberId: r.memberId, launchNonce: r.launchNonce, provider: 'codex' as const,
        nativeSessionKey: uuid(), providerStoreFingerprint: fingerprint, hapiSessionId: uuid(), machineId: 'machine', runnerGeneration: 'r1' }
    db.prepare('INSERT INTO sessions VALUES (?,?,?,?)').run(receipt.hapiSessionId, 'test', 'machine', JSON.stringify({ startedBy: 'runner', machineId: 'machine',
        codexSessionId: receipt.nativeSessionKey, codexStoreFingerprint: fingerprint, capabilities: { concurrentClients: true } }))
    store.native.bindTaskSession('test', receipt)
    const issued = store.prepareNativeTaskEnrollment('test', room.id, r.commandId)
    store.activateNativeTaskEnrollment('test', room.id, r.commandId, issued.credentialId, issued.token, issued.hapiSessionId, 'r1')

    const sessions = new Map<string, any>([[receipt.hapiSessionId, { id: receipt.hapiSessionId, active: true, model: 'gpt-6-sol', effort: null,
        modelReasoningEffort: 'medium', serviceTier: 'standard', metadata: { flavor: 'codex', machineId: 'machine' } }]])
    const log = { launches: 0, configs: [] as Array<{ id: string; config: any }>, asked: [] as string[] }
    const engine = {
        listCodexModelsForMachine: async (id: string) => { log.asked.push('codex-machine:' + id); return machineCatalog },
        listCodexModelsForSession: async (id: string) => { log.asked.push('codex-session:' + id); return codexModels },
        listClaudeModelsForSession: async (id: string) => { log.asked.push('claude-session:' + id); return claudeModels },
        getSessionByNamespace: (id: string) => sessions.get(id),
        getSessionsByNamespace: () => [...sessions.values()],
        launchNativeRoomTask: async (binding: any) => {
            log.launches++
            const { namespace: _namespace, workspace: _workspace, ...identity } = binding
            const nativeSessionKey = uuid(), hapiSessionId = uuid()
            const metadata = binding.provider === 'claude'
                ? { startedBy: 'runner', machineId: 'machine', claudeSessionId: nativeSessionKey, claudeStoreFingerprint: fingerprint, claudeNativeIdentitySource: 'sdk-session-start' }
                : { startedBy: 'runner', machineId: 'machine', codexSessionId: nativeSessionKey, codexStoreFingerprint: fingerprint, capabilities: { concurrentClients: true } }
            db.prepare('INSERT INTO sessions VALUES (?,?,?,?)').run(hapiSessionId, 'test', 'machine', JSON.stringify(metadata))
            sessions.set(hapiSessionId, { id: hapiSessionId, active: true, model: null, effort: null, modelReasoningEffort: null, serviceTier: null,
                metadata: { flavor: binding.provider, machineId: 'machine' } })
            return { state: 'bound', receipt: { ...identity, nativeSessionKey, providerStoreFingerprint: fingerprint, hapiSessionId, runnerGeneration: 'r1' } }
        },
        // The native session echoes what it applied; the Hub cache then holds those values (SyncEngine.applySessionConfig).
        applySessionConfig: async (id: string, config: any) => {
            log.configs.push({ id, config })
            const session = sessions.get(id)!
            if (config.model !== undefined) session.model = config.model
            if ('modelReasoningEffort' in config) session.modelReasoningEffort = config.modelReasoningEffort
            if ('effort' in config) session.effort = config.effort
            if (config.serviceTier !== undefined) session.serviceTier = config.serviceTier
        },
        enrollNativeRoomTask: async (request: any) => ({ hapiSessionId: request.hapiSessionId, credentialId: request.credentialId, runnerGeneration: 'r1' })
    }
    const app = new Hono().route('/api', createRoomToolRoutes({ rooms: store } as any, () => null, '/tmp', undefined, undefined, undefined, undefined, () => engine as any))
    const call = (method: 'GET' | 'POST', path: string, body?: unknown, token = issued.token) => app.request('/api/room-tools/' + path, {
        method, headers: { authorization: 'Bearer ' + token, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}) })
    const create = (input: Record<string, unknown>) => call('POST', 'create-agent', { commandId: uuid(), workspace: '/tmp', ...input })
    const reservations = () => db.query('SELECT count(*) n FROM room_native_task_reservations').get()
    return { db, sessions, log, call, create, reservations }
}
const json = async (response: Response) => await response.json() as any

describe('room_models: what a Manager can choose', () => {
    it('lists Codex from the Runner and says plainly that Claude has no running Agent to ask', async () => {
        const s = setup()
        const response = await s.call('GET', 'models')
        expect(response.status).toBe(200)
        const body = await json(response)
        expect(body.catalogs.map((catalog: any) => [catalog.provider, catalog.available])).toEqual([['codex', true], ['claude', false]])
        expect(body.catalogs[0].models.map((model: any) => model.id)).toEqual(['gpt-6-sol', 'gpt-6-mini'])
        expect(body.catalogs[0].models[0]).toMatchObject({ isDefault: true, supportedEfforts: ['low', 'medium', 'high'] })
        expect(body.catalogs[1].reason).toContain('Create or resume a Claude Agent first')
        expect(body.whenOmitted.codex).toMatchObject({ model: 'gpt-6-sol', effort: 'medium', serviceTier: 'standard' })
        expect(body.whenOmitted.claude).toMatchObject({ model: 'opus', effort: 'medium' })
        expect(s.log.asked).toEqual(['codex-machine:machine'])
    })
    it('limits the answer to one provider and rejects malformed queries and unknown credentials', async () => {
        const s = setup()
        expect((await json(await s.call('GET', 'models?provider=codex'))).catalogs).toHaveLength(1)
        expect((await s.call('GET', 'models?provider=agy')).status).toBe(422)
        expect((await s.call('GET', 'models?model=x')).status).toBe(422)
        expect((await s.call('GET', 'models', undefined, 'room_invalid')).status).toBe(401)
    })
    it('is reachable through room_invoke, and unknown arguments are refused with the offending name', async () => {
        const s = setup()
        const viaInvoke = await s.call('POST', 'invoke', { name: 'room_models', arguments: { provider: 'codex' } })
        expect(viaInvoke.status).toBe(200)
        expect(JSON.parse((await json(viaInvoke)).content[0].text).catalogs).toHaveLength(1)
        const bad = await s.call('POST', 'invoke', { name: 'room_create_agent', arguments: { provider: 'codex', workspace: '/tmp', reasoningEffort: 'high' } })
        expect(bad.status).toBe(422)
        expect((await json(bad)).error).toContain('reasoningEffort')
        expect(s.log.launches).toBe(0)
    })
})

describe('room_create_agent: choosing model and effort', () => {
    it('applies a chosen Codex model and effort in the one native call, and reports what the session confirmed', async () => {
        const s = setup()
        const response = await s.create({ provider: 'codex', model: 'gpt-6-sol', effort: 'high' })
        expect(response.status).toBe(200)
        const body = await json(response)
        expect(s.log.configs.at(-1)!.config).toEqual({ permissionMode: 'yolo', model: 'gpt-6-sol', modelReasoningEffort: 'high', serviceTier: 'standard' })
        expect(body.config).toEqual({ requested: { model: 'gpt-6-sol', effort: 'high' }, applied: { model: 'gpt-6-sol', effort: 'high', serviceTier: 'standard' }, matches: true })
    })
    it('chooses the newest Sol from the Runner when no model is specified', async () => {
        const s = setup({ ...codexModels, models: [...codexModels.models,
            { id: 'gpt-6.2-sol', displayName: 'GPT-6.2 Sol', isDefault: false, defaultReasoningEffort: 'low', supportedReasoningEfforts: ['low', 'medium'] }] })
        const body = await json(await s.create({ provider: 'codex' }))
        expect(s.log.configs.at(-1)!.config).toEqual({ permissionMode: 'yolo', model: 'gpt-6.2-sol', modelReasoningEffort: 'medium', serviceTier: 'standard' })
        expect(body.config).toMatchObject({ requested: null, applied: { model: 'gpt-6.2-sol', effort: 'medium' } })
        expect(s.log.asked).toEqual(['codex-machine:machine'])
    })
    it('resets the effort to the model default when the chosen Codex model has none of its own', async () => {
        const s = setup()
        const body = await json(await s.create({ provider: 'codex', model: 'gpt-6-mini' }))
        expect(s.log.configs.at(-1)!.config).toEqual({ permissionMode: 'yolo', model: 'gpt-6-mini', modelReasoningEffort: null, serviceTier: 'standard' })
        expect(body.config).toMatchObject({ matches: true, applied: { model: 'gpt-6-mini', effort: null } })
    })
    it('rejects an unknown model before anything is reserved or launched', async () => {
        const s = setup(), before = s.reservations()
        const response = await s.create({ provider: 'codex', model: 'gpt-9' })
        expect(response.status).toBe(422)
        expect((await json(response)).error).toContain('Unknown Codex model "gpt-9". Available: gpt-6-sol, gpt-6-mini')
        expect(s.log.launches).toBe(0)
        expect(s.reservations()).toEqual(before)
    })
    it('rejects an effort the model does not support, listing the ones it does', async () => {
        const s = setup(), before = s.reservations()
        const response = await s.create({ provider: 'codex', model: 'gpt-6-sol', effort: 'ultra' })
        expect(response.status).toBe(422)
        expect((await json(response)).error).toContain('supports effort low, medium, high')
        expect(s.log.launches).toBe(0)
        expect(s.reservations()).toEqual(before)
    })
    it('replays an existing command without a new lookup, launch or configuration, and refuses changed content', async () => {
        const s = setup()
        const input = { commandId: uuid(), provider: 'codex', workspace: '/tmp', model: 'gpt-6-sol', effort: 'low' }
        expect((await s.call('POST', 'create-agent', input)).status).toBe(200)
        const asked = [...s.log.asked]
        const again = await json(await s.call('POST', 'create-agent', input))
        expect(again.inserted).toBe(false)
        expect(s.log.launches).toBe(1)
        expect(s.log.configs).toHaveLength(1)
        expect(s.log.asked).toEqual(asked)
        expect((await s.call('POST', 'create-agent', { ...input, effort: 'high' })).status).toBe(409)
        expect(s.log.launches).toBe(1)
    })
    it('refuses a Claude model when no running Claude Agent can report the list, but still creates one with the defaults', async () => {
        const s = setup()
        const refused = await s.create({ provider: 'claude', model: 'opus' })
        expect(refused.status).toBe(422)
        expect((await json(refused)).error).toContain('No running Claude Agent is available')
        expect(s.log.launches).toBe(0)
        const plain = await json(await s.create({ provider: 'claude' }))
        expect(s.log.configs.at(-1)!.config).toEqual({ permissionMode: 'bypassPermissions', model: 'opus', effort: 'medium' })
        expect(plain.config.requested).toBeNull()
    })
    it('applies a chosen Claude model and effort once a running Claude Agent can supply the native list', async () => {
        const s = setup()
        await s.create({ provider: 'claude' })
        const response = await s.create({ provider: 'claude', model: 'opus', effort: 'max' })
        expect(response.status).toBe(200)
        const body = await json(response)
        expect(s.log.configs.at(-1)!.config).toEqual({ permissionMode: 'bypassPermissions', model: 'opus', effort: 'max' })
        expect(body.config).toEqual({ requested: { model: 'opus', effort: 'max' }, applied: { model: 'opus', effort: 'max' }, matches: true })
        expect(s.log.asked.some(entry => entry.startsWith('claude-session:'))).toBe(true)
        // The new Agent's own live catalog and current settings are available by its handle.
        const own = await json(await s.call('GET', 'models?agent=' + body.handoff.handle))
        expect(own.agent).toMatchObject({ provider: 'claude', running: true, current: { model: 'opus', effort: 'max' }, catalog: { available: true, freshness: 'live' } })
        expect(own.agent.catalog.models.map((model: any) => model.id)).toEqual(['default', 'opus', 'haiku'])
    })
    it('rejects unsupported effort and checks effort-only requests against Opus', async () => {
        const s = setup()
        await s.create({ provider: 'claude' })
        const haiku = await s.create({ provider: 'claude', model: 'haiku', effort: 'low' })
        expect(haiku.status).toBe(422)
        expect((await json(haiku)).error).toContain('no selectable reasoning effort')
        const effortOnly = await s.create({ provider: 'claude', effort: 'ultra' })
        expect(effortOnly.status).toBe(422)
        expect((await json(effortOnly)).error).toContain('"opus" supports effort low, medium, high, max')
        const launched = s.log.launches
        const fine = await s.create({ provider: 'claude', effort: 'low' })
        expect(fine.status).toBe(200)
        expect(s.log.configs.at(-1)!.config).toEqual({ permissionMode: 'bypassPermissions', model: 'opus', effort: 'low' })
        expect(s.log.launches).toBe(launched + 1)
    })
    it('answers for one named Agent, including a stopped one, and rejects unknown handles', async () => {
        const s = setup()
        const created = await json(await s.create({ provider: 'codex', model: 'gpt-6-mini' }))
        const handle = created.handoff.handle
        const live = await json(await s.call('GET', 'models?agent=' + handle))
        expect(live.agent).toMatchObject({ handle, provider: 'codex', running: true, current: { model: 'gpt-6-mini' }, catalog: { available: true } })
        s.sessions.get(created.member.sessionId).active = false
        const stopped = await json(await s.call('GET', 'models?agent=' + handle))
        expect(stopped.agent).toMatchObject({ running: false, catalog: { available: false } })
        expect(stopped.agent.catalog.reason).toContain('not running')
        expect((await s.call('GET', 'models?agent=nobody')).status).toBe(422)
        expect((await s.call('GET', 'models?agent=' + handle + '&provider=claude')).status).toBe(422)
    })
})
