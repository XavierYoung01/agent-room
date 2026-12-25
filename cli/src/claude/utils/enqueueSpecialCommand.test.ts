import { describe, expect, it } from 'vitest'
import { MessageQueue2 } from '@/utils/MessageQueue2'
import { enqueueClaudeSpecialCommand } from './enqueueSpecialCommand'

describe('Claude command delivery intent', () => {
    it('prioritizes isolated compact without dropping pending prompts, passive context or a rejected steer', async () => {
        const queue = new MessageQueue2<string>(mode => mode)
        queue.pushPassive('Room notice', 'a', 'notice')
        queue.push('First owner input', 'a', 'first')
        queue.push('Second owner input', 'b', 'second')
        const steer = queue.takeByLocalId('second')!
        queue.beginReservationDispatch(steer)
        enqueueClaudeSpecialCommand(queue, 'compact', '/compact Keep paper decisions', 'a', 'compact')
        expect(queue.restoreReservation(steer)).toBe(true)
        expect(await queue.waitForMessagesAndGetAsString()).toMatchObject({
            message: '/compact Keep paper decisions', isolate: true, items: [{ localId: 'compact' }]
        })
        expect(await queue.waitForMessagesAndGetAsString()).toMatchObject({
            message: 'Room notice\nFirst owner input', items: [{ localId: 'notice' }, { localId: 'first' }]
        })
        expect(await queue.waitForMessagesAndGetAsString()).toMatchObject({
            message: 'Second owner input', items: [{ localId: 'second' }]
        })
        expect(queue.size()).toBe(0)
    })

    it('keeps an indeterminate steer outside automatic delivery after compact', async () => {
        const queue = new MessageQueue2<string>(mode => mode)
        queue.push('Unknown receipt', 'a', 'unknown')
        const steer = queue.takeByLocalId('unknown')!
        queue.beginReservationDispatch(steer)
        queue.markReservationIndeterminate(steer)
        enqueueClaudeSpecialCommand(queue, 'compact', '/compact', 'a', 'compact')
        expect((await queue.waitForMessagesAndGetAsString())?.message).toBe('/compact')
        expect(queue.size()).toBe(0)
        expect(queue.takeByLocalId('unknown')).toBe(steer)
    })

    it('retains explicit clear semantics, including cancelling a steer reservation', async () => {
        const queue = new MessageQueue2<string>(mode => mode)
        queue.push('First', 'a', 'first')
        queue.push('Second', 'a', 'second')
        const steer = queue.takeByLocalId('second')!
        enqueueClaudeSpecialCommand(queue, 'clear', '/clear', 'a', 'clear')
        expect(queue.restoreReservation(steer)).toBe(false)
        expect((await queue.waitForMessagesAndGetAsString())?.message).toBe('/clear')
        expect(queue.size()).toBe(0)
    })
})
