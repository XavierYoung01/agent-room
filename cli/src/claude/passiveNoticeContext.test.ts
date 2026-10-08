import { describe, expect, it, vi } from 'vitest';
import { MessageQueue2 } from '@/utils/MessageQueue2';
import { PassiveNoticeContext } from './passiveNoticeContext';
const assistant = { type: 'assistant', session_id: 'native', message: { content: [] } };
describe('Claude safe context point', () => {
    it('returns context without a user turn and confirms only the next bound model response', async () => {
        const queue = new MessageQueue2<string>(m => m), persist = vi.fn(async () => true), confirmed = vi.fn();
        const context = new PassiveNoticeContext(queue, persist, confirmed); queue.pushPassive('Room notice', 'm', 'n');
        expect(await context.context()).toBe('Room notice'); expect(persist).toHaveBeenCalledWith(['n']);
        expect(confirmed).not.toHaveBeenCalled(); expect(queue.wakeableSize()).toBe(0);
        for (const m of [{ ...assistant, session_id: 'other' }, { ...assistant, parent_tool_use_id: 'child' }, { ...assistant, error: true }, { type: 'result', session_id: 'native' }]) context.observe('native', m);
        expect(confirmed).not.toHaveBeenCalled(); context.observe('native', assistant); context.observe('native', assistant);
        expect(confirmed).toHaveBeenCalledExactlyOnceWith(['n']);
    });
    it('lost durable ACK does not emit context or permit automatic replay', async () => {
        const queue = new MessageQueue2<string>(m => m), confirmed = vi.fn(); queue.pushPassive('notice', 'm', 'n');
        const context = new PassiveNoticeContext(queue, async () => false, confirmed);
        expect(await context.context()).toBeUndefined(); context.observe('native', assistant);
        queue.push('action', 'm', 'a'); expect((await queue.waitForMessagesAndGetAsString())?.message).toBe('action');
        expect(confirmed).not.toHaveBeenCalled();
    });
    it('an aborted hook/query cannot be read by a later turn', async () => {
        const queue = new MessageQueue2<string>(m => m), confirmed = vi.fn(); queue.pushPassive('notice', 'm', 'n');
        const context = new PassiveNoticeContext(queue, async () => true, confirmed);
        await context.context(); context.abandon(); context.observe('native', assistant);
        expect(confirmed).not.toHaveBeenCalled(); queue.push('action', 'm', 'a');
        expect((await queue.waitForMessagesAndGetAsString())?.message).toBe('action');
    });
    it('parallel hooks cannot deliver the same notice twice', async () => {
        const queue = new MessageQueue2<string>(m => m); queue.pushPassive('notice', 'm', 'n');
        let release!: (ok: boolean) => void; const context = new PassiveNoticeContext(queue, () => new Promise(resolve => { release = resolve; }), vi.fn());
        const first = context.context(); expect(await context.context()).toBeUndefined(); release(true); expect(await first).toBe('notice');
    });
});
