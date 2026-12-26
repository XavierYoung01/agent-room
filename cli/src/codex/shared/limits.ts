/** One JSON-RPC message between HAPI and Codex. A long thread once produced a 153 MB `thread/resume`
 *  reply against the former 64 MB limit, which closed the socket and failed every resume (T-208). */
export const CODEX_MAX_MESSAGE_BYTES = 1024 * 1024 * 1024;

/** Resume without the turn list: history is read afterwards (`SharedCodexRoot.readThread`, paged when Codex pages it). */
export function withoutTurns(params: Record<string, unknown>): Record<string, unknown> {
    return { ...params, excludeTurns: true };
}

/**
 * `thread/resume` without the turn list, which Codex only accepts for a thread whose saved history is paged. A thread that
 * has no turn yet (just created, or created and stopped before its first message) has an empty legacy rollout, and Codex
 * rejects the flag for it by name. That rejection changes nothing, so the same resume is sent once more in full: the
 * reply for such a thread is small. Any other error is the caller's.
 */
export async function resumeThread<T>(request: (params: Record<string, unknown>) => Promise<T>, params: Record<string, unknown>): Promise<T> {
    try { return await request(withoutTurns(params)); }
    catch (error) {
        if (!(error instanceof Error) || !error.message.includes('invalid paginated history lineage')) throw error;
        return await request(params);
    }
}

/** Keeps the historical prefix (callers and logs match on it) and adds why the socket closed. */
export function sharedCodexCloseMessage(code?: number, reason?: string): string {
    const detail = [code === 1009 ? 'message too large' : undefined, code ? `code ${code}` : undefined, reason || undefined].filter(Boolean).join(', ');
    return detail ? `Shared Codex connection closed (${detail})` : 'Shared Codex connection closed';
}
