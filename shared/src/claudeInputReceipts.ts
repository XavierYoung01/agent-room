export type ClaudeInputReceiptCandidate = {
    id: string
    text: string
    nativeUuid?: string
}

export type ClaudeInputReceipt = { id: string; nativeUuid: string }

function object(value: unknown): Record<string, unknown> | null {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
        ? value as Record<string, unknown> : null
}

function textContent(value: unknown): string | null {
    if (typeof value === 'string') return value
    if (!Array.isArray(value) || value.length === 0) return null
    const texts: string[] = []
    for (const valueBlock of value) {
        const block = object(valueBlock)
        if (block?.type !== 'text' || typeof block.text !== 'string') return null
        texts.push(block.text)
    }
    return texts.join('')
}

/** Match only committed user inputs returned by the official Claude SDK's
 * getSessionMessages. Raw queue/attachment/API-request records are not input
 * to this contract. A receipt proves native context entry, never task success.
 * Callers must independently fence the provider store, HAPI binding and epoch. */
export function matchClaudeInputReceipts(
    history: readonly unknown[],
    nativeSessionKey: string,
    candidates: readonly ClaudeInputReceiptCandidate[]
): ClaudeInputReceipt[] {
    const byUuid = new Map<string, string>()
    const conflicted = new Set<string>()
    for (const value of history) {
        const row = object(value)
        if (row?.type !== 'user' || row.session_id !== nativeSessionKey || row.parent_tool_use_id !== null
            || row.isSidechain === true || row.isMeta === true || row.parent_agent_id != null || typeof row.uuid !== 'string' || !row.uuid) continue
        const message = object(row.message)
        if (message?.role !== 'user') continue
        const text = textContent(message.content)
        if (text === null || !text) continue
        const previous = byUuid.get(row.uuid)
        if (previous !== undefined && previous !== text) conflicted.add(row.uuid)
        else byUuid.set(row.uuid, text)
    }
    const receipts: ClaudeInputReceipt[] = []
    const seenIds = new Set<string>()
    for (const candidate of candidates) {
        if (!candidate.id || !candidate.text || seenIds.has(candidate.id)) continue
        seenIds.add(candidate.id)
        const matches = [...byUuid].filter(([uuid, text]) => !conflicted.has(uuid) && text === candidate.text
            && (candidate.nativeUuid === undefined || candidate.nativeUuid === uuid))
        if (matches.length === 1) receipts.push({ id: candidate.id, nativeUuid: matches[0][0] })
    }
    return receipts
}
