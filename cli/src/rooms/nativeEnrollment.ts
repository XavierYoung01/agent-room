import { RoomNativeEnrollmentRequestSchema, RoomNativeTaskProcessBindingSchema,
    type RoomNativeEnrollmentRequest, type RoomNativeTaskProcessBinding } from '@hapi/protocol/roomAgentPolicy'
import { RoomNativeEnrollmentInspectionRequestSchema } from '@hapi/protocol/roomAgentPolicy'

type NativeMetadata = { startedBy?: unknown; machineId?: unknown; codexSessionId?: unknown;
    codexStoreFingerprint?: unknown; claudeSessionId?: unknown; claudeStoreFingerprint?: unknown;
    piSessionId?: unknown; piStoreFingerprint?: unknown; piNativeIdentitySource?: unknown;
    agySessionId?: unknown; agyStoreFingerprint?: unknown; agyNativeIdentitySource?: unknown;
    claudeNativeIdentitySource?: unknown; capabilities?: { concurrentClients?: unknown } }

/** Process-local Room credential vault. The launch identity is public; only
 * an exact Hub RPC after the native receipt may populate the secret. */
export class NativeRoomEnrollment {
    private credential: { id: string; token: string; nativeSessionKey: string;
        providerStoreFingerprint: string } | null = null

    constructor(private readonly binding: RoomNativeTaskProcessBinding,
        private readonly hapiSessionId: string,
        private readonly metadata: () => NativeMetadata | null) {}

    static fromEnvironment(hapiSessionId: string, metadata: () => NativeMetadata | null):
        NativeRoomEnrollment | null {
        const raw = process.env.HAPI_NATIVE_ROOM_BINDING
        if (!raw) return null
        const binding = RoomNativeTaskProcessBindingSchema.parse(JSON.parse(raw) as unknown)
        return new NativeRoomEnrollment(binding, hapiSessionId, metadata)
    }

    accept(raw: unknown): { hapiSessionId: string; credentialId: string; runnerGeneration: string } {
        const request: RoomNativeEnrollmentRequest = RoomNativeEnrollmentRequestSchema.parse(raw)
        for (const key of Object.keys(this.binding) as Array<keyof RoomNativeTaskProcessBinding>) {
            if (key === 'resume' ? JSON.stringify(request.binding.resume ?? null) !== JSON.stringify(this.binding.resume ?? null)
                : request.binding[key] !== this.binding[key])
                throw new Error('Native Room launch identity changed')
        }
        if (request.hapiSessionId !== this.hapiSessionId)
            throw new Error('Native Room HAPI session changed')
        const metadata = this.metadata()
        if (metadata?.startedBy !== 'runner' || metadata.machineId !== this.binding.machineId ||
            !this.exactProvider(metadata, request.nativeSessionKey, request.providerStoreFingerprint))
            throw new Error('Native Room provider binding is not exact')
        if (this.credential?.id === request.credentialId && this.credential.token !== request.token)
            throw new Error('Native Room credential ID was reused with different content')
        this.credential = { id: request.credentialId, token: request.token,
            nativeSessionKey: request.nativeSessionKey,
            providerStoreFingerprint: request.providerStoreFingerprint }
        return { hapiSessionId: this.hapiSessionId, credentialId: request.credentialId,
            runnerGeneration: this.binding.runnerGeneration }
    }

    private exactProvider(metadata: NativeMetadata, id: string, store: string): boolean {
        return this.binding.provider === 'pi'
            ? metadata.piSessionId === id && metadata.piStoreFingerprint === store && metadata.piNativeIdentitySource === 'rpc-get-state'
            : this.binding.provider === 'agy'
            ? metadata.agySessionId === id && metadata.agyStoreFingerprint === store &&
                metadata.agyNativeIdentitySource === 'acp-session'
            : this.binding.provider === 'claude'
            ? metadata.claudeSessionId === id && metadata.claudeStoreFingerprint === store &&
                metadata.claudeNativeIdentitySource === 'sdk-session-start'
            : metadata.codexSessionId === id && metadata.codexStoreFingerprint === store &&
                metadata.capabilities?.concurrentClients === true
    }

    currentCredential(): string | null {
        return this.credential && this.canReceive(this.credential.id) ? this.credential.token : null
    }

    readIdentity(): { token: string; nativeSessionKey: string; provider: 'claude' | 'codex' | 'pi' | 'agy' } | null {
        const token = this.currentCredential()
        return token && this.credential ? { token, nativeSessionKey: this.credential.nativeSessionKey, provider: this.binding.provider } : null
    }

    canReceive(credentialId: string | undefined): boolean {
        if (!credentialId || this.credential?.id !== credentialId) return false
        const metadata = this.metadata()
        return metadata?.startedBy === 'runner' && metadata.machineId === this.binding.machineId &&
            this.exactProvider(metadata, this.credential.nativeSessionKey, this.credential.providerStoreFingerprint)
    }

    inspect(raw: unknown): { hapiSessionId: string; credentialId: string; runnerGeneration: string } {
        const request = RoomNativeEnrollmentInspectionRequestSchema.parse(raw)
        for (const key of Object.keys(this.binding) as Array<keyof RoomNativeTaskProcessBinding>) {
            if (key === 'resume' ? JSON.stringify(request.binding.resume ?? null) !== JSON.stringify(this.binding.resume ?? null)
                : request.binding[key] !== this.binding[key])
                throw new Error('Native Room launch identity changed')
        }
        if (request.hapiSessionId !== this.hapiSessionId ||
            this.credential?.id !== request.credentialId || !this.credential.token)
            throw new Error('Native Room credential is not live in this HAPI process')
        const metadata = this.metadata()
        if (metadata?.startedBy !== 'runner' || metadata.machineId !== this.binding.machineId ||
            !this.exactProvider(metadata, request.nativeSessionKey, request.providerStoreFingerprint))
            throw new Error('Native Room provider binding is not exact')
        return { hapiSessionId: this.hapiSessionId, credentialId: this.credential.id,
            runnerGeneration: this.binding.runnerGeneration }
    }
}
