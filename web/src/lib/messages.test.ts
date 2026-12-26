import { describe, expect, it } from 'vitest'
import type { DecryptedMessage } from '@/types/api'
import { mergeMessages, isPassiveRoomNotice, roomNoticeState } from '@/lib/messages'

function userMessage(partial: Partial<DecryptedMessage> & { id: string }): DecryptedMessage {
    return {
        id: partial.id,
        localId: partial.localId ?? partial.id,
        seq: partial.seq ?? 1,
        createdAt: partial.createdAt ?? 1_000,
        invokedAt: partial.invokedAt ?? null,
        status: partial.status,
        steered: partial.steered,
        deliveryState: partial.deliveryState,
        queueDismissed: partial.queueDismissed,
        content: { role: 'user', content: [{ type: 'text', text: 'hi' }] },
    }
}

describe('mergeMessages', () => {
    it('preserves invokedAt when a stale snapshot omits the ack timestamp', () => {
        const invokedAt = 2_000
        const existing = [userMessage({ id: 'server-1', localId: 'local-1', invokedAt })]
        const incoming = [userMessage({ id: 'server-1', localId: 'local-1', invokedAt: null })]

        const merged = mergeMessages(existing, incoming)
        expect(merged).toHaveLength(1)
        expect(merged[0]?.invokedAt).toBe(invokedAt)
    })

    it('does not inherit optimistic "queued" onto an already-invoked server echo (steered message)', () => {
        const optimistic = userMessage({ id: 'local-1', localId: 'local-1', invokedAt: null, status: 'queued' })
        const serverInvoked = userMessage({ id: 'server-1', localId: 'local-1', invokedAt: 2_000 })

        const merged = mergeMessages([optimistic], [serverInvoked])
        expect(merged).toHaveLength(1)
        expect(merged[0]?.invokedAt).toBe(2_000)
        expect(merged[0]?.status).not.toBe('queued')
    })

    it('keeps "queued" while the message is not yet invoked (normal queue mode)', () => {
        const optimistic = userMessage({ id: 'local-2', localId: 'local-2', invokedAt: null, status: 'queued' })
        const serverPending = userMessage({ id: 'server-2', localId: 'local-2', invokedAt: null })

        const merged = mergeMessages([optimistic], [serverPending])
        expect(merged).toHaveLength(1)
        expect(merged[0]?.status).toBe('queued')
    })

    it('carries the live "steered" marker from the optimistic row onto the server echo', () => {
        const optimisticSteered = userMessage({ id: 'local-s', localId: 'local-s', invokedAt: 4_000, status: 'sent', steered: true })
        const serverEcho = userMessage({ id: 'server-s', localId: 'local-s', invokedAt: 4_000 })

        const merged = mergeMessages([optimisticSteered], [serverEcho])
        expect(merged).toHaveLength(1)
        expect(merged[0]?.steered).toBe(true)
    })

    it('preserves "steered" across a refetch that omits it', () => {
        const existing = [userMessage({ id: 'server-s2', localId: 'local-s2', invokedAt: 5_000, steered: true })]
        const incoming = [userMessage({ id: 'server-s2', localId: 'local-s2', invokedAt: 5_000 })]

        const merged = mergeMessages(existing, incoming)
        expect(merged).toHaveLength(1)
        expect(merged[0]?.steered).toBe(true)
    })

    it('preserves queueDismissed across a refetch of an indeterminate row (#1839)', () => {
        const existing = [userMessage({
            id: 'server-d',
            localId: 'local-d',
            invokedAt: null,
            deliveryState: 'indeterminate',
            queueDismissed: true,
        })]
        const incoming = [userMessage({
            id: 'server-d',
            localId: 'local-d',
            invokedAt: null,
            deliveryState: 'indeterminate',
        })]

        const merged = mergeMessages(existing, incoming)
        expect(merged).toHaveLength(1)
        expect(merged[0]?.queueDismissed).toBe(true)
    })

    it('normalizes a stuck queued status on an invoked message', () => {
        const inconsistent = userMessage({ id: 'server-3', localId: 'local-3', invokedAt: 3_000, status: 'queued' })

        const merged = mergeMessages([inconsistent], [])
        expect(merged).toHaveLength(1)
        expect(merged[0]?.status).not.toBe('queued')
    })
})

it('keeps passive context visible while separating waiting, unknown and native consumption', () => {
    const content = { role: 'user', content: { type: 'text', text: 'notice' }, meta: {nativeRoomNotice:true} };
    const message = {...userMessage({id:'notice'}),content};
    expect(isPassiveRoomNotice(message)).toBe(true);
    expect(isPassiveRoomNotice(userMessage({id:'action'}))).toBe(false);
    expect(roomNoticeState(content.meta,null)).toBe('waiting');
    expect(roomNoticeState({...content.meta,nativeRoomNoticeUncertain:true},null)).toBe('unknown');
    expect(roomNoticeState(content.meta,100)).toBe('received');
});


describe('stable chronology and exact echo identity', () => {
    it('keeps a prompt before its reply when its native ACK arrives much later', () => {
        const prompt = userMessage({ id: 'prompt', seq: 1, createdAt: 100, invokedAt: null })
        const reply = { ...userMessage({ id: 'reply', seq: 2, createdAt: 200 }), content: { role: 'agent', content: { type: 'text', text: 'reply' } } }
        const before = mergeMessages([], [reply, prompt])
        const after = mergeMessages(before, [{ ...prompt, invokedAt: 10_000 }])
        expect(before.map(m => m.id)).toEqual(['prompt', 'reply'])
        expect(after.map(m => m.id)).toEqual(['prompt', 'reply'])
        expect(after[0].invokedAt).toBe(10_000)
    })

    it('never deletes an optimistic input because a different stored input is nearby', () => {
        const first = userMessage({ id: 'local-first', localId: 'local-first', createdAt: 100, status: 'sent' })
        const second = userMessage({ id: 'server-second', localId: 'local-second', createdAt: 101, invokedAt: 101 })
        expect(mergeMessages([first], [second]).map(m => m.id)).toEqual(['local-first', 'server-second'])
    })
})
