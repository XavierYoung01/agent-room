import { DictationLevel } from '@/components/ChatInput/DictationLevel'
import { OrderedToolbarItems, ToolbarItemSlot, getComposerToolbarJustifyContent } from '@/components/ChatInput/ComposerToolbarItems'
export { getComposerToolbarJustifyContent } from '@/components/ChatInput/ComposerToolbarItems'
import { composerToolClass, composerSendClass } from '@/components/ChatInput/ChatComposerSurface'
import { ComposerPrimitive } from '@assistant-ui/react'
import type { ConversationStatus } from '@/realtime/types'
import { useTranslation } from '@/lib/use-translation'
import { ScheduleIcon } from '@/components/icons'
import { ScheduleTimePicker } from './ScheduleTimePicker'
import type { PendingSchedule } from './ScheduleTimePicker'
import { useRef, useState, type Ref } from 'react'
import { useComposerToolbarLayout, type ComposerToolbarItemId, type ComposerToolbarLayout } from '@/hooks/useComposerToolbarLayout'
import { useNarrowViewport } from '@/hooks/useNarrowViewport'
import type { ComposerSendIntent } from '@/lib/messageDelivery'

function ChevronIcon() {
    return <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"><path d="M2.5 3.75L5 6.25L7.5 3.75" /></svg>
}

function VoiceAssistantIcon() {
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
        >
            {/* 三条声波线，代表语音助手的输出 */}
            <path d="M12 6v12" />
            <path d="M8 9v6" />
            <path d="M16 9v6" />
            <path d="M4 11v2" />
            <path d="M20 11v2" />
        </svg>
    )
}

function SpeakerIcon(props: { muted?: boolean }) {
    if (props.muted) {
        // Speaker with X (muted)
        return (
            <svg
                xmlns="http://www.w3.org/2000/svg"
                width="18"
                height="18"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
            >
                <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" />
                <line x1="22" y1="9" x2="16" y2="15" />
                <line x1="16" y1="9" x2="22" y2="15" />
            </svg>
        )
    }

    // Speaker with sound waves
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
        >
            <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" />
            <path d="M15.54 8.46a5 5 0 0 1 0 7.07" />
            <path d="M19.07 4.93a10 10 0 0 1 0 14.14" />
        </svg>
    )
}

function SettingsIcon() {
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
        >
            <circle cx="12" cy="12" r="3" />
            <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z" />
        </svg>
    )
}

function SwitchToRemoteIcon() {
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
        >
            <rect x="5" y="2" width="14" height="20" rx="2" ry="2" />
            <line x1="12" y1="18" x2="12.01" y2="18" />
        </svg>
    )
}

function TerminalIcon() {
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
        >
            <rect x="3" y="4" width="18" height="16" rx="2" ry="2" />
            <polyline points="7 9 10 12 7 15" />
            <line x1="12" y1="15" x2="17" y2="15" />
        </svg>
    )
}

function AttachmentIcon() {
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
        >
            <path d="M21.44 11.05l-8.49 8.49a5.5 5.5 0 0 1-7.78-7.78l8.49-8.49a3.5 3.5 0 0 1 4.95 4.95l-8.49 8.49a1.5 1.5 0 0 1-2.12-2.12l7.78-7.78" />
        </svg>
    )
}

function ComposerExpandIcon(props: { expanded: boolean }) {
    return props.expanded ? (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
        >
            <path d="M8 3v5H3" />
            <path d="m3 3 5 5" />
            <path d="M16 3v5h5" />
            <path d="m21 3-5 5" />
            <path d="M8 21v-5H3" />
            <path d="m3 21 5-5" />
            <path d="M16 21v-5h5" />
            <path d="m21 21-5-5" />
        </svg>
    ) : (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
        >
            <path d="M8 3H3v5" />
            <path d="m3 3 5 5" />
            <path d="M16 3h5v5" />
            <path d="m21 3-5 5" />
            <path d="M8 21H3v-5" />
            <path d="m3 21 5-5" />
            <path d="M16 21h5v-5" />
            <path d="m21 21-5-5" />
        </svg>
    )
}

export function ComposerExpandButton(props: {
    expanded: boolean
    onToggle: () => void
}) {
    const { t } = useTranslation()
    const label = props.expanded ? t('composer.collapse') : t('composer.expand')

    return (
        <button
            type="button"
            aria-label={label}
            title={label}
            aria-pressed={props.expanded}
            className={`flex h-8 w-8 items-center justify-center rounded-full transition-colors ${
                props.expanded
                    ? 'bg-[var(--app-bg)] text-[var(--app-link)]'
                    : 'text-[var(--app-fg)]/60 hover:bg-[var(--app-bg)] hover:text-[var(--app-fg)]'
            }`}
            onClick={props.onToggle}
        >
            <ComposerExpandIcon expanded={props.expanded} />
        </button>
    )
}

function AbortIcon(props: { spinning: boolean }) {
    if (props.spinning) {
        return (
            <svg
                className="animate-spin"
                xmlns="http://www.w3.org/2000/svg"
                width="18"
                height="18"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
            >
                <circle cx="12" cy="12" r="10" strokeOpacity="0.25" />
                <path d="M12 2a10 10 0 0 1 10 10" strokeOpacity="0.75" />
            </svg>
        )
    }

    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            width="18"
            height="18"
            viewBox="0 0 16 16"
            fill="currentColor"
        >
            <path d="M8 0a8 8 0 1 1 0 16A8 8 0 0 1 8 0ZM1.5 8a6.5 6.5 0 1 0 13 0 6.5 6.5 0 0 0-13 0Zm4-2.5a.5.5 0 0 1 .5-.5h4a.5.5 0 0 1 .5.5v4a.5.5 0 0 1-.5.5h-4a.5.5 0 0 1-.5-.5v-4Z" />
        </svg>
    )
}

function SendIcon() {
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.5"
            strokeLinecap="round"
            strokeLinejoin="round"
        >
            <line x1="12" y1="19" x2="12" y2="5" />
            <polyline points="5 12 12 5 19 12" />
        </svg>
    )
}

export function ComposerToolbarItemPreview(props: { item: ComposerToolbarItemId; label: string }) {
    const icon = (() => {
        switch (props.item) {
            case 'attachment': return <AttachmentIcon />
            case 'settings': return <SettingsIcon />
            case 'expand': return <ComposerExpandIcon expanded={false} />
            case 'terminal': return <TerminalIcon />
            case 'abort': return <AbortIcon spinning={false} />
            case 'switch': return <SwitchToRemoteIcon />
            case 'voiceMic': return <SpeakerIcon />
            case 'schedule': return <ScheduleIcon className="h-[18px] w-[18px]" />
            case 'model':
            case 'effort':
                return <><span className="max-w-24 truncate text-xs font-medium">{props.label}</span><ChevronIcon /></>
        }
    })()
    const isTextControl = props.item === 'model' || props.item === 'effort'
    return (
        <span
            className={`flex h-8 items-center justify-center rounded-full text-[var(--app-fg)]/60 ${isTextControl ? 'gap-1 px-3' : 'w-8'}`}
            aria-hidden="true"
        >
            {icon}
        </span>
    )
}

export function ComposerSendButtonPreview() {
    return <span className={composerSendClass} aria-hidden="true"><SendIcon /></span>
}

function StopIcon() {
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            width="14"
            height="14"
            viewBox="0 0 24 24"
            fill="currentColor"
        >
            <rect x="6" y="6" width="12" height="12" rx="2" />
        </svg>
    )
}

function LoadingIcon() {
    return (
        <svg
            className="animate-spin"
            xmlns="http://www.w3.org/2000/svg"
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
        >
            <circle cx="12" cy="12" r="10" strokeOpacity="0.25" />
            <path d="M12 2a10 10 0 0 1 10 10" strokeOpacity="0.75" />
        </svg>
    )
}

export function UnifiedButton(props: {
    canSend: boolean
    voiceStatus: ConversationStatus
    voiceEnabled: boolean
    controlsDisabled: boolean
    onSend: (intent?: ComposerSendIntent) => void
    onVoiceToggle: () => void
    voiceLabel?: string
}) {
    const { t } = useTranslation()

    const isConnecting = props.voiceStatus === 'connecting'
    const isConnected = props.voiceStatus === 'connected'
    const isVoiceActive = isConnecting || isConnected
    const hasText = props.canSend

    const handleClick = () => {
        if (isVoiceActive) {
            props.onVoiceToggle() // Stop voice
        } else if (hasText) {
            props.onSend('default') // Send message
        } else if (props.voiceEnabled) {
            props.onVoiceToggle() // Start voice
        }
    }

    let icon: React.ReactNode
    let ariaLabel: string

    if (isConnecting) {
        icon = <LoadingIcon />
        ariaLabel = t('voice.connecting')
    } else if (isConnected) {
        icon = <StopIcon />
        ariaLabel = t('composer.stop')
    } else if (hasText) {
        icon = <SendIcon />
        ariaLabel = t('composer.send')
    } else if (props.voiceEnabled) {
        icon = <VoiceAssistantIcon />
        ariaLabel = props.voiceLabel ?? t('composer.voice')
    } else {
        icon = <SendIcon />
        ariaLabel = t('composer.send')
    }

    const isDisabled = props.controlsDisabled || (!hasText && !props.voiceEnabled && !isVoiceActive)

    return (
        <button
            type="button"
            onClick={handleClick}
            disabled={isDisabled}
            aria-label={ariaLabel}
            title={ariaLabel}
            className={`${composerSendClass} ml-1`}
        >
            {icon}
        </button>
    )
}

export function DictationButton(props: {
    enabled: boolean
    canSend: boolean
    voiceEnabled: boolean
    voiceStatus: ConversationStatus
    controlsDisabled: boolean
    onVoiceToggle: () => void
}) {
    const { t } = useTranslation()
    if (
        !props.enabled
        || !props.canSend
        || !props.voiceEnabled
        || props.voiceStatus === 'connecting'
        || props.voiceStatus === 'connected'
    ) return null

    return (
        <button
            type="button"
            onClick={props.onVoiceToggle}
            disabled={props.controlsDisabled}
            aria-label={t('composer.dictate')}
            title={t('composer.dictate')}
            className={composerToolClass}
        >
            <VoiceAssistantIcon />
        </button>
    )
}

export function ComposerButtons(props: {
    canSend: boolean
    controlsDisabled: boolean
    showAttachment?: boolean
    showSettingsButton: boolean
    settingsButtonRef?: Ref<HTMLButtonElement>
    settingsDisabled?: boolean
    onSettingsToggle: () => void
    expanded: boolean
    onExpandedToggle: () => void
    showTerminalButton: boolean
    terminalDisabled: boolean
    terminalLabel: string
    onTerminal: () => void
    showAbortButton: boolean
    abortDisabled: boolean
    isAborting: boolean
    onAbort: () => void
    showSwitchButton: boolean
    switchDisabled: boolean
    isSwitching: boolean
    onSwitch: () => void
    voiceEnabled: boolean
    dictationStream?: MediaStream | null
    dictationEnabled?: boolean
    voiceStatus: ConversationStatus
    voiceMicMuted?: boolean
    onVoiceToggle: () => void
    onVoiceMicToggle?: () => void
    onSend: (intent?: ComposerSendIntent) => void
    pendingSchedule?: PendingSchedule | null
    onSchedule?: (pending: PendingSchedule) => void
    onClearSchedule?: () => void
    // The backend rejects scheduled-send + attachment combinations (the per-CLI
    // upload directory is torn down before a mature emit could read the files).
    // The composer must surface that constraint at UI time so the user never
    // builds a submission the hub will reject — see hub/web/routes/messages.ts.
    hasAttachments?: boolean
    // Generic model/effort value buttons
    modelValueLabel?: string
    modelValueButtonRef?: Ref<HTMLButtonElement>
    modelValueDisabled?: boolean
    modelValueOpen?: boolean
    onModelValueToggle?: () => void
    effortValueLabel?: string
    effortValueButtonRef?: Ref<HTMLButtonElement>
    effortValueDisabled?: boolean
    effortValueOpen?: boolean
    onEffortValueToggle?: () => void
}) {
    const { t } = useTranslation()
    const { layout } = useComposerToolbarLayout()
    const isNarrowViewport = useNarrowViewport()
    // Narrow viewports collapse the model/effort value buttons into the settings
    // sheet, so the gear must stay reachable even when a persisted layout hides
    // it (otherwise no session-settings trigger remains). Wide layouts keep
    // honoring the user's hidden choice.
    const effectiveLayout: ComposerToolbarLayout = isNarrowViewport && layout.hidden.includes('settings')
        ? {
            ...layout,
            hidden: layout.hidden.filter((item) => item !== 'settings'),
            left: [...layout.left, 'settings'],
        }
        : layout
    const isVoiceConnected = props.voiceStatus === 'connected'
    const [showSchedulePicker, setShowSchedulePicker] = useState(false)
    const scheduleButtonRef = useRef<HTMLButtonElement>(null)

    const hasSchedule = props.pendingSchedule != null
    const hasAttachments = props.hasAttachments ?? false
    const toolbarJustifyContent = getComposerToolbarJustifyContent(layout.mode)

    return (
        <div className="chat-composer-toolbar">
            <div
                data-testid="composer-toolbar-items"
                className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
                style={{ justifyContent: toolbarJustifyContent }}
            >
                <OrderedToolbarItems layout={effectiveLayout}>
                <ToolbarItemSlot item="attachment">
                {props.showAttachment !== false ? <ComposerPrimitive.AddAttachment
                    aria-label={t('composer.attach')}
                    title={t('composer.attach')}
                    disabled={props.controlsDisabled || hasSchedule}
                    className={composerToolClass}
                >
                    <AttachmentIcon />
                </ComposerPrimitive.AddAttachment> : null}
                </ToolbarItemSlot>

                <ToolbarItemSlot item="settings">
                {props.showSettingsButton ? (
                    <button
                        ref={props.settingsButtonRef}
                        type="button"
                        aria-label={t('composer.settings')}
                        title={t('composer.settings')}
                        className={`settings-button ${composerToolClass}`}
                        onClick={props.onSettingsToggle}
                        disabled={props.settingsDisabled ?? props.controlsDisabled}
                    >
                        <SettingsIcon />
                    </button>
                ) : null}
                </ToolbarItemSlot>

                <ToolbarItemSlot item="expand">
                <ComposerExpandButton
                    expanded={props.expanded}
                    onToggle={props.onExpandedToggle}
                />
                </ToolbarItemSlot>

                <ToolbarItemSlot item="model">
                {props.modelValueLabel ? (
                    <button
                        ref={props.modelValueButtonRef}
                        type="button"
                        aria-label={props.modelValueLabel}
                        title={props.modelValueLabel}
                        className={`flex h-8 items-center gap-1 rounded-full px-3 text-xs font-medium transition-colors ${
                            props.modelValueOpen
                                ? 'bg-[var(--app-secondary-bg)] text-[var(--app-link)]'
                                : 'text-[var(--app-fg)]/60 hover:bg-[var(--app-bg)] hover:text-[var(--app-fg)]'
                        }`}
                        onClick={props.onModelValueToggle}
                        disabled={props.modelValueDisabled}
                    >
                        {props.modelValueLabel}
                        <ChevronIcon />
                    </button>
                ) : null}
                </ToolbarItemSlot>

                <ToolbarItemSlot item="effort">
                {props.effortValueLabel ? (
                    <button
                        ref={props.effortValueButtonRef}
                        type="button"
                        aria-label={props.effortValueLabel}
                        title={props.effortValueLabel}
                        className={`flex h-8 items-center gap-1 rounded-full px-3 text-xs font-medium transition-colors ${
                            props.effortValueOpen
                                ? 'bg-[var(--app-secondary-bg)] text-[var(--app-link)]'
                                : 'text-[var(--app-fg)]/60 hover:bg-[var(--app-bg)] hover:text-[var(--app-fg)]'
                        }`}
                        onClick={props.onEffortValueToggle}
                        disabled={props.effortValueDisabled}
                    >
                        {props.effortValueLabel}
                        <ChevronIcon />
                    </button>
                ) : null}
                </ToolbarItemSlot>

                <ToolbarItemSlot item="terminal">
                {props.showTerminalButton ? (
                    <button
                        type="button"
                        aria-label={props.terminalLabel}
                        title={props.terminalLabel}
                        className="flex h-8 w-8 items-center justify-center rounded-full text-[var(--app-fg)]/60 transition-colors hover:bg-[var(--app-bg)] hover:text-emerald-500 disabled:cursor-not-allowed disabled:opacity-50"
                        onClick={props.onTerminal}
                        disabled={props.terminalDisabled}
                    >
                        <TerminalIcon />
                    </button>
                ) : null}
                </ToolbarItemSlot>

                <ToolbarItemSlot item="abort">
                {props.showAbortButton ? (
                    <button
                        type="button"
                        aria-label={t('composer.abort')}
                        title={t('composer.abort')}
                        disabled={props.abortDisabled}
                        className="flex h-8 w-8 items-center justify-center rounded-full text-[var(--app-fg)]/60 transition-colors hover:bg-[var(--app-bg)] hover:text-red-500 disabled:cursor-not-allowed disabled:opacity-50"
                        onClick={props.onAbort}
                    >
                        <AbortIcon spinning={props.isAborting} />
                    </button>
                ) : null}
                </ToolbarItemSlot>

                <ToolbarItemSlot item="switch">
                {props.showSwitchButton ? (
                    <button
                        type="button"
                        aria-label={t('composer.switchRemote')}
                        title={t('composer.switchRemote')}
                        disabled={props.switchDisabled}
                        className="flex h-8 w-8 items-center justify-center rounded-full text-[var(--app-fg)]/60 transition-colors hover:bg-[var(--app-bg)] hover:text-blue-500 disabled:cursor-not-allowed disabled:opacity-50"
                        onClick={props.onSwitch}
                    >
                        <SwitchToRemoteIcon />
                    </button>
                ) : null}
                </ToolbarItemSlot>

                <ToolbarItemSlot item="voiceMic">
                {isVoiceConnected && props.onVoiceMicToggle ? (
                    <button
                        type="button"
                        aria-label={props.voiceMicMuted ? t('voice.unmute') : t('voice.mute')}
                        title={props.voiceMicMuted ? t('voice.unmute') : t('voice.mute')}
                        className={`flex h-8 w-8 items-center justify-center rounded-full transition-colors ${
                            props.voiceMicMuted
                                ? 'bg-gray-200 text-gray-600 hover:bg-gray-300'
                                : 'text-[var(--app-fg)]/60 hover:bg-[var(--app-bg)] hover:text-[var(--app-fg)]'
                        }`}
                        onClick={props.onVoiceMicToggle}
                    >
                        <SpeakerIcon muted={props.voiceMicMuted} />
                    </button>
                ) : null}
                </ToolbarItemSlot>

                {/* Schedule button — only shown when onSchedule handler is provided */}
                <ToolbarItemSlot item="schedule">
                {props.onSchedule ? (
                    <div>
                        <button
                            ref={scheduleButtonRef}
                            type="button"
                            aria-label={t('composer.scheduleSend')}
                            title={t('composer.scheduleSend')}
                            disabled={props.controlsDisabled || hasAttachments}
                            onClick={() => {
                                if (hasSchedule && props.onClearSchedule) {
                                    props.onClearSchedule()
                                } else {
                                    setShowSchedulePicker((v) => !v)
                                }
                            }}
                            className={`flex h-8 w-8 items-center justify-center rounded-full transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
                                hasSchedule
                                    ? 'bg-blue-500 text-white hover:bg-blue-600'
                                    : 'text-[var(--app-fg)]/60 hover:bg-[var(--app-bg)] hover:text-[var(--app-fg)]'
                            }`}
                        >
                            <ScheduleIcon className="h-[18px] w-[18px]" />
                        </button>
                        {showSchedulePicker && (
                            <ScheduleTimePicker
                                anchorRef={scheduleButtonRef}
                                onSchedule={(pending) => {
                                    props.onSchedule!(pending)
                                    setShowSchedulePicker(false)
                                }}
                                onClose={() => setShowSchedulePicker(false)}
                                pendingSchedule={props.pendingSchedule}
                            />
                        )}
                    </div>
                ) : null}
                </ToolbarItemSlot>
                </OrderedToolbarItems>
            </div>

            <DictationLevel stream={props.dictationStream ?? null}/>
            <DictationButton
                enabled={props.dictationEnabled ?? false}
                canSend={props.canSend}
                voiceEnabled={props.voiceEnabled}
                voiceStatus={props.voiceStatus}
                controlsDisabled={props.controlsDisabled}
                onVoiceToggle={props.onVoiceToggle}
            />

            <UnifiedButton
                canSend={props.canSend}
                voiceStatus={props.voiceStatus}
                voiceEnabled={props.voiceEnabled}
                controlsDisabled={props.controlsDisabled}
                onSend={props.onSend}
                onVoiceToggle={props.onVoiceToggle}
                voiceLabel={props.dictationEnabled ? t('composer.dictate') : undefined}
            />
        </div>
    )
}
