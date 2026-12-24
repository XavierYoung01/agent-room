import { z } from 'zod'

export const PiConnectionPublicSchema = z.object({
    baseUrl: z.string().trim().max(2048).url().refine(value => {
        try {
            const url = new URL(value)
            return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash
        } catch { return false }
    }, 'Use an HTTP(S) API base URL without credentials or query parameters'),
    model: z.string().trim().min(1).max(256).refine(value => !/[\r\n\0]/.test(value)),
    contextWindow: z.number().int().min(4096).max(10_000_000),
    maxTokens: z.number().int().min(1).max(1_000_000)
}).strict()
export const PiConnectionSchema = PiConnectionPublicSchema.extend({
    apiKey: z.string().max(8192).refine(value => !/[\r\n\0]/.test(value))
}).strict().refine(value => value.maxTokens < value.contextWindow, 'Output limit must be smaller than context window')
export type PiConnection = z.infer<typeof PiConnectionSchema>
export type PiConnectionPublic = z.infer<typeof PiConnectionPublicSchema> & { keySaved: boolean }
export function publicPiConnection(value: PiConnection): PiConnectionPublic {
    const { apiKey, ...settings } = value
    return { ...settings, keySaved: Boolean(apiKey) }
}

export const ModelApiWriteSchema = z.object({
    name: z.string().trim().min(1).max(80).refine(value => !/[\r\n\0]/.test(value)),
    baseUrl: PiConnectionPublicSchema.shape.baseUrl,
    // Omitted on edit keeps the saved key; an explicit empty string removes it.
    apiKey: z.string().max(8192).refine(value => !/[\r\n\0]/.test(value)).optional(),
}).strict()
export type ModelApiWrite = z.infer<typeof ModelApiWriteSchema>
export type ModelApiPublic = { id: string; name: string; baseUrl: string; keySaved: boolean }
