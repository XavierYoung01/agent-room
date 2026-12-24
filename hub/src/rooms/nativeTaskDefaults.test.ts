import { describe, expect, it } from 'bun:test'
import type { RoomNativeTaskReservation } from './nativeLifecycle'
import type { RoomStore } from './store'
import { enrollReservedNativeTaskThroughRpc } from './nativeTaskLaunch'

function fixture(provider: 'codex' | 'claude', adopted = false, epoch = 0) {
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
    const enroll = () => enrollReservedNativeTaskThroughRpc(store, 'test', 'room', 'command', transport)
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
    it('never enrolls after the native configuration is rejected', async () => {
        const f = fixture('codex')
        f.transport.applySessionConfig = async () => { throw Error('Native configuration unavailable') }
        await expect(f.enroll()).rejects.toThrow('Native configuration unavailable')
        expect(f.calls).toEqual([])
    })
})
