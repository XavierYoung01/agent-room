import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { I18nProvider } from '@/lib/i18n-context'
import { useTranslation } from '@/lib/use-translation'
import { useComposerEnterBehavior } from '@/hooks/useComposerEnterBehavior'
import { useComposerToolbarLayout } from '@/hooks/useComposerToolbarLayout'
import { RoomComposerToolbar } from './RoomComposerToolbar'
import { RoomMarkdown } from './RoomMarkdown'
import { useOpenExternalLinksInNewTab } from '@/hooks/useOpenExternalLinksInNewTab'
import { useRoomText } from '@/lib/room-ui'
import { UsageBarList, usageProviderRows } from './settings/usage'

function Preferences() {
    const { setComposerEnterBehavior } = useComposerEnterBehavior()
    const { setLayout } = useComposerToolbarLayout()
    const { setOpenExternalLinksInNewTab } = useOpenExternalLinksInNewTab()
    return <><button onClick={() => setComposerEnterBehavior('newline')}>Newline</button>
        <button onClick={() => setLayout({ mode: 'split', left: ['voiceMic'], right: ['settings'], hidden: ['attachment'] })}>Move tools</button>
        <button onClick={() => setOpenExternalLinksInNewTab(true)}>New tab</button></>
}
function RoomConsumer() {
    const { composerEnterBehavior } = useComposerEnterBehavior(), rt = useRoomText()
    return <><output>{composerEnterBehavior}</output><h1>{rt('Standing Agents')}</h1>
        <RoomComposerToolbar attachment={<button>Attach</button>} settings={<button>Configure</button>} voiceMic={<button>Dictate</button>}/>
        <RoomMarkdown text="[Original 中文 content](https://example.test/)"/></>
}
function Language() {
    const { setLocale } = useTranslation()
    return <button onClick={() => setLocale('zh-CN')}>Chinese</button>
}

beforeEach(() => localStorage.clear())
afterEach(cleanup)
describe('shared settings used by Room', () => {
    it('syncs already-mounted consumers, translates UI and preserves message text', () => {
        render(<I18nProvider><Preferences/><Language/><RoomConsumer/></I18nProvider>)
        fireEvent.click(screen.getByText('Newline'))
        expect(screen.getByRole('status').textContent).toBe('newline')
        fireEvent.click(screen.getByText('Chinese'))
        expect(screen.getByRole('heading').textContent).toBe('常驻 Agent')
        expect(screen.getByRole('link').textContent).toBe('Original 中文 content')
    })
    it('uses persisted toolbar order, visibility and link preferences without Agent-only tools', () => {
        const view = render(<I18nProvider><Preferences/><RoomConsumer/></I18nProvider>)
        fireEvent.click(screen.getByText('Move tools'))
        expect(screen.queryByText('Attach')).toBeNull()
        expect([...view.container.querySelectorAll('[data-room-tool]')].map(n => n.getAttribute('data-room-tool'))).toEqual(['voiceMic','settings'])
        expect(view.container.querySelector('[data-room-toolbar-mode]')?.getAttribute('data-room-toolbar-mode')).toBe('split')
        fireEvent.click(screen.getByText('New tab'))
        expect(screen.getByRole('link').getAttribute('target')).toBe('_blank')
        view.unmount()
        render(<I18nProvider><RoomConsumer/></I18nProvider>)
        expect(screen.queryByText('Attach')).toBeNull()
        expect(screen.getByRole('link').getAttribute('target')).toBe('_blank')
    })
    it('distinguishes absent Claude records from zero usage and retains actual provider totals', () => {
        const codex = { key:'codex', requests:2, inputTokens:800, outputTokens:200, cacheReadTokens:0, cacheCreationTokens:0, totalTokens:1000, uncachedTokens:1000 }
        const rows = usageProviderRows([codex])
        expect(rows[0]).toEqual(codex)
        render(<I18nProvider><UsageBarList rows={rows} empty="Empty"/></I18nProvider>)
        expect(screen.getByText('Claude')).toBeInTheDocument()
        expect(screen.getByText('No usage recorded')).toBeInTheDocument()
        expect(screen.getByText('—')).toBeInTheDocument()
        expect(screen.getByText('1.0K')).toBeInTheDocument()
    })
})
