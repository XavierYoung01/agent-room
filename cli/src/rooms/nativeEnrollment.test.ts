import { describe, expect, it } from 'vitest'
import { NativeRoomEnrollment } from './nativeEnrollment'
import type { RoomNativeTaskProcessBinding } from '@hapi/protocol/roomAgentPolicy'

const binding: RoomNativeTaskProcessBinding = {
    namespace: 'test', roomId: crypto.randomUUID(), commandId: crypto.randomUUID(),
    memberId: crypto.randomUUID(), launchNonce: crypto.randomUUID(), provider: 'codex',
    workspace: '/tmp', machineId: 'machine-1', runnerGeneration: 'runner-1'
}
const fingerprint = 'a'.repeat(64)
const nativeSessionKey = crypto.randomUUID()

function request() {
    return { binding, hapiSessionId: 'hapi-1', nativeSessionKey,
        providerStoreFingerprint: fingerprint, credentialId: crypto.randomUUID(),
        token: `room_${'a'.repeat(43)}` }
}

describe('native Room credential handoff', () => {
    it('accepts only exact launch, HAPI, provider and Runner identity without echoing the token', () => {
        const vault = new NativeRoomEnrollment(binding, 'hapi-1', () => ({
            startedBy: 'runner', machineId: binding.machineId, codexSessionId: nativeSessionKey,
            codexStoreFingerprint: fingerprint, capabilities: { concurrentClients: true }
        }))
        const valid = request()
        expect(vault.currentCredential()).toBeNull()
        expect(() => vault.accept({ ...valid, hapiSessionId: 'hapi-other' })).toThrow('HAPI session changed')
        expect(() => vault.accept({ ...valid, binding: { ...binding, runnerGeneration: 'runner-2' } }))
            .toThrow('launch identity changed')
        expect(() => vault.accept({ ...valid, nativeSessionKey: crypto.randomUUID() }))
            .toThrow('provider binding is not exact')
        const ack = vault.accept(valid)
        expect(ack).toEqual({ hapiSessionId: 'hapi-1', credentialId: valid.credentialId,
            runnerGeneration: 'runner-1' })
        expect(JSON.stringify(ack)).not.toContain(valid.token)
        expect(vault.currentCredential()).toBe(valid.token)
        expect(vault.canReceive(valid.credentialId)).toBe(true)
        expect(vault.canReceive(undefined)).toBe(false)
        const inspection = { binding, hapiSessionId: valid.hapiSessionId,
            nativeSessionKey, providerStoreFingerprint: fingerprint, credentialId: valid.credentialId }
        expect(vault.inspect(inspection)).toEqual(ack)
        expect(() => vault.inspect({ ...inspection, credentialId: crypto.randomUUID() }))
            .toThrow('not live')
        expect(vault.accept(valid)).toEqual(ack)
        expect(() => vault.accept({ ...valid, token: `room_${'b'.repeat(43)}` }))
            .toThrow('reused with different content')
        const rotated = { ...valid, credentialId: crypto.randomUUID(), token: `room_${'c'.repeat(43)}` }
        expect(vault.accept(rotated).credentialId).toBe(rotated.credentialId)
        expect(vault.currentCredential()).toBe(rotated.token)
        expect(vault.canReceive(valid.credentialId)).toBe(false)
        expect(vault.canReceive(rotated.credentialId)).toBe(true)
        expect(() => vault.inspect(inspection)).toThrow('not live')
        expect(vault.inspect({ ...inspection, credentialId: rotated.credentialId }).credentialId)
            .toBe(rotated.credentialId)
    })

    it('does not expose a credential when the provider metadata is absent', () => {
        const vault = new NativeRoomEnrollment(binding, 'hapi-1', () => null)
        expect(() => vault.accept(request())).toThrow('provider binding is not exact')
        expect(vault.currentCredential()).toBeNull()
        expect(vault.canReceive(request().credentialId)).toBe(false)
        expect(() => vault.inspect({ binding, hapiSessionId: 'hapi-1', nativeSessionKey,
            providerStoreFingerprint: fingerprint, credentialId: crypto.randomUUID() }))
            .toThrow('not live')
    })
})

it('keeps Claude credential authority bound to the SDK session and store', () => {
    const claudeBinding = { ...binding, provider: 'claude' as const }
    let metadata = { startedBy: 'runner', machineId: binding.machineId,
        claudeSessionId: nativeSessionKey, claudeStoreFingerprint: fingerprint,
        claudeNativeIdentitySource: 'sdk-session-start' }
    const vault = new NativeRoomEnrollment(claudeBinding, 'hapi-1', () => metadata)
    const valid = { ...request(), binding: claudeBinding }
    vault.accept(valid)
    expect(vault.canReceive(valid.credentialId)).toBe(true)
    metadata = { ...metadata, claudeSessionId: crypto.randomUUID() }
    expect(vault.canReceive(valid.credentialId)).toBe(false)
    expect(vault.currentCredential()).toBeNull()
    expect(() => vault.inspect(valid)).toThrow()
})

it('keeps Antigravity credential authority bound to the ACP session and store', () => {
    const agyBinding = { ...binding, provider: 'agy' as const }
    let metadata = { startedBy: 'runner', machineId: binding.machineId,
        agySessionId: nativeSessionKey, agyStoreFingerprint: fingerprint,
        agyNativeIdentitySource: 'acp-session' as const }
    const vault = new NativeRoomEnrollment(agyBinding, 'hapi-1', () => metadata)
    const valid = { ...request(), binding: agyBinding }
    vault.accept(valid)
    expect(vault.canReceive(valid.credentialId)).toBe(true)
    metadata = { ...metadata, agySessionId: crypto.randomUUID() }
    expect(vault.canReceive(valid.credentialId)).toBe(false)
    expect(vault.currentCredential()).toBeNull()
    expect(() => vault.inspect(valid)).toThrow()
})
