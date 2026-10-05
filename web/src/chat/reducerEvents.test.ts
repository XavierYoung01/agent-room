import { describe, expect, it } from 'vitest'
import { dedupeAgentEvents, parseMessageAsEvent } from './reducerEvents'
import type { NormalizedMessage } from './types'

function makeAgentTextMessage(text: string): NormalizedMessage {
    return {
        role: 'agent',
        content: [{ type: 'text', text, uuid: 'u1', parentUUID: null }],
        id: 'msg-1',
        localId: null,
        createdAt: Date.now(),
        isSidechain: false,
    }
}

describe('parseMessageAsEvent — usage limit formats', () => {
    it('parses reached with limitType', () => {
        const msg = makeAgentTextMessage('Claude AI usage limit reached|1774278000|five_hour')
        expect(parseMessageAsEvent(msg)).toEqual({
            type: 'limit-reached',
            endsAt: 1774278000,
            limitType: 'five_hour',
        })
    })

    it('parses reached without limitType (backward compat)', () => {
        const msg = makeAgentTextMessage('Claude AI usage limit reached|1774278000')
        expect(parseMessageAsEvent(msg)).toEqual({
            type: 'limit-reached',
            endsAt: 1774278000,
            limitType: '',
        })
    })

    it('parses warning with five_hour type', () => {
        const msg = makeAgentTextMessage('Claude AI usage limit warning|1774278000|90|five_hour')
        expect(parseMessageAsEvent(msg)).toEqual({
            type: 'limit-warning',
            utilization: 0.9,
            endsAt: 1774278000,
            limitType: 'five_hour',
        })
    })

    it('parses warning with seven_day type', () => {
        const msg = makeAgentTextMessage('Claude AI usage limit warning|1774850400|85|seven_day')
        expect(parseMessageAsEvent(msg)).toEqual({
            type: 'limit-warning',
            utilization: 0.85,
            endsAt: 1774850400,
            limitType: 'seven_day',
        })
    })

    it('handles missing limitType', () => {
        const msg = makeAgentTextMessage('Claude AI usage limit warning|1774278000|100|')
        expect(parseMessageAsEvent(msg)).toEqual({
            type: 'limit-warning',
            utilization: 1,
            endsAt: 1774278000,
            limitType: '',
        })
    })

    it('returns null for non-limit text', () => {
        const msg = makeAgentTextMessage('Hello world')
        expect(parseMessageAsEvent(msg)).toBeNull()
    })

    it('returns null for sidechain messages', () => {
        const msg = makeAgentTextMessage('Claude AI usage limit reached|1774278000')
        msg.isSidechain = true
        expect(parseMessageAsEvent(msg)).toBeNull()
    })
})


it('folds repeated usage diagnostics across task output, retaining latest per window and real errors', () => {
    const warning = (id: string, endsAt: number, utilization: number, limitType='seven_day') => ({kind:'agent-event' as const,id,createdAt:1,event:{type:'limit-warning' as const,endsAt,utilization,limitType}})
    const text={kind:'agent-event' as const,id:'progress',createdAt:2,event:{type:'message' as const,message:'Research completed'}}
    const reached={kind:'agent-event' as const,id:'blocked',createdAt:3,event:{type:'limit-reached' as const,endsAt:100,limitType:'seven_day'}}
    const raw=[warning('first',100,.92),text,warning('second',100,.93),reached,warning('other-window',200,.85),warning('other-kind',100,.9,'five_hour'),warning('last',100,.95)]
    expect(dedupeAgentEvents(raw).map(b=>b.id)).toEqual(['progress','blocked','other-window','other-kind','last'])
    expect(raw).toHaveLength(7) // presentation never deletes audit inputs
})
