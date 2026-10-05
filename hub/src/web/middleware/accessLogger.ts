import type { MiddlewareHandler } from 'hono'

const REDACTED = '[redacted]'

function isCredentialName(name: string): boolean {
    const normalized = name.normalize('NFKC').toLowerCase().replace(/[^a-z0-9]/g, '')
    return normalized.endsWith('token') || normalized.endsWith('jwt')
        || normalized === 'tokenvalue' || normalized === 'authorization'
        || normalized === 'auth' || normalized === 'bearer'
        || normalized === 'apikey' || normalized === 'clientsecret'
}

function isJwt(value: string): boolean {
    const parts = value.split('.')
    if (parts.length !== 3 || parts.some(part => !/^[A-Za-z0-9_-]+$/.test(part))) return false
    try {
        const header = JSON.parse(Buffer.from(parts[0]!, 'base64url').toString('utf8')) as unknown
        const payload = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as unknown
        return typeof header === 'object' && header !== null && 'alg' in header
            && typeof payload === 'object' && payload !== null
    } catch {
        return false
    }
}

function containsCredential(value: string): boolean {
    if (/^Bearer\s+/i.test(value) || isJwt(value)) return true
    // A URL passed as a query value can itself carry a token. Redact the whole
    // outer value rather than serializing a nested URL with its secret intact.
    try {
        const nested = new URL(value)
        return [...nested.searchParams].some(([name, nestedValue]) =>
            isCredentialName(name) || /^Bearer\s+/i.test(nestedValue) || isJwt(nestedValue))
    } catch {
        return false
    }
}

/** Parse URL/query structure while preserving every non-credential query segment byte-for-byte.
 * This covers query credentials. Current Hub routes do not put JWTs in path segments;
 * adding such a route requires a separate path-redaction rule and regression test.
 */
export function redactAccessLogTarget(rawUrl: string): string {
    try {
        const url = new URL(rawUrl, 'http://local.invalid')
        const query = url.search.slice(1)
        if (!query) return url.pathname
        const safeQuery = query.split('&').map(segment => {
            if (!segment) return segment
            const name = new URLSearchParams(segment).keys().next().value ?? ''
            const value = new URLSearchParams(segment).get(name) ?? ''
            if (!isCredentialName(name) && !containsCredential(value)) return segment
            const rawName = segment.split('=', 1)[0] ?? ''
            return `${rawName}=${REDACTED}`
        }).join('&')
        return `${url.pathname}?${safeQuery}`
    } catch {
        // Never fall back to logging an unparsed URL: it may contain a bearer.
        return '[invalid-request-target]'
    }
}

/** Hono's default logger prints c.req.url verbatim, including SSE ?token=. */
export function createSafeAccessLogger(write: (line: string) => void = line => console.log(line)): MiddlewareHandler {
    return async (c, next) => {
        const method = c.req.method
        const target = redactAccessLogTarget(c.req.url)
        const startedAt = Date.now()
        write(`<-- ${method} ${target}`)
        let status = 500
        try {
            await next()
            status = c.res.status
        } finally {
            write(`--> ${method} ${target} ${status} ${Date.now() - startedAt}ms`)
        }
    }
}
