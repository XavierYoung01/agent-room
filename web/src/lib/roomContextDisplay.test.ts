import { describe, expect, it } from 'vitest'
import { normalizeDecryptedMessage } from '@/chat/normalize'
import { reduceChatBlocks } from '@/chat/reducer'
import type { NormalizedMessage } from '@/chat/types'
import type { DecryptedMessage, Session } from '@/types/api'
import { latestRoomCompactBoundary, roomCompactionStatus, roomContextDisplay } from './roomContextDisplay'

const session = (context: unknown = null) => ({ metadata: { flavor: 'claude', claudeSessionId: 'native', nativeRoomContext: context } }) as Session
const normalize = (id: string, at: number, data: unknown) => normalizeDecryptedMessage({
    id, localId: null, createdAt: at, invokedAt: at,
    content: { role: 'agent', content: { type: 'output', data } }
} as DecryptedMessage)!
const assistant = (at: number, extra: Record<string, unknown> = {}) => normalize(`assistant-${at}`, at, {
    type: 'assistant', sessionId: 'native', uuid: `native-assistant-${at}`,
    message: { role: 'assistant', model: 'claude-opus-4-8', content: [{ type: 'text', text: 'Preserved response' }],
        usage: { input_tokens: 2, output_tokens: 2, cache_read_input_tokens: 825358, cache_creation_input_tokens: 1751, context_window: 1000000 } }, ...extra
})
const boundary = (metadata: Record<string, unknown> = { pre_tokens: 850231, post_tokens: 21307, trigger: 'manual' }, camel = false, nativeId = 'native') => normalize('boundary', 300, {
    type: 'system', subtype: 'compact_boundary', uuid: 'compact-uuid', session_id: nativeId,
    [camel ? 'compactMetadata' : 'compact_metadata']: metadata
})
const synthetic = (at = 200) => assistant(at, { message: { role: 'assistant', model: '<synthetic>',
    content: [{ type: 'text', text: "You've hit your 5-hour limit" }],
    usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, context_window: 1000000 } } })
const display = (messages: NormalizedMessage[], context?: unknown) => roomContextDisplay(session(context), messages, reduceChatBlocks(messages, null).latestUsage)

describe('Room context after compaction', () => {
    it('keeps the actual 429 body and billing usage while excluding its synthetic zero from context', () => {
        const messages = [assistant(100), synthetic()]
        expect(messages[1].usage?.input_tokens).toBe(0)
        expect(messages[1].content).toMatchObject([{ type: 'text', text: "You've hit your 5-hour limit" }])
        expect(display(messages)).toMatchObject({ contextSize: 827111, contextWindow: 1000000 })
    })
    it('uses actual SDK snake-case post_tokens as a labeled snapshot, without borrowing the old window', () => {
        const messages = [assistant(100), synthetic(), boundary()]
        expect(messages[2]).toMatchObject({ content: { type: 'compact', preTokens: 850231, postTokens: 21307,
            nativeSessionId: 'native', nativeUuid: 'compact-uuid', trigger: 'manual' } })
        expect(display(messages)).toEqual({ contextSize: 21307, contextWindow: null, contextStatus: 'after-compaction' })
        expect(display([...messages, synthetic(400)])).toEqual(display(messages))
        expect(display([...messages, { id: 'new-input', localId: null, createdAt: 500, role: 'user',
            content: { type: 'text', text: 'continue' }, isSidechain: false }])).toEqual(display(messages))
    })
    it('shows pending after a boundary without trustworthy post-count and ignores stale native metadata', () => {
        const messages = [assistant(100), synthetic(), boundary({ pre_tokens: 850231 })]
        const stale = { nativeSessionId: 'native', usedTokens: 827111, windowTokens: 1000000,
            source: 'claude-sdk', measurementId: 'old', observedAt: 250 }
        expect(display(messages, stale)).toEqual({ contextWindow: null, contextStatus: 'pending' })
    })
    it('retains the known compaction fence while older pagination evicts the latest boundary from its bounded window', () => {
        const remembered = latestRoomCompactBoundary(session(), [assistant(100), synthetic(), boundary()])
        const olderWindow = [assistant(50), assistant(100)]
        expect(latestRoomCompactBoundary(session(), olderWindow, remembered)).toBe(remembered)
        expect(roomContextDisplay(session(), olderWindow, reduceChatBlocks(olderWindow, null).latestUsage, remembered))
            .toEqual({ contextSize: 21307, contextWindow: null, contextStatus: 'after-compaction' })
        expect(latestRoomCompactBoundary(session(), olderWindow)).toBeNull()
    })
    it('accepts legacy camel-case metadata, then a normal current measurement supersedes the snapshot', () => {
        const messages = [boundary({ preTokens: 850231, postTokens: 21307, trigger: 'manual' }, true)]
        expect(display(messages)).toMatchObject({ contextSize: 21307, contextStatus: 'after-compaction' })
        expect(display([...messages, assistant(400)])).toMatchObject({ contextSize: 827111, contextWindow: 1000000 })
        const native = { nativeSessionId: 'native', usedTokens: 22000, windowTokens: 1000000,
            source: 'claude-sdk', measurementId: 'live', observedAt: 400 }
        expect(display(messages, native)).toEqual({ contextSize: 22000, contextWindow: 1000000 })
        expect(display(messages, { ...native, observedAt: 299, measurementId: 'compact-uuid' }))
            .toEqual({ contextSize: 22000, contextWindow: 1000000, contextStatus: 'after-compaction' })
    })
    it('rejects child/foreign compaction, malformed post-counts, and explicit API-error usage', () => {
        expect(display([boundary({}, false, 'foreign')])).toEqual({ contextWindow: null, contextStatus: 'pending' })
        for (const post_tokens of [0, -1, NaN, Infinity])
            expect(display([boundary({ post_tokens })])).toEqual({ contextWindow: null, contextStatus: 'pending' })
        const error = assistant(400, { isApiErrorMessage: true })
        expect(display([boundary(), error])).toMatchObject({ contextSize: 21307, contextStatus: 'after-compaction' })
        const child = boundary(); child.isSidechain = true
        expect(display([child])).toEqual({ contextWindow: null, contextStatus: 'pending' })
    })
})

it('waits on a turn above the threshold and requires a matching receipt to show Compacted', () => {
    const now = 20_000
    const active = { ...session({ nativeSessionId:'native', usedTokens:95, windowTokens:100,
        source:'claude-sdk', measurementId:'high', observedAt:now }), active:true, thinking:true }
    const policy = {mode:'automatic', triggerPercent:80, reserveTokens:1} as const
    expect(roomCompactionStatus(active,policy,[],now)?.label).toBe('Waiting for current turn to finish')
    const request = {id:'message',localId:'compact',createdAt:now,
        content:{role:'user',content:{type:'text',text:'/compact'},meta:{nativeRoomMaintenance:'auto-compact'}}} as DecryptedMessage
    expect(roomCompactionStatus(active,policy,[request],now)?.label).toBe('Auto-compacting…')
    active.metadata!.nativeRoomCompaction={localId:'other',nativeSessionId:'native',state:'completed',observedAt:now}
    expect(roomCompactionStatus(active,policy,[request],now)?.label).toBe('Auto-compacting…')
    active.metadata!.nativeRoomCompaction.localId='compact'
    expect(roomCompactionStatus(active,policy,[request],now)).toEqual({label:'Compacted',hideBoundarySince:now})
})
