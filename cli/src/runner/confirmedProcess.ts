export function confirmedProcessRecord(sessionId: string, pid: number, marker: string | null,
    prior?: { requestedSessionId: string; processStartMarker: string }) {
    const processStartMarker = prior?.processStartMarker ?? marker
    return processStartMarker ? { requestedSessionId: prior?.requestedSessionId ?? sessionId,
        confirmedSessionId: sessionId, pid, processStartMarker } : null
}

/** A recovered process may reconnect only as its already attested HAPI session. */
export function matchesRecoveredWebhook(sessionId: string, marker: string | null,
    record: { requestedSessionId: string; confirmedSessionId?: string; processStartMarker: string }) {
    return marker !== null && marker === record.processStartMarker
        && sessionId === (record.confirmedSessionId ?? record.requestedSessionId)
}
