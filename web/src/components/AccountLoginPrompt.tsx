import { useCallback, useState } from 'react'
import { Spinner } from '@/components/Spinner'
import { useTranslation } from '@/lib/use-translation'
import './shared-login.css'

type AccountLoginPromptProps = {
    onLogin: (username: string, password: string) => Promise<void>
    error?: string | null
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

    const displayError = error || (() => {
        switch (outerError) {
            case 'account_rate_limited': return t('login.account.rateLimited')
            case 'account_access_required': return t('login.account.accessRequired')
            case 'account_connection_failed': return t('login.account.connectionFailed')
            case 'account_invalid': return t('login.account.invalid')
            default: return outerError
        }
    })()
    const reconnect = outerError === 'account_access_required' || outerError === 'account_connection_failed'
    return (
        <main className="yjw-login" aria-labelledby="login-title">
            <section className="yjw-login-card">
                <div className="yjw-login-heading">
                    <img className="yjw-login-icon" src="/icon.svg?v=agent-mark-v4" alt="Agent Room" width="36" height="36" />
                    <h1 id="login-title">{t('login.account.title')}</h1>
                </div>
                <form onSubmit={submit} className="yjw-login-form">
                    <div className="yjw-login-field">
                        <label htmlFor="username">{t('login.account.username')}</label>
                        <input
                            id="username"
                            autoFocus
                            name="username"
                            autoComplete="username"
                            autoCapitalize="none"
                            spellCheck={false}
                            value={username}
                            onChange={(event) => setUsername(event.target.value)}
                            disabled={isLoading}
                            required
                        />
                    </div>
                    <div className="yjw-login-field">
                        <label htmlFor="password">{t('login.account.password')}</label>
                        <input
                            id="password"
                            name="password"
                            type="password"
                            autoComplete="current-password"
                            value={password}
                            onChange={(event) => setPassword(event.target.value)}
                            disabled={isLoading}
                            required
                        />
                    </div>
                    {displayError ? (
                        <div role="alert" className="yjw-login-error">
                            <p>{displayError}</p>
                            {reconnect ? <a className="mt-2 inline-block font-medium underline underline-offset-2" href={`/login?access_check=${Date.now()}`}>{t('login.account.reconnect')}</a> : null}
                        </div>
                    ) : null}
                    <button type="submit" disabled={isLoading} className="yjw-login-submit">
                        {isLoading ? <><Spinner size="sm" label={null} className="motion-reduce:animate-none" />{t('login.submitting')}</> : t('login.account.submit')}
                    </button>
                </form>
            </section>
        </main>
    )
}
