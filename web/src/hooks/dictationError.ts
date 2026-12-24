import { ApiError } from '@/api/client'

export function dictationErrorMessage(error: unknown, fallback: string): string {
    if (error instanceof ApiError && error.code === 'voice_provider_auth')
        return 'The voice API key was rejected. Update it in Settings > Voice.'
    return error instanceof Error ? error.message : fallback
}
