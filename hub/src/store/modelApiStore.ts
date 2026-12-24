import type { Database } from 'bun:sqlite'
import { randomUUID } from 'node:crypto'
import { ModelApiWriteSchema, type ModelApiWrite, type ModelApiPublic } from '@hapi/protocol/piConnection'

export const MODEL_APIS_SCHEMA = `CREATE TABLE IF NOT EXISTS model_apis (
    id TEXT PRIMARY KEY, namespace TEXT NOT NULL, owner_user_id INTEGER NOT NULL,
    name TEXT NOT NULL, base_url TEXT NOT NULL, api_key TEXT NOT NULL,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
); CREATE INDEX IF NOT EXISTS idx_model_apis_owner ON model_apis(namespace, owner_user_id);`

type Row = { id: string; name: string; base_url: string; api_key: string }
const publicEntry = (row: Row): ModelApiPublic => ({ id: row.id, name: row.name, baseUrl: row.base_url, keySaved: Boolean(row.api_key) })

export class ModelApiStore {
    constructor(private readonly db: Database) {}
    list(namespace: string, owner: number): ModelApiPublic[] {
        return (this.db.prepare('SELECT id,name,base_url,api_key FROM model_apis WHERE namespace=? AND owner_user_id=? ORDER BY created_at,id')
            .all(namespace, owner) as Row[]).map(publicEntry)
    }
    /** Internal only. Never return this object from an HTTP route. */
    connection(namespace: string, owner: number, id: string): { baseUrl: string; apiKey: string } | null {
        const row = this.db.prepare('SELECT base_url,api_key FROM model_apis WHERE namespace=? AND owner_user_id=? AND id=?')
            .get(namespace, owner, id) as Pick<Row, 'base_url' | 'api_key'> | undefined
        return row ? { baseUrl: row.base_url, apiKey: row.api_key } : null
    }
    save(namespace: string, owner: number, id: string | null, raw: ModelApiWrite): ModelApiPublic | null {
        const input = ModelApiWriteSchema.parse(raw)
        return this.db.transaction(() => {
            const previous = id ? this.connection(namespace, owner, id) : null
            if (id && !previous) return null
            const key = input.apiKey ?? previous?.apiKey ?? ''
            const entryId = id ?? randomUUID(), now = Date.now()
            if (id) this.db.prepare('UPDATE model_apis SET name=?,base_url=?,api_key=?,updated_at=? WHERE namespace=? AND owner_user_id=? AND id=?')
                .run(input.name, input.baseUrl, key, now, namespace, owner, id)
            else this.db.prepare('INSERT INTO model_apis VALUES (?,?,?,?,?,?,?,?)')
                .run(entryId, namespace, owner, input.name, input.baseUrl, key, now, now)
            return { id: entryId, name: input.name, baseUrl: input.baseUrl, keySaved: Boolean(key) }
        })()
    }
    remove(namespace: string, owner: number, id: string): boolean {
        return this.db.prepare('DELETE FROM model_apis WHERE namespace=? AND owner_user_id=? AND id=?').run(namespace, owner, id).changes > 0
    }
}
