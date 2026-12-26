import { describe, expect, it } from 'bun:test'
import { ROOM_LAUNCH_REASONS, RoomLaunchReasonSchema, classifyLaunchFailure, describeLaunchReason } from './roomLaunchReason'

describe('launch failure reasons (D-084)', () => {
    const code = (message: string) => classifyLaunchFailure(message, 'spawn', 1).code
    it('recognises every failure seen in production, the specific cause before its symptom', () => {
        expect(code('Exact saved Claude session is unavailable in this workspace')).toBe('session_lost')
        expect(code('Exact saved Codex session is unavailable in this workspace')).toBe('session_lost')
        expect(code('This conversation is still in use; close its original client first')).toBe('session_in_use')
        expect(code('Could not verify whether this conversation is in use; retry the process check')).toBe('usage_unverified')
        expect(code('Selected native session store identity changed')).toBe('store_changed')
        expect(code('Native task workspace is no longer within Runner roots')).toBe('workspace_unavailable')
        expect(code('Session process exited before webhook for PID 5 (exit code 1). stderr: Error: Shared Codex connection closed (message too large, code 1009)')).toBe('provider_message_too_large')
        expect(code('Session process exited before webhook for PID 5 (exit code 1). stderr: Error: Shared Codex connection closed')).toBe('provider_connection_closed')
        expect(code('Session webhook timeout for PID 5')).toBe('start_timeout')
        expect(code('Session process exited before webhook for PID 5 (signal SIGSEGV)')).toBe('provider_exited')
        expect(code('something nobody has seen')).toBe('unknown')
    })
    it('keeps the table closed and every code described', () => {
        for (const key of Object.keys(ROOM_LAUNCH_REASONS)) expect(describeLaunchReason({ code: key as never }).text.length).toBeGreaterThan(10)
        expect(RoomLaunchReasonSchema.safeParse({ code: 'made_up', phase: 'spawn', message: '', at: 1 }).success).toBe(false)
        expect(describeLaunchReason({ code: 'session_lost' }).kind).toBe('permanent')
        expect(describeLaunchReason({ code: 'session_in_use' }).kind).toBe('transient')
    })
    it('bounds and flattens the stored text', () => {
        const reason = classifyLaunchFailure('a\n  b ' + 'x'.repeat(5000), 'preflight', 7)
        expect(reason.message.length).toBe(1200)
        expect(reason.message.startsWith('a b x')).toBe(true)
        expect(RoomLaunchReasonSchema.parse(reason)).toEqual(reason)
    })
})
