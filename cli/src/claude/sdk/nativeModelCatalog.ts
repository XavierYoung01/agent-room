import type { Query } from '@anthropic-ai/claude-agent-sdk'
import { RoomClaudeModelsResultSchema } from '@hapi/protocol/roomAgentPolicy'

type NativeCatalogQuery = Pick<Query, 'supportedModels'> & {
    // The SDK exposes this control transport at runtime; it has no public listModels
    // helper yet. Keep the optional guard for older SDKs and never reinitialize:
    // reinitialization can cancel pending permission hooks.
    request?: (request: { subtype: 'list_models' }) => Promise<{ response?: { models?: unknown } }>
}
type Catalog = { models: unknown; freshness: 'live' | 'startup'; observedAt?: number }
const queries = new Map<string, { query: NativeCatalogQuery; pending?: Promise<Catalog> }>()

async function readCatalog(query: NativeCatalogQuery): Promise<Catalog> {
    if (typeof query.request === 'function') {
        try {
            const result = await query.request({ subtype: 'list_models' })
            return { models: result.response?.models, freshness: 'live', observedAt: Date.now() }
        } catch (error) {
            // A proven old-protocol rejection can use its initialization snapshot.
            // Timeouts, malformed responses and other failures remain unavailable.
            if (!(error instanceof Error) || !/unknown|unsupported|unrecognized/i.test(error.message)
                || !/list_models|control request/i.test(error.message)) throw error
        }
    }
    return { models: await query.supportedModels(), freshness: 'startup' }
}

/** Bind only after SessionStart proves identity. Cleanup cannot erase a successor. */
export function bindNativeModelCatalog(id: string, query: NativeCatalogQuery): () => void {
    const entry = { query };
    queries.set(id, entry)
    return () => { if (queries.get(id) === entry) queries.delete(id) }
}

export async function listNativeClaudeModels(id: string) {
    const entry = queries.get(id)
    if (!entry) throw new Error('Native model catalog unavailable for this running Agent')
    // One native request in flight even if the HTTP caller times out.
    const pending = entry.pending ??= readCatalog(entry.query).finally(() => { entry.pending = undefined })
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
        const catalog = await Promise.race([pending, new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error('Native model catalog timed out')), 8000)
        })])
        if (queries.get(id) !== entry) throw new Error('Native model catalog binding changed')
        return RoomClaudeModelsResultSchema.parse({ success: true, source: 'provider-api', ...catalog })
    } finally { clearTimeout(timer) }
}
