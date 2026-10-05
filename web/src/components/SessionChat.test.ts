import { afterEach, describe, expect, it, vi } from 'vitest'
import {
    applyGlobalSelectAll,
    buildAgyComposerModelOptions,
    applyModelChangeWithReasoningRollback,
    buildGoalStateMessages,
    isSelectAllTargetBlocked,
    opencodeEffortOptionsInvalidationKey,
    resolvePiContextWindow,
    resolveLatestCompletedBoundaryIdForView,
    shouldClearReasoningEffortForModelChange,
} from './SessionChat'
import type { PendingSchedule } from '@/components/AssistantChat/ScheduleTimePicker'
import type { AttachmentMetadata, DecryptedMessage } from '@/types/api'

describe('applyModelChangeWithReasoningRollback', () => {
    it('restores the previous effort when the model switch fails after clearing it', async () => {
        const modelError = new Error('model switch failed')
        const setModel = vi.fn(async () => { throw modelError })
        const setModelReasoningEffort = vi.fn(async () => {})

        await expect(applyModelChangeWithReasoningRollback({
            model: 'gpt-next',
            previousModelReasoningEffort: 'extreme',
            shouldClearReasoningEffort: true,
            setModel,
            setModelReasoningEffort
        })).rejects.toBe(modelError)

        expect(setModelReasoningEffort.mock.calls).toEqual([[null], ['extreme']])
        expect(setModel).toHaveBeenCalledWith('gpt-next')
    })

    it('keeps the cleared effort when the model switch succeeds', async () => {
        const setModel = vi.fn(async () => {})
        const setModelReasoningEffort = vi.fn(async () => {})

        await applyModelChangeWithReasoningRollback({
            model: 'gpt-next',
            previousModelReasoningEffort: 'extreme',
            shouldClearReasoningEffort: true,
            setModel,
            setModelReasoningEffort
        })

        expect(setModelReasoningEffort).toHaveBeenCalledOnce()
        expect(setModelReasoningEffort).toHaveBeenCalledWith(null)
        expect(setModel).toHaveBeenCalledWith('gpt-next')
    })
})

describe('shouldClearReasoningEffortForModelChange', () => {
    it('preserves an OpenCode effort for backend validation and rollback', () => {
        expect(shouldClearReasoningEffortForModelChange({
            agentFlavor: 'opencode',
            previousModelReasoningEffort: 'high',
            codexModels: [],
            model: 'provider/model-b'
        })).toBe(false)
    })

    it('does not clear an unset OpenCode effort', () => {
        expect(shouldClearReasoningEffortForModelChange({
            agentFlavor: 'opencode',
            previousModelReasoningEffort: null,
            codexModels: [],
            model: 'provider/model-b'
        })).toBe(false)
    })
})

describe('opencodeEffortOptionsInvalidationKey', () => {
    it('returns the effort options query key for opencode sessions', () => {
        expect(opencodeEffortOptionsInvalidationKey('opencode', 'session-1')).toEqual([
            'session-opencode-reasoning-effort-options',
            'session-1',
        ])
    })

    it('returns null for other flavors and missing flavor', () => {
        expect(opencodeEffortOptionsInvalidationKey('codex', 'session-1')).toBeNull()
        expect(opencodeEffortOptionsInvalidationKey('grok', 'session-1')).toBeNull()
        expect(opencodeEffortOptionsInvalidationKey(null, 'session-1')).toBeNull()
        expect(opencodeEffortOptionsInvalidationKey(undefined, 'session-1')).toBeNull()
    })
})

describe('resolvePiContextWindow', () => {
    const models = [
        { provider: 'provider-a', modelId: 'shared-model', contextWindow: 100_000 },
        { provider: 'provider-b', modelId: 'shared-model', contextWindow: 200_000 },
    ]

    it('uses the provider-qualified selected model when model ids collide', () => {
        expect(resolvePiContextWindow(
            models,
            { provider: 'provider-b', modelId: 'shared-model' },
            'shared-model',
        )).toBe(200_000)
    })

    it('falls back to the legacy model id when selected-model metadata is absent', () => {
        expect(resolvePiContextWindow(models, undefined, 'shared-model')).toBe(100_000)
    })
})

describe('resolveLatestCompletedBoundaryIdForView', () => {
    it('uses the live tail boundary when following the latest messages', () => {
        expect(resolveLatestCompletedBoundaryIdForView('tail', 'agent-text:latest', {
            id: 'agent-text:old',
            tailRevision: 1
        }, 2))
            .toBe('agent-text:latest')
    })

    it('keeps the live tail boundary while reading older messages', () => {
        expect(resolveLatestCompletedBoundaryIdForView('history', null, {
            id: 'agent-text:latest',
            tailRevision: 2
        }, 2))
            .toBe('agent-text:latest')
    })

    it('invalidates the remembered boundary after a live tail revision', () => {
        expect(resolveLatestCompletedBoundaryIdForView('history', null, {
            id: 'agent-text:old',
            tailRevision: 2
        }, 3)).toBeNull()
    })

    it('does not invent a boundary before the tail has been observed', () => {
        expect(resolveLatestCompletedBoundaryIdForView('history', null, null, 0)).toBeNull()
    })
})

function userMessage(props: {
    id: string
    createdAt: number
    localId?: string | null
    invokedAt?: number | null
    scheduledAt?: number | null
}): DecryptedMessage {
    return {
        id: props.id,
        seq: null,
        localId: props.localId ?? null,
        content: {
            role: 'user',
            content: {
                type: 'text',
                text: 'hello'
            }
        },
        createdAt: props.createdAt,
        invokedAt: props.invokedAt,
        scheduledAt: props.scheduledAt
    }
}

describe('isSelectAllTargetBlocked', () => {
    it('blocks select-all takeover when focus is in the rich composer (contentEditable)', () => {
        const composer = document.createElement('div')
        composer.setAttribute('contenteditable', 'plaintext-only')
        expect(isSelectAllTargetBlocked(composer)).toBe(true)
    })

    it('blocks select-all takeover when focus is in a textarea (fallback composer)', () => {
        const textarea = document.createElement('textarea')
        expect(isSelectAllTargetBlocked(textarea)).toBe(true)
    })

    it('blocks select-all takeover when focus is in a single-line input', () => {
        const input = document.createElement('input')
        expect(isSelectAllTargetBlocked(input)).toBe(true)
    })

    it('blocks select-all takeover when focus is anywhere inside a [role=dialog]', () => {
        const dialog = document.createElement('div')
        dialog.setAttribute('role', 'dialog')
        const inner = document.createElement('button')
        dialog.appendChild(inner)
        document.body.appendChild(dialog)
        expect(isSelectAllTargetBlocked(inner)).toBe(true)
        document.body.removeChild(dialog)
    })

    it('does NOT block select-all takeover when focus is on the message thread / body', () => {
        const message = document.createElement('div')
        expect(isSelectAllTargetBlocked(message)).toBe(false)
        expect(isSelectAllTargetBlocked(document.body)).toBe(false)
    })

    it('does NOT block select-all takeover when target is null or non-Element', () => {
        expect(isSelectAllTargetBlocked(null)).toBe(false)
        expect(isSelectAllTargetBlocked(window as unknown as EventTarget)).toBe(false)
    })
})

describe('applyGlobalSelectAll', () => {
    function setupThread(): HTMLElement {
        const thread = document.createElement('div')
        thread.className = 'happy-thread-messages'
        const message = document.createElement('div')
        message.textContent = 'assistant reply text'
        thread.appendChild(message)
        document.body.appendChild(thread)
        return thread
    }

    afterEach(() => {
        window.getSelection()?.removeAllRanges()
        document.body.innerHTML = ''
    })

    it('selects the message thread for Ctrl+A when focus is on the page body', () => {
        setupThread()
        const event = new KeyboardEvent('keydown', { key: 'a', ctrlKey: true, cancelable: true })
        expect(applyGlobalSelectAll(event)).toBe(true)
        expect(event.defaultPrevented).toBe(true)
        const selection = window.getSelection()
        expect(selection?.toString()).toBe('assistant reply text')
    })

    it('ignores non-Ctrl/Cmd+A shortcuts', () => {
        setupThread()
        for (const event of [
            new KeyboardEvent('keydown', { key: 'a' }),
            new KeyboardEvent('keydown', { key: 'a', ctrlKey: true, altKey: true }),
            new KeyboardEvent('keydown', { key: 'a', ctrlKey: true, shiftKey: true }),
            new KeyboardEvent('keydown', { key: 'c', ctrlKey: true }),
        ]) {
            expect(applyGlobalSelectAll(event)).toBe(false)
            expect(event.defaultPrevented).toBe(false)
        }
    })

    it('leaves select-all to the browser when focus is in the composer', () => {
        setupThread()
        const composer = document.createElement('div')
        composer.setAttribute('contenteditable', 'plaintext-only')
        const event = new KeyboardEvent('keydown', { key: 'a', ctrlKey: true, cancelable: true })
        Object.defineProperty(event, 'target', { value: composer })
        expect(applyGlobalSelectAll(event)).toBe(false)
        expect(event.defaultPrevented).toBe(false)
        expect(window.getSelection()?.toString()).toBe('')
    })

    it('does nothing when the thread is absent', () => {
        const event = new KeyboardEvent('keydown', { key: 'a', ctrlKey: true, cancelable: true })
        expect(applyGlobalSelectAll(event)).toBe(false)
        expect(event.defaultPrevented).toBe(false)
    })
})

describe('buildGoalStateMessages', () => {
    it('keeps immediate queued user messages so completed goal status can clear before timeline render', () => {
        const now = 1_700_000_000_000
        const messages = [
            userMessage({
                id: 'local-immediate',
                localId: 'local-immediate',
                createdAt: now,
                invokedAt: null
            })
        ]

        expect(buildGoalStateMessages(messages).map((message) => message.id))
            .toEqual(['local-immediate'])
    })

    it('uses every canonical message even when the thread hides queued rows', () => {
        const now = 1_700_000_000_000
        const messages = [
            userMessage({ id: 'visible', createdAt: now - 10 }),
            userMessage({ id: 'pending', createdAt: now })
        ]

        expect(buildGoalStateMessages(messages).map((message) => message.id))
            .toEqual(['visible', 'pending'])
    })

    it('ignores uninvoked scheduled messages, including mature prompts, until they are invoked', () => {
        const now = 1_700_000_000_000
        const futureQueued = userMessage({
            id: 'future',
            createdAt: now,
            invokedAt: null,
            scheduledAt: now + 60_000
        })
        const matureQueued = userMessage({
            id: 'mature',
            createdAt: now + 1,
            invokedAt: null,
            scheduledAt: now - 60_000
        })
        const invokedScheduled = userMessage({
            id: 'invoked',
            createdAt: now + 2,
            invokedAt: now + 30_000,
            scheduledAt: now - 60_000
        })

        expect(buildGoalStateMessages([futureQueued, matureQueued, invokedScheduled]).map((message) => message.id))
            .toEqual(['invoked'])
    })
})

describe('buildAgyComposerModelOptions', () => {
    it('maps the machine catalog into composer options and keeps the id when agy sent no label', () => {
        expect(buildAgyComposerModelOptions([
            { modelId: 'gemini-3.8-flash-high', name: 'Gemini 3.8 Flash (High)' },
            { modelId: 'gemini-9.9-experimental' }
        ])).toEqual([
            { value: 'gemini-3.8-flash-high', label: 'Gemini 3.8 Flash (High)' },
            { value: 'gemini-9.9-experimental', label: 'gemini-9.9-experimental' }
        ])
    })

    it('signals "no catalog yet" rather than an empty picker while the machine is still answering', () => {
        expect(buildAgyComposerModelOptions([])).toBeUndefined()
    })
})
