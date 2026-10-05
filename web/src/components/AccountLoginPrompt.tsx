import { useCallback, useState } from 'react'
import { LanguageSwitcher } from '@/components/LanguageSwitcher'
import { Spinner } from '@/components/Spinner'
import { useTranslation } from '@/lib/use-translation'

type AccountLoginPromptProps = {
    onLogin: (username: string, password: string) => Promise<void>
    error?: string | null
}

function RoomMark() {
    return (
        <div className="relative mx-auto h-10 w-10" aria-hidden="true">
            <div className="absolute inset-0 rounded-lg bg-[var(--app-secondary-bg)]" />
            <svg viewBox="0 0 64 64" className="relative h-10 w-10 text-[var(--app-fg)]" fill="none">
                <path d="M20 22 32 15l12 7v18l-12 7-12-7V22Z" stroke="currentColor" strokeWidth="2.5" />
                <path d="m20 22 12 8 12-8M32 30v17" stroke="currentColor" strokeWidth="2" opacity=".7" />
                <circle cx="20" cy="22" r="3.5" fill="currentColor" />
                <circle cx="44" cy="22" r="3.5" fill="currentColor" />
                <circle cx="32" cy="47" r="3.5" fill="currentColor" />
            </svg>
        </div>
    )
}

export function AccountLoginPrompt({ onLogin, error: outerError }: AccountLoginPromptProps) {
    const { t } = useTranslation()
    const [username, setUsername] = useState('')
    const [password, setPassword] = useState('')
    const [isLoading, setIsLoading] = useState(false)
    const [error, setError] = useState<string | null>(null)

    const submit = useCallback(async (event: React.FormEvent) => {
        event.preventDefault()
        if (!username.trim() || !password) {
            setError(t('login.account.required'))
            return
        }
        setIsLoading(true)
        setError(null)
        try {
            await onLogin(username.trim(), password)
        } catch {
            // The auth hook supplies a deliberately generic error.
        } finally {
            setIsLoading(false)
        }
    }, [onLogin, password, t, username])

    const displayError = error || (outerError === 'account_rate_limited'
        ? t('login.account.rateLimited')
        : outerError === 'account_invalid'
            ? t('login.account.invalid')
            : outerError)
    return (
        <main className="relative flex h-full min-h-[100dvh] items-center justify-center overflow-y-auto bg-[var(--app-secondary-bg)] px-4 py-10 text-[var(--app-fg)]">
            <div className="absolute right-4 top-4 z-20 rounded-lg bg-[var(--app-bg)] p-1">
                <LanguageSwitcher />
            </div>

            <section className="ui-dialog relative z-10 w-full max-w-[400px] p-6">
                <RoomMark />
                <div className="mt-6 text-center">
                    <p className="text-xs font-medium text-[var(--app-hint)]">Agent Working Room</p>
                    <h1 className="ui-page-title mt-2">{t('login.account.title')}</h1>
                    <p className="mx-auto mt-2 max-w-xs text-sm leading-6 text-[var(--app-hint)]">{t('login.account.subtitle')}</p>
                </div>

                <form onSubmit={submit} className="ui-form mt-6 space-y-4">
                    <label className="block space-y-2">
                        <span className="text-sm font-medium text-[var(--app-fg)]">{t('login.account.username')}</span>
                        <input
                            autoFocus
                            name="username"
                            autoComplete="username"
                            value={username}
                            onChange={(event) => setUsername(event.target.value)}
                            disabled={isLoading}
                            className="ui-field"
                            placeholder={t('login.account.usernamePlaceholder')}
                        />
                    </label>
                    <label className="block space-y-2">
                        <span className="text-sm font-medium text-[var(--app-fg)]">{t('login.account.password')}</span>
                        <input
                            name="password"
                            type="password"
                            autoComplete="current-password"
                            value={password}
                            onChange={(event) => setPassword(event.target.value)}
                            disabled={isLoading}
                            className="ui-field"
                            placeholder={t('login.account.passwordPlaceholder')}
                        />
                    </label>

                    {displayError ? (
                        <div role="alert" className="rounded-lg border border-[var(--app-badge-error-border)] bg-[var(--app-badge-error-bg)] px-3 py-3 text-sm text-[var(--ui-danger)]">
                            {displayError}
                        </div>
                    ) : null}

                    <button
                        type="submit"
                        disabled={isLoading || !username.trim() || !password}
                        className="ui-button ui-button-primary w-full"
                    >
                        {isLoading ? <><Spinner size="sm" label={null} />{t('login.submitting')}</> : t('login.account.submit')}
                    </button>
                </form>

                <div className="mt-6 flex items-center justify-center gap-2 text-xs text-[var(--app-hint)]">
                    <span className="h-1.5 w-1.5 rounded-full bg-[var(--ui-success)]" />
                    <span>{t('login.account.secure')}</span>
                    <span aria-hidden="true">&middot;</span>
                    <a href="https://account.yjwspace.win" className="text-[var(--app-link)] hover:underline">{t('login.account.manage')}</a>
                </div>
            </section>
        </main>
    )
}
