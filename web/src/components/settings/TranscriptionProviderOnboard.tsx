import { useCallback, useEffect, useState } from 'react'
import { ApiError, type ApiClient, type TranscriptionCredentialStatus, type TranscriptionCredentialsUpdate } from '@/api/client'
import { useTranslation } from '@/lib/use-translation'
import { useRoomText } from '@/lib/room-ui'
import { ChoiceSelect } from '@/components/ui/choice-select'
import { Button } from '@/components/ui/button'
import { DICTATION_PROVIDER_PRESETS, dictationOnboardProviders, type DictationProviderPreset } from './transcriptionProviders'

type DictationProvider = DictationProviderPreset | 'deepgram' | 'openai-compatible'
type AssistantProvider = 'elevenlabs' | 'gemini-live' | 'qwen-realtime'
type CloudProvider = DictationProvider | AssistantProvider

const ASSISTANT_PROVIDERS: AssistantProvider[] = [
    'elevenlabs',
    'gemini-live',
    'qwen-realtime',
]

function providerLabel(provider: CloudProvider, t: (key: string) => string): string {
    switch (provider) {
        case 'openai':
            return 'OpenAI'
        case 'elevenlabs':
            return 'ElevenLabs'
        case 'groq':
            return 'Groq'
        case 'deepgram':
            return 'Deepgram'
        case 'openai-compatible':
            return 'OpenAI-compatible'
        case 'voice-studio':
            return t('settings.voice.credentials.voiceStudio')
        case 'gemini-live':
            return t('settings.voice.credentials.geminiLive')
        case 'qwen-realtime':
            return t('settings.voice.credentials.qwenRealtime')
    }
}

function statusForProvider(
    status: TranscriptionCredentialStatus | null,
    provider: CloudProvider
): { configured: boolean; hint: string | null; source: string; editable: boolean } | null {
    if (!status) return null
    if (provider === 'openai-compatible') {
        const compatible = status.openaiCompatible
        return {
            configured: compatible.configured,
            hint: compatible.apiKey.hint,
            source: compatible.source,
            editable: compatible.baseUrlEditable
                || compatible.modelEditable
                || compatible.apiKey.editable,
        }
    }
    if (provider === 'voice-studio') return {
        configured: status.voiceStudio.configured,
        hint: status.voiceStudio.apiKey.hint,
        source: status.voiceStudio.source,
        editable: status.voiceStudio.baseUrlEditable || status.voiceStudio.apiKey.editable,
    }
    if (provider === 'gemini-live') return status.voiceBackends.geminiLive
    if (provider === 'qwen-realtime') return status.voiceBackends.qwenRealtime
    if (provider === 'elevenlabs') return status.elevenlabs
    return status[provider]
}

function errorMessage(err: unknown, fallback: string): string {
    if (err instanceof ApiError && err.body) {
        try {
            const parsed = JSON.parse(err.body) as { error?: unknown }
            if (typeof parsed.error === 'string' && parsed.error.trim()) return parsed.error
        } catch {
            // fall through
        }
    }
    return err instanceof Error ? err.message : fallback
}

export function TranscriptionProviderOnboard(props: {
    api: ApiClient
    mode: 'dictation' | 'assistant'
    initialProvider?: string | null
    onConfigured: (provider?: DictationProvider) => void
}) {
    const { t } = useTranslation()
    const rt = useRoomText()
    const [loading, setLoading] = useState(true)
    const [loadFailed, setLoadFailed] = useState(false)
    const [status, setStatus] = useState<TranscriptionCredentialStatus | null>(null)
    const [provider, setProvider] = useState<CloudProvider>(props.mode === 'assistant' ? ASSISTANT_PROVIDERS[0]! : DICTATION_PROVIDER_PRESETS[0]!)
    const [apiKey, setApiKey] = useState('')
    const [baseUrl, setBaseUrl] = useState('')
    const [model, setModel] = useState('')
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState<string | null>(null)
    const [message, setMessage] = useState<string | null>(null)

    const providers: CloudProvider[] = props.mode === 'assistant'
        ? ASSISTANT_PROVIDERS
        : dictationOnboardProviders(status?.deepgram.configured ?? false)

    useEffect(() => {
        setProvider(props.mode === 'assistant' ? ASSISTANT_PROVIDERS[0]! : dictationOnboardProviders(true).find(item => item === props.initialProvider) ?? DICTATION_PROVIDER_PRESETS[0]!)
        setApiKey('')
        setError(null)
        setMessage(null)
    }, [props.mode, props.initialProvider])

    // If the selected provider left the list (e.g. its credentials were cleared),
    // fall back to the mode-appropriate first option.
    useEffect(() => {
        if (!providers.some((option) => option === provider)) {
            setProvider(props.mode === 'assistant' ? ASSISTANT_PROVIDERS[0]! : DICTATION_PROVIDER_PRESETS[0]!)
        }
    }, [providers, provider, props.mode])

    const reload = useCallback(async () => {
        setLoading(true)
        setLoadFailed(false)
        try {
            const next = await props.api.fetchTranscriptionCredentials()
            setStatus(next)
        } catch {
            setLoadFailed(true)
        } finally { setLoading(false) }
    }, [props.api])

    useEffect(() => {
        void reload()
    }, [reload])

    useEffect(() => {
        if (provider === 'voice-studio') setBaseUrl(status?.voiceStudio.baseUrl ?? '')
        else if (provider === 'openai-compatible') {
            setBaseUrl(status?.openaiCompatible.baseUrl ?? '')
            setModel(status?.openaiCompatible.model ?? '')
        }
    }, [provider, status])

    const selected = statusForProvider(status, provider)
    const keyStatus = provider === 'openai-compatible' ? status?.openaiCompatible.apiKey
        : provider === 'voice-studio' ? status?.voiceStudio.apiKey : selected
    const compatible = status?.openaiCompatible
    const baseUrlEditable = provider === 'voice-studio'
        ? status?.voiceStudio.baseUrlEditable !== false
        : compatible?.baseUrlEditable !== false
    const modelEditable = compatible?.modelEditable !== false
    const apiKeyEditable = provider === 'openai-compatible'
        ? compatible?.apiKey.editable !== false
        : provider === 'voice-studio'
        ? status?.voiceStudio.apiKey.editable !== false
        : selected?.editable !== false

    const buildUpdate = (clear: boolean): TranscriptionCredentialsUpdate => {
        // Empty password/fields mean "leave unchanged" (undefined). Only Clear sends null.
        const value = clear ? null : (apiKey.trim() || undefined)
        if (provider === 'openai-compatible') {
            if (clear) {
                return {
                    openaiCompatible: {
                        baseUrl: baseUrlEditable ? null : undefined,
                        model: modelEditable ? null : undefined,
                        apiKey: apiKeyEditable ? null : undefined,
                    },
                }
            }
            return {
                openaiCompatible: {
                    baseUrl: baseUrlEditable ? (baseUrl.trim() || undefined) : undefined,
                    model: modelEditable ? (model.trim() || undefined) : undefined,
                    apiKey: apiKeyEditable ? value : undefined,
                },
            }
        }
        if (provider === 'voice-studio') return {
            voiceStudio: {
                baseUrl: baseUrlEditable ? (clear ? null : baseUrl.trim() || undefined) : undefined,
                apiKey: apiKeyEditable ? value : undefined,
            },
        }
        if (provider === 'gemini-live') return { geminiLive: value }
        if (provider === 'qwen-realtime') return { qwenRealtime: value }
        if (provider === 'elevenlabs') return { elevenlabs: value }
        if (provider === 'openai') return { openai: value }
        if (provider === 'deepgram') return { deepgram: value }
        return { groq: value }
    }

    const save = async () => {
        setBusy(true)
        setError(null)
        setMessage(null)
        try {
            const next = await props.api.updateTranscriptionCredentials(buildUpdate(false))
            setStatus(next)
            setApiKey('')
            setMessage(t('settings.voice.credentials.saved'))
            props.onConfigured(props.mode === 'dictation' ? provider as DictationProvider : undefined)
        } catch (err) {
            setError(errorMessage(err, t('settings.voice.credentials.saveFailed')))
        } finally {
            setBusy(false)
        }
    }

    const deleteKey = async () => {
        if (!keyStatus?.editable || !keyStatus.configured) return
        setBusy(true); setError(null); setMessage(null)
        try {
            const update: TranscriptionCredentialsUpdate = provider === 'openai-compatible'
                ? { openaiCompatible: { apiKey: null } }
                : provider === 'voice-studio' ? { voiceStudio: { apiKey: null } } : buildUpdate(true)
            setStatus(await props.api.updateTranscriptionCredentials(update))
            setApiKey('')
            setMessage(rt('Key deleted'))
            props.onConfigured()
        } catch (err) { setError(errorMessage(err, t('settings.voice.credentials.saveFailed'))) }
        finally { setBusy(false) }
    }

    return (
        <div className="space-y-3 px-3 py-3">
            <p className="text-sm text-[var(--app-hint)]">
                {props.mode === 'assistant'
                    ? t('settings.voice.credentials.assistantHint')
                    : t('settings.voice.credentials.hint')}
            </p>
            <label className="block space-y-1">
                <span className="text-sm font-medium text-[var(--app-fg)]">{t('settings.voice.credentials.provider')}</span>
                <ChoiceSelect label={t('settings.voice.credentials.provider')} value={provider}
                    onChange={value=>{setProvider(value as CloudProvider);setApiKey('');setError(null);setMessage(null)}}
                    options={providers.map(option=>({value:option,label:providerLabel(option,t)}))}/>

            </label>

            {provider === 'openai-compatible' || provider === 'voice-studio' ? (
                <>
                    <label className="block space-y-1">
                        <span className="text-sm font-medium text-[var(--app-fg)]">{t('settings.voice.credentials.baseUrl')}</span>
                        <input
                            type="url"
                            value={baseUrl}
                            onChange={(event) => setBaseUrl(event.target.value)}
                            placeholder={provider === 'voice-studio' ? 'https://voice.yjwspace.win' : 'http://127.0.0.1:8000/v1'}
                            disabled={busy || !baseUrlEditable}
                            className="w-full rounded-lg border border-[var(--app-border)] bg-[var(--app-bg)] px-2 py-1.5 text-sm text-[var(--app-fg)]"
                        />
                    </label>
                    {provider === 'openai-compatible' ? <label className="block space-y-1">
                        <span className="text-sm font-medium text-[var(--app-fg)]">{t('settings.voice.credentials.model')}</span>
                        <input
                            type="text"
                            value={model}
                            onChange={(event) => setModel(event.target.value)}
                            placeholder="whisper-large-v3"
                            disabled={busy || !modelEditable}
                            className="w-full rounded-lg border border-[var(--app-border)] bg-[var(--app-bg)] px-2 py-1.5 text-sm text-[var(--app-fg)]"
                        />
                    </label> : <p className="text-xs text-[var(--app-hint)]">{t('settings.voice.credentials.voiceStudioHint')}</p>}
                </>
            ) : null}

            <label className="block space-y-1">
                <span className="flex flex-wrap items-center justify-between gap-2 text-sm font-medium text-[var(--app-fg)]"><span>{t('settings.voice.credentials.apiKey')}</span><span role="status" className="text-xs font-normal text-[var(--app-hint)]">{loading ? rt('Loading…') : loadFailed ? rt('Key status unavailable') : keyStatus?.configured ? rt('Key saved') : rt('No key saved')}</span></span>
                <input
                    type="password"
                    autoComplete="off"
                    spellCheck={false}
                    value={apiKey}
                    onChange={(event) => setApiKey(event.target.value)}
                    placeholder={keyStatus?.configured ? t('settings.voice.credentials.apiKeyReplace') : t('settings.voice.credentials.apiKeyPlaceholder')}
                    disabled={busy || loading || loadFailed || !apiKeyEditable}
                    className="w-full rounded-lg border border-[var(--app-border)] bg-[var(--app-bg)] px-2 py-1.5 text-sm text-[var(--app-fg)]"
                />
            </label>

            {keyStatus?.configured && keyStatus.editable ? <div className="flex justify-end"><Button type="button" size="sm" variant="outline" disabled={busy || loading || loadFailed} onClick={() => void deleteKey()}>{rt('Delete key')}</Button></div> : null}

            {loadFailed ? <button type="button" className="ui-button" onClick={() => void reload()}>{rt('Retry')}</button> : null}

            {selected?.editable === false ? (
                <p className="text-xs text-[var(--app-hint)]">{t('settings.voice.credentials.envLocked')}</p>
            ) : null}

            {error ? <p className="text-xs text-red-500">{error}</p> : null}
            {message ? <p className="text-xs text-[var(--app-hint)]">{message}</p> : null}

            <div className="flex flex-wrap items-center justify-end gap-2">
                <Button type="button" size="sm" disabled={busy || loading || loadFailed || selected?.editable === false} onClick={() => void save()}>
                    {rt('Save')}
                </Button>

            </div>
        </div>
    )
}
