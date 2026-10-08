import { describe, expect, it } from 'vitest';
import { MessageQueue2 } from './MessageQueue2';
const queue = () => new MessageQueue2<string>(mode => mode);

describe('passive Room context', () => {
    it('never resolves an idle waiter; a different-mode action supplies the turn settings and FIFO context', async () => {
        const q = queue(); const consumed: string[][] = []; q.onBatchConsumed = ids => consumed.push(ids); let resolved = false;
        const next = q.waitForMessagesAndGetAsString().then(batch => { resolved = true; return batch; });
        q.pushPassive('notice', 'old-mode', 'n'); await Promise.resolve();
        expect(resolved).toBe(false); expect(q.wakeableSize()).toBe(0);
        q.push('action', 'new-mode', 'a');
        expect(await next).toMatchObject({ message: 'notice\naction', mode: 'new-mode', items: [{ localId: 'n', passive: true }, { localId: 'a' }] });
        expect(consumed).toEqual([['a']]);
    });
    it('keeps commands isolated and leaves passive context for a real input', async () => {
        const q = queue(); q.pushPassive('notice', 'm', 'n'); q.pushIsolated('/compact', 'm', 'c');
        expect(await q.waitForMessagesAndGetAsString()).toMatchObject({ message: '/compact', isolate: true });
        expect(q.pendingLocalIds()).toEqual(['n']); q.push('action', 'm', 'a');
        expect((await q.waitForMessagesAndGetAsString())?.message).toBe('notice\naction');
    });
    it('bounds notice batches without starving the trigger and does not wake on restore', async () => {
        const q = queue(); for (let i = 0; i < 25; i++) q.pushPassive('n' + i, 'm', 'n' + i);
        q.push('action', 'm', 'a'); expect((await q.waitForMessagesAndGetAsString())?.items).toHaveLength(21);
        let resolved = false; const controller = new AbortController();
        const next = q.waitForMessagesAndGetAsString(controller.signal).then(() => { resolved = true; });
        const reserved = q.reservePassive(); for (const item of reserved) q.restoreReservation(item);
        await Promise.resolve(); expect(resolved).toBe(false); controller.abort(); await next;
    });
    it('deduplicates passive intake and holds uncertain reservations outside automatic drains', async () => {
        const q = queue(); q.pushPassive('notice', 'm', 'n'); q.pushPassive('notice', 'm', 'n');
        const [reserved] = q.reservePassive(); q.beginReservationDispatch(reserved); q.markReservationIndeterminate(reserved);
        q.pushPassive('notice', 'm', 'n'); q.push('action', 'm', 'a');
        expect((await q.waitForMessagesAndGetAsString())?.message).toBe('action');
    });
});
