import { describe, expect, it } from 'vitest';
import { CODEX_MAX_MESSAGE_BYTES, resumeThread, sharedCodexCloseMessage, withoutTurns } from './limits';

describe('Codex message limits (T-208)', () => {
    it('resumes without the turn list and keeps every other parameter', () => {
        expect(withoutTurns({ threadId: 't', cwd: '/w', config: { a: 1 } })).toEqual({ threadId: 't', cwd: '/w', config: { a: 1 }, excludeTurns: true });
    });
    it('accepts the 153 MB reply that failed on 2026-12-24', () => {
        expect(CODEX_MAX_MESSAGE_BYTES).toBeGreaterThan(153_334_875 * 4);
    });
    it('resumes a thread with no turn yet, which Codex refuses to resume without turns (v190 failed every Codex creation on this)', async () => {
        const sent: Record<string, unknown>[] = [];
        const codex = async (params: Record<string, unknown>) => { sent.push(params);
            if (params.excludeTurns) throw new Error('invalid paginated history lineage for 01a2a767: missing source rollout');
            return { thread: { id: params.threadId } }; };
        expect(await resumeThread(codex, { threadId: 't', cwd: '/w' })).toEqual({ thread: { id: 't' } });
        expect(sent).toEqual([{ threadId: 't', cwd: '/w', excludeTurns: true }, { threadId: 't', cwd: '/w' }]);
    });
    it('sends one resume when Codex accepts it, and never repeats one that failed for another reason', async () => {
        let calls = 0;
        expect(await resumeThread(async p => { calls++; return p; }, { threadId: 't' })).toEqual({ threadId: 't', excludeTurns: true });
        expect(calls).toBe(1);
        for (const message of ['Shared Codex connection closed (code 1011)', 'session t is archived.', 'Request timed out']) {
            calls = 0;
            await expect(resumeThread(async () => { calls++; throw new Error(message); }, { threadId: 't' })).rejects.toThrow(message);
            expect(calls).toBe(1);
        }
    });
    it('says why the socket closed and keeps the prefix older code matches on', () => {
        expect(sharedCodexCloseMessage()).toBe('Shared Codex connection closed');
        expect(sharedCodexCloseMessage(1009, '')).toBe('Shared Codex connection closed (message too large, code 1009)');
        expect(sharedCodexCloseMessage(1011, 'Codex unavailable')).toBe('Shared Codex connection closed (code 1011, Codex unavailable)');
    });
});
