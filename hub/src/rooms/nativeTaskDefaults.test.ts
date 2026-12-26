import { describe, expect, it } from 'bun:test'
import type { RoomNativeTaskReservation } from './nativeLifecycle'
import type { RoomStore } from './store'
import { enrollReservedNativeTaskThroughRpc } from './nativeTaskLaunch'

function fixture(provider: 'codex' | 'claude' | 'agy', adopted = false, epoch = 0) {
    const reservation = { targetControlEpoch: epoch, provider, roomId: 'room', commandId: 'command',
        memberId: 'member', launchNonce: 'nonce', workspace: '/tmp', machineId: 'machine', runnerGeneration: 'runner',
        nativeSessionKey: 'native', providerStoreFingerprint: 'store',
        ...(adopted ? { resume: { nativeSessionId: 'native', providerStoreFingerprint: 'store' } } : {})
    } as RoomNativeTaskReservation
    const issued = { credentialId: 'credential', token: 'private-test-token', memberId: 'member', hapiSessionId: 'session' }
    const ack = { credentialId: issued.credentialId, hapiSessionId: issued.hapiSessionId, runnerGeneration: 'runner' }
    let enrolled = false
    const calls: Array<{ type: string; config?: Record<string, unknown> }> = []
    const store = {
        native: { assertActiveTaskAdmission: () => reservation },
        nativeTaskEnrollmentInspection: () => enrolled ? { ...ack, binding: { runnerGeneration: 'runner' } } : null,
        prepareNativeTaskEnrollment: () => issued,
        activateNativeTaskEnrollment: () => { enrolled = true; return { id: 'member' } },
        activateInspectedNativeTaskEnrollment: () => ({ id: 'member' })
    } as unknown as RoomStore
    const transport = {
        applySessionConfig: async (id: string, config: Record<string, unknown>) => {
            expect(id).toBe('session'); calls.push({ type: 'config', config })
        },
        enrollNativeRoomTask: async () => { calls.push({ type: 'enroll' }); return ack },
        inspectNativeRoomEnrollment: async () => ack
    }
    const enroll = (options: Parameters<typeof enrollReservedNativeTaskThroughRpc>[5] = {}) => enrollReservedNativeTaskThroughRpc(store, 'test', 'room', 'command', transport, options)
    return { calls, transport, enroll }
}

const codexDefaults = { permissionMode: 'yolo', model: 'gpt-6-sol', modelReasoningEffort: 'medium', serviceTier: 'standard' }

describe('Room execution defaults at the shared enrollment boundary', () => {
    it('sets explicit Codex defaults before enrollment and does not reset later manual configuration on retry', async () => {
        const f = fixture('codex')
        await f.enroll()
        expect(f.calls).toEqual([{ type: 'config', config: codexDefaults }, { type: 'enroll' }])
        await f.enroll()
        expect(f.calls).toHaveLength(2)
    })
    it('preserves adopted Codex execution settings while applying the existing initial permission rule', async () => {
        const f = fixture('codex', true)
        await f.enroll()
        expect(f.calls).toEqual([{ type: 'config', config: { permissionMode: 'yolo' } }, { type: 'enroll' }])
    })
    it('preserves an existing Codex Agent on same-session recovery', async () => {
        const f = fixture('codex', true, 1)
        await f.enroll()
        expect(f.calls).toEqual([{ type: 'enroll' }])
    })
    it('does not send Codex execution settings to Claude', async () => {
        const f = fixture('claude')
        await f.enroll()
        expect(f.calls).toEqual([{ type: 'config', config: { permissionMode: 'bypassPermissions' } }, { type: 'enroll' }])
    })
    it('sets always-proceed permission mode for Antigravity on initial enrollment', async () => {
        const f = fixture('agy')
        await f.enroll()
        expect(f.calls).toEqual([{ type: 'config', config: { permissionMode: 'always-proceed' } }, { type: 'enroll' }])
    })
    it('applies a Manager-chosen Codex model and effort in the same native call as the Room defaults (T-189)', async () => {
        const f = fixture('codex')
        await f.enroll({ requestedConfig: { model: 'gpt-6-mini', effort: 'high' } })
        expect(f.calls).toEqual([{ type: 'config', config: { ...codexDefaults, model: 'gpt-6-mini', modelReasoningEffort: 'high' } }, { type: 'enroll' }])
    })
    it('resets the Codex effort to the model default when the chosen model does not offer the Room default effort', async () => {
        const f = fixture('codex')
        await f.enroll({ requestedConfig: { model: 'gpt-6-mini', effort: null } })
        expect(f.calls).toEqual([{ type: 'config', config: { ...codexDefaults, model: 'gpt-6-mini', modelReasoningEffort: null } }, { type: 'enroll' }])
        const claudeAgent = fixture('claude')
        await claudeAgent.enroll({ requestedConfig: { model: 'haiku', effort: null } })
        expect(claudeAgent.calls[0]).toEqual({ type: 'config', config: { permissionMode: 'bypassPermissions', model: 'haiku' } })
    })
    it('keeps the Room default Codex model when the Manager chose only an effort', async () => {
        const f = fixture('codex')
        await f.enroll({ requestedConfig: { effort: 'low' } })
        expect(f.calls).toEqual([{ type: 'config', config: { ...codexDefaults, modelReasoningEffort: 'low' } }, { type: 'enroll' }])
    })
    it('applies a Manager-chosen Claude model and effort next to the bypass permission mode (T-189)', async () => {
        const f = fixture('claude')
        await f.enroll({ requestedConfig: { model: 'opus', effort: 'max' } })
        expect(f.calls).toEqual([{ type: 'config', config: { permissionMode: 'bypassPermissions', model: 'opus', effort: 'max' } }, { type: 'enroll' }])
        const effortOnly = fixture('claude')
        await effortOnly.enroll({ requestedConfig: { effort: 'high' } })
        expect(effortOnly.calls).toEqual([{ type: 'config', config: { permissionMode: 'bypassPermissions', effort: 'high' } }, { type: 'enroll' }])
    })
    it('sends exactly the old configuration when no choice was made, with or without an empty request', async () => {
        for (const options of [{}, { requestedConfig: {} }]) {
            const codexAgent = fixture('codex'), claudeAgent = fixture('claude')
            await codexAgent.enroll(options); await claudeAgent.enroll(options)
            expect(codexAgent.calls[0]).toEqual({ type: 'config', config: codexDefaults })
            expect(claudeAgent.calls[0]).toEqual({ type: 'config', config: { permissionMode: 'bypassPermissions' } })
        }
    })
    it('ignores a requested choice for an adopted conversation and for same-session recovery', async () => {
        const adopted = fixture('codex', true), recovered = fixture('claude', true, 1)
        await adopted.enroll({ requestedConfig: { model: 'gpt-6-mini', effort: 'high' } })
        await recovered.enroll({ requestedConfig: { model: 'opus', effort: 'max' } })
        expect(adopted.calls).toEqual([{ type: 'config', config: { permissionMode: 'yolo' } }, { type: 'enroll' }])
        expect(recovered.calls).toEqual([{ type: 'enroll' }])
    })
    it('never enrolls after the native configuration is rejected', async () => {
        const f = fixture('codex')
        f.transport.applySessionConfig = async () => { throw Error('Native configuration unavailable') }
        await expect(f.enroll()).rejects.toThrow('Native configuration unavailable')
        expect(f.calls).toEqual([])
    })
})
