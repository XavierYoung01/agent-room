import { expect, test } from 'bun:test'
import { confirmedProcessRecord, matchesRecoveredWebhook } from './confirmedProcess'
test('fresh webhook persists the confirmed identity for restart, never an unproved PID', () => {
    expect(confirmedProcessRecord('new', 123, 'boot/start')).toEqual({
        requestedSessionId: 'new', confirmedSessionId: 'new', pid: 123, processStartMarker: 'boot/start' })
    expect(confirmedProcessRecord('new', 123, null)).toBeNull()
    expect(confirmedProcessRecord('confirmed', 123, null,
        { requestedSessionId: 'allocated', processStartMarker: 'saved' })).toMatchObject({
        requestedSessionId: 'allocated', confirmedSessionId: 'confirmed', processStartMarker: 'saved' })
})
test('restart webhooks reattach only the attested identity and process generation', () => {
    const record = { requestedSessionId: 'allocated', confirmedSessionId: 'confirmed', processStartMarker: 'boot/start' }
    expect(matchesRecoveredWebhook('confirmed', 'boot/start', record)).toBe(true)
    expect(matchesRecoveredWebhook('allocated', 'boot/start', record)).toBe(false)
    expect(matchesRecoveredWebhook('other', 'boot/start', record)).toBe(false)
    expect(matchesRecoveredWebhook('confirmed', null, record)).toBe(false)
    expect(matchesRecoveredWebhook('confirmed', 'reused/pid', record)).toBe(false)
    expect(matchesRecoveredWebhook('allocated', 'boot/start', { ...record, confirmedSessionId: undefined })).toBe(true)
})
