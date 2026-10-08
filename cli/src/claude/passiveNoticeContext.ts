import type { MessageQueue2, QueueReservation } from '@/utils/MessageQueue2';

/** SDK-only additionalContext: no user prompt and no independent native turn.
 * Persist uncertainty before exposing bytes; confirm only on the subsequent
 * bound model response, never on the hook's return or Hub queue acceptance. */
export class PassiveNoticeContext<T> {
    private held: QueueReservation<T>[] = [];
    private preparing = false;
    constructor(private queue: MessageQueue2<T>, private persist: (ids: string[]) => Promise<boolean>,
        private confirmed: (ids: string[]) => void) {}
    async context(): Promise<string | undefined> {
        if (this.preparing) return undefined; // Parallel PostToolUse hooks.
        this.preparing = true;
        const batch = this.queue.reservePassive();
        try {
            if (!batch.length) return undefined;
            for (const item of batch) this.queue.beginReservationDispatch(item);
            if (!await this.persist(batch.map(item => item.item.localId!))) {
                // The ACK might be lost. Hold locally too; no automatic retry.
                for (const item of batch) this.queue.markReservationIndeterminate(item);
                return undefined;
            }
            for (const item of batch) this.queue.markReservationIndeterminate(item);
            this.held.push(...batch);
            return batch.map(item => item.item.message).join('\n\n');
        } catch {
            for (const item of batch) this.queue.markReservationIndeterminate(item);
            return undefined;
        } finally { this.preparing = false; }
    }
    abandon(): void { this.held = []; }
    observe(sessionId: string | null, message: Record<string, unknown>): void {
        if (!sessionId || message.session_id !== sessionId || message.type !== 'assistant'
            || message.error || message.parent_tool_use_id || this.preparing) return;
        const ids = this.held.splice(0).filter(item => this.queue.commitReservation(item)).map(item => item.item.localId!);
        if (ids.length) this.confirmed(ids);
    }
}
