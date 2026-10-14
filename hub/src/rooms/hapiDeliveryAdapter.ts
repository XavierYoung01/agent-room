import { passiveNoticesEnabled } from './passiveNoticePolicy'
import type { SyncEngine } from '../sync/syncEngine'
import type { RoomStore } from './store'
import { RoomDeliveryDispatcher, type NativeDeliveryResult, type RoomDeliveryAdapter } from './dispatcher'
import { CLAUDE_AWAITING_NATIVE_TURN_REASON, type RoomDelivery } from '@hapi/protocol/rooms'
import type { TerminalControlLease } from './terminalControlLease'
import { verifiedRoomImagePath } from './roomImages'
import type { CodexNativeRoomChannel } from './codexNative'

export class HapiRoomDeliveryAdapter implements RoomDeliveryAdapter {
    constructor(private readonly store: RoomStore, private readonly getEngine: () => SyncEngine | null,
        private readonly sendTerminal?: (...args: any[]) => Promise<any>, private readonly control?: TerminalControlLease,
        private readonly onControlReleased?: () => void,
        private readonly managerWakeOnly?: {
            running: (machineId: string) => Promise<boolean>
            changed: (namespace: string, roomId: string) => void
        }, private readonly codex: CodexNativeRoomChannel | null = null) {}
    async send(delivery: RoomDelivery): Promise<NativeDeliveryResult> {
        const envelope = this.store.getDeliveryEnvelope(delivery.id)
        if (delivery.sessionId.startsWith('web-terminal:')) return {status:'deferred',reason:'Legacy session is unmanaged. Adopt a proven native session explicitly; no terminal fallback.',retryAfterMs:60_000}
        if (!this.store.nativeDeliveryBindingValid(delivery))
            return { status: 'deferred', reason: 'Native Room recipient identity changed; inspect before delivery',
                retryAfterMs: 5_000 }
        const engine = this.getEngine()
        if (!engine) return { status: 'deferred', reason: 'Runner is not connected', retryAfterMs: 5_000 }
        const session = engine.getSessionByNamespace(delivery.sessionId, envelope.namespace)
        if (!session) return { status: 'deferred', reason: 'Target HAPI session is unavailable in this namespace', retryAfterMs: 5_000 }
        if (envelope.notice && !passiveNoticesEnabled())
            return { status: 'deferred', reason: 'Passive context delivery is disabled; notice retained without replay', retryAfterMs: 60_000 }
        if (envelope.notice && session.metadata?.nativeRoomNoticeProtocolVersion !== 1)
            return { status: 'deferred', reason: 'Notice waits for a notice-capable session; legacy input must not wake the Agent', retryAfterMs: 60_000 }
        const nativeImageReferences = envelope.images.length ? '\nRoom images: ' + envelope.images.map(image => JSON.stringify({
            ...((session.metadata?.nativeRoomProtocolVersion === 2 || session.metadata?.nativeRoomProtocolVersion === 3) ? {} : {roomId:delivery.roomId}), imageId:image.id, sha256:image.sha256
        })).join(' ') : ''
        const inspection = this.store.nativeDeliveryInspection(delivery)
        if (!inspection && this.store.nativeDeliveryRequiresInspection(delivery))
            return { status: 'deferred', reason: 'Native Room process identity is unavailable', retryAfterMs: 5_000 }
        if (inspection) {
            try {
                const ack = await engine.inspectNativeRoomEnrollment(inspection)
                if (ack.hapiSessionId !== inspection.hapiSessionId ||
                    ack.credentialId !== inspection.credentialId ||
                    ack.runnerGeneration !== inspection.binding.runnerGeneration)
                    throw new Error('Native Room process attestation changed identity')
            } catch {
                return { status: 'deferred', reason: 'Native Room process credential is unproven; inspect before delivery',
                    retryAfterMs: 5_000 }
            }
            if (!this.store.nativeDeliveryBindingValid(delivery))
                return { status: 'deferred', reason: 'Native Room binding changed during process attestation',
                    retryAfterMs: 5_000 }
        }
        await engine.sendMessage(session.id, { text: envelope.text+nativeImageReferences, localId: delivery.id, sentFrom: 'webapp',
            deliveryMode: 'queue', ...(envelope.notice ? { nativeRoomNotice: true } : {}), ...(inspection ? { nativeRoomCredentialId: inspection.credentialId } : {}) })
        return { status: 'accepted', receipt: delivery.id, rosterVersion: envelope.rosterVersion }
    }
}

export class RoomDeliveryPump {
    private running: Promise<void> | null = null
    private dirty = false
    private timer: ReturnType<typeof setTimeout> | null = null
    constructor(private readonly dispatcher: RoomDeliveryDispatcher, private readonly store: RoomStore, private readonly onTransition: (delivery: RoomDelivery) => void = () => {}, private readonly terminalOnly = false) {}
    wake(): void {
        if (this.timer) { clearTimeout(this.timer); this.timer = null }
        if (this.running) { this.dirty = true; return }
        this.running = this.run().finally(() => {
            this.running = null
            if (this.dirty) { this.dirty = false; this.wake() }
        })
    }
    async waitForIdle(): Promise<void> { while (this.running) await this.running }
    private async run(): Promise<void> {
        while (true) {
            const delivery = await this.dispatcher.dispatchOne()
            if (!delivery) break
            this.onTransition(delivery)
        }
        const nextAt = this.store.nextEligibleDeliveryAt(this.terminalOnly)
        if (nextAt !== null) this.timer = setTimeout(() => { this.timer = null; this.wake() }, Math.max(1, nextAt - Date.now()))
    }
}
