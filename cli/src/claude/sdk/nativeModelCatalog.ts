import type { Query } from '@anthropic-ai/claude-agent-sdk'
import { RoomClaudeModelsResultSchema } from '@hapi/protocol/roomAgentPolicy'

const queries = new Map<string, { query: Pick<Query, 'supportedModels'>; pending?: Promise<unknown> }>()

/** Bind only after SessionStart proves identity. Cleanup cannot erase a successor. */
export function bindNativeModelCatalog(id: string, query: Pick<Query, 'supportedModels'>): () => void {
    const entry = { query };
    queries.set(id, entry)
    return () => { if (queries.get(id) === entry) queries.delete(id) }
}

export async function listNativeClaudeModels(id: string) {
    const entry = queries.get(id)
    if (!entry) throw new Error('Native model catalog unavailable for this running Agent')
    // One native request in flight even if the HTTP caller times out.
    const pending = entry.pending ??= entry.query.supportedModels().finally(() => { entry.pending = undefined })
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
        const models = await Promise.race([pending, new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error('Native model catalog timed out')), 8000)
        })])
        if (queries.get(id) !== entry) throw new Error('Native model catalog binding changed')
        return RoomClaudeModelsResultSchema.parse({ success: true, source: 'provider-api', models })
    } finally { clearTimeout(timer) }
}
