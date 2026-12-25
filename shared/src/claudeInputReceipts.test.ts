import { describe, expect, it } from 'bun:test'
import { matchClaudeInputReceipts } from './claudeInputReceipts'
const native = 'native-session'
const user = (uuid = 'prompt', text = 'exact body', extra: Record<string, unknown> = {}) => ({
    type: 'user', uuid, session_id: native, parent_tool_use_id: null,
    message: { role: 'user', content: text }, ...extra
})
const candidate = { id: 'delivery', text: 'exact body', nativeUuid: 'prompt' }

describe('committed Claude input receipts', () => {
    it('matches an exact known client UUID and body independently of task completion', () => {
        expect(matchClaudeInputReceipts([user()], native, [candidate])).toEqual([{ id: 'delivery', nativeUuid: 'prompt' }])
        expect(matchClaudeInputReceipts([user('other')], native, [candidate])).toEqual([])
        expect(matchClaudeInputReceipts([user('prompt', 'different body')], native, [candidate])).toEqual([])
    })
    it('requires main-session committed user rows, never queued/attachment/API-request records', () => {
        for (const row of [user('prompt', 'exact body', { session_id: 'foreign' }),
            user('prompt', 'exact body', { parent_tool_use_id: 'child' }),
            user('prompt', 'exact body', { parent_tool_use_id: undefined }),
            user('prompt', 'exact body', { isSidechain: true }),
            user('prompt', 'exact body', { parent_agent_id: 'child-agent' }),
            user('prompt', 'exact body', { isMeta: true }),
            ...['assistant', 'attachment', 'queue-operation', 'api-request', 'command_lifecycle'].map(type => user('prompt', 'exact body', { type }))]) {
            expect(matchClaudeInputReceipts([row], native, [candidate])).toEqual([])
        }
    })
    it('allows unique exact Room bodies without a known UUID, rejecting repeated identical inputs', () => {
        const roomCandidate = { id: 'delivery', text: 'exact body' }
        expect(matchClaudeInputReceipts([user()], native, [roomCandidate])).toHaveLength(1)
        expect(matchClaudeInputReceipts([user(), user('another')], native, [roomCandidate])).toEqual([])
        expect(matchClaudeInputReceipts([user(), user('another')], native, [candidate])).toHaveLength(1)
    })
    it('rejects contradictory UUIDs and rich/non-text contents while allowing exact text blocks', () => {
        expect(matchClaudeInputReceipts([user(), user('prompt', 'changed')], native, [candidate])).toEqual([])
        const blocks = user('prompt', 'unused', { message: { role: 'user', content: [{ type: 'text', text: 'exact ' }, { type: 'text', text: 'body' }] } })
        expect(matchClaudeInputReceipts([blocks], native, [candidate])).toHaveLength(1)
        const image = user('prompt', 'unused', { message: { role: 'user', content: [{ type: 'text', text: 'exact body' }, { type: 'image' }] } })
        expect(matchClaudeInputReceipts([image], native, [candidate])).toEqual([])
        expect(matchClaudeInputReceipts([user('prompt', 'exact body\n')], native, [candidate])).toEqual([])
    })
})
