import type { AuthSource } from './useAuth'

// Agent Room is a same-origin website. Login method does not depend on a
// discovery request succeeding, URL tokens, Telegram data or old local tokens.
const ACCOUNT_AUTH_SOURCE: AuthSource = { type: 'accountSession' }

export function useAuthSource(): { authSource: AuthSource } {
    return { authSource: ACCOUNT_AUTH_SOURCE }
}
