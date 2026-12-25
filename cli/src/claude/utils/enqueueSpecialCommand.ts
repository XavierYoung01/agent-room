import type { MessageQueue2 } from '@/utils/MessageQueue2'

/** Compact changes context, not delivery intent. Run it alone before pending
 * prompts; their order, IDs and any unresolved steer reservations stay intact. */
export function enqueueClaudeSpecialCommand<T>(queue: MessageQueue2<T>, command: 'compact' | 'clear',
    text: string, mode: T, localId?: string): void {
    if (command === 'compact') queue.unshiftIsolated(text, mode, localId)
    else queue.pushIsolateAndClear(text, mode, localId)
}
