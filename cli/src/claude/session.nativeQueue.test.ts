import { describe, it, expect, vi } from 'vitest';
import { Session } from './session';
import { MessageQueue2 } from '@/utils/MessageQueue2';
import { RoomMessageReadTracker } from '@/rooms/messageReadTracker';
import type { EnhancedMode } from './loop';

describe('Claude queue consumption evidence', () => {
    for (const native of [true, false]) it(`keeps ${native ? 'native input unconsumed until provider echo' : 'legacy dequeue ACK behavior'}`, async () => {
        const consumed = vi.fn();
        const client = { updateMetadata() {}, keepAlive() {}, emitMessagesConsumed: consumed, rpcHandlerManager: { registerHandler() {} },
            nativeRoomEnrollment: native ? {} : null };
        const queue = new MessageQueue2<EnhancedMode>(mode => JSON.stringify(mode));
        const session = new Session({ api: {} as never, client: client as never, path: '/tmp',
            logPath: '/tmp/test.log', sessionId: 'native-id', mcpServers: {}, messageQueue: queue,
            onModeChange() {}, startedBy: 'runner', startingMode: 'remote', hookSettingsPath: '/tmp/hooks.json' });
        try {
            queue.push('task', { permissionMode: 'bypassPermissions' }, 'delivery');
            const input = await queue.waitForMessagesAndGetAsString(new AbortController().signal);
            expect(input?.items[0].localId).toBe('delivery');
            expect(consumed).toHaveBeenCalledTimes(native ? 0 : 1);
            if (native) {
                const reads = new RoomMessageReadTracker(() => ({ provider: 'claude', nativeSessionKey: 'native-id', token: 'private' }),
                    async (_token, evidence) => { if (evidence.deliveryIds) consumed(evidence.deliveryIds); });
                reads.notePrompt('task', ['delivery'], 'prompt-id');
                reads.observeClaude({ type: 'user', session_id: 'other', message: { content: 'task' } });
                expect(consumed).not.toHaveBeenCalled();
                reads.observeClaude({ type: 'user', session_id: 'native-id', uuid: 'prompt-id', message: { content: 'task' } });
                await reads.flush();
                expect(consumed).toHaveBeenCalledExactlyOnceWith(['delivery']);
            }
        } finally { session.stopKeepAlive(); }
    });
});
