import { describe, expect, it, vi } from 'vitest';
import { confirmPiRoomStartup } from './roomStartup';
import type { Metadata } from '@/api/types';

const confirmed = { piSessionId: '01a1676e-582e-73fd-b7a5-0c2c837e4fa7', piStoreFingerprint: 'a'.repeat(64) } as Metadata;
const profile = { fingerprint: 'a'.repeat(64), connection: { model: 'qwen3.8-27b' } };
const session = { currentProvider: 'agent-room', currentModel: 'qwen3.8-27b' };
describe('Pi Room startup metadata acknowledgement', () => {
    it('waits for the delayed Hub acknowledgement before reading the identity', async () => {
        let metadata: Metadata | null = null;
        let ack!: () => void;
        const client = { getMetadata: vi.fn(() => metadata), flushMetadata: () => new Promise<boolean>(resolve => {
            ack = () => { metadata = confirmed; resolve(true); };
        }) };
        const ready = confirmPiRoomStartup(client, session, profile);
        await Promise.resolve();
        expect(client.getMetadata).not.toHaveBeenCalled();
        ack();
        expect(await ready).toBe(confirmed);
    });
    it('does not accept a timed out acknowledgement or mismatched identity/model', async () => {
        await expect(confirmPiRoomStartup({ flushMetadata: async () => false, getMetadata: () => confirmed }, session, profile)).rejects.toThrow('acknowledged');
        for (const metadata of [null, { ...confirmed, piStoreFingerprint: 'b'.repeat(64) }, { ...confirmed, piSessionId: 'not-a-session' }]) {
            await expect(confirmPiRoomStartup({ flushMetadata: async () => true, getMetadata: () => metadata }, session, profile)).rejects.toThrow('did not confirm');
        }
        await expect(confirmPiRoomStartup({ flushMetadata: async () => true, getMetadata: () => confirmed }, { ...session, currentModel: 'other' }, profile)).rejects.toThrow('did not confirm');
    });
});
