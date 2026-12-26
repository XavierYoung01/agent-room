import { useState } from 'react'
import { PROTOCOL_VERSION } from '@hapi/protocol'
import { useTranslation } from '@/lib/use-translation'
import { SettingsPageContent, SettingsRow, SettingsSection } from '@/components/settings/SettingsPrimitives'
import { useAppContext } from '@/lib/app-context'

export default function SettingsAboutPage() {
    const { t } = useTranslation()
    const { user, logout } = useAppContext()
    const [signingOut, setSigningOut] = useState(false)
    const [signOutFailed, setSignOutFailed] = useState(false)
    const signOut = async () => {
        if (!logout || signingOut) return
        setSigningOut(true)
        setSignOutFailed(false)
        try {
            await logout()
        } catch {
            setSignOutFailed(true)
        } finally {
            setSigningOut(false)
        }
    }
    return (
        <SettingsPageContent description={t('settings.about.description')}>
            <SettingsSection>
                <SettingsRow label={t('settings.about.website')} trailing={
                    <a href="https://agentroom.yjwspace.win" target="_blank" rel="noopener noreferrer" className="text-[var(--app-link)] hover:underline">Agent Room</a>
                } />
                <SettingsRow label={t('settings.about.appVersion')} trailing={<span className="text-[var(--app-hint)]">{__APP_VERSION__}</span>} />
                <SettingsRow label={t('settings.about.protocolVersion')} trailing={<span className="text-[var(--app-hint)]">{PROTOCOL_VERSION}</span>} />
            </SettingsSection>
            {logout ? (
                <SettingsSection title={t('settings.account.title')}>
                    {user?.username ? <SettingsRow label={t('settings.account.signedInAs')} trailing={<span className="text-[var(--app-hint)]">{user.username}</span>} /> : null}
                    <button type="button" onClick={() => void signOut()} disabled={signingOut} className="w-full px-3 py-3 text-left text-sm font-medium text-red-500 transition-colors hover:bg-[var(--app-subtle-bg)] disabled:opacity-50">
                        {t('settings.account.signOut')}
                    </button>
                    {signOutFailed ? <p role="alert" className="px-3 pb-3 text-sm text-red-500">{t('settings.account.signOutFailed')}</p> : null}
                </SettingsSection>
            ) : null}
        </SettingsPageContent>
    )
}
