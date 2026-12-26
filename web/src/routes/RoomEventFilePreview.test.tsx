import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { useState } from 'react'
import type { RoomEvent } from '@hapi/protocol/rooms'
import { encodeBase64 } from '@/lib/utils'
const mocks = vi.hoisted(() => ({ api: { readRoomEventFile: vi.fn(), readNativeRoomFile: vi.fn() }, download: vi.fn() }))
vi.mock('@/lib/app-context', () => ({ useAppContext: () => ({ api: mocks.api }) }))
vi.mock('@/lib/file-download', () => ({ downloadBase64File: mocks.download }))
vi.mock('@/components/PdfFilePreview', () => ({ PdfFilePreview: ({ fileName }: { fileName: string }) => <div role="document">PDF: {fileName}</div> }))
import { RoomEventFilePreview, RoomEventMarkdown } from './RoomEventFilePreview'

const clients: QueryClient[] = []
afterEach(() => { cleanup(); for (const client of clients.splice(0)) client.clear(); vi.resetAllMocks() })
const event = (id: string, kind: RoomEvent['actor']['kind'] = 'worker'): RoomEvent => ({
    id, roomId: 'room', seq: 1, actor: { id: 'original-author-' + id, kind, displayName: id }, kind: 'message',
    commandId: null, externalEventId: null, recipientIds: [], assignmentId: null, causeEventId: null,
    payload: { text: '[README](README.md)' }, createdAt: 1, schemaVersion: 1
})
function Harness({ events = [event('event-a'), event('event-b')], text = '[README](README.md)' }: { events?: RoomEvent[]; text?: string }) {
    const [preview, setPreview] = useState<{ eventId: string; path: string } | null>(null)
    return <>{events.map(item => <section key={item.id} data-testid={item.id}><RoomEventMarkdown event={item} text={text}
        onOpenFile={(eventId, path) => setPreview({ eventId, path })} /></section>)}
        <RoomEventFilePreview roomId="room" eventId={preview?.eventId ?? null} path={preview?.path ?? null} onClose={() => setPreview(null)} />
    </>
}
function setup(props: Parameters<typeof Harness>[0] = {}) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } }); clients.push(client)
    return render(<QueryClientProvider client={client}><Harness {...props} /></QueryClientProvider>)
}
const clickFile = (id: string, label = 'README') => fireEvent.click(within(screen.getByTestId(id)).getByRole('button', { name: label }))
const close = async () => {
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Close' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
}

it('pins the same filename to each message event, previews full text, and downloads those exact bytes', async () => {
    const textA = '# Agent A\n\n' + '作者甲正文。'.repeat(6000) + '\n\n## A-END-MARKER\n\n[local](docs/guide.md)'
    const textB = '# Agent B\n\nDistinct author content'
    mocks.api.readRoomEventFile.mockImplementation(async (_room: string, id: string) => ({ success: true, content: encodeBase64(id === 'event-a' ? textA : textB) }))
    setup()
    expect(mocks.api.readRoomEventFile).not.toHaveBeenCalled()
    clickFile('event-a')
    let dialog = await screen.findByRole('dialog')
    await within(dialog).findByRole('heading', { name: 'A-END-MARKER' })
    expect(within(dialog).getByText('Current file from the message author')).toBeInTheDocument()
    expect(within(dialog).queryByRole('button', { name: 'local' })).toBeNull()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Source' }))
    expect(dialog.querySelector('pre')?.textContent).toBe(textA)
    fireEvent.click(within(dialog).getByRole('button', { name: 'Download' }))
    expect(mocks.download).toHaveBeenLastCalledWith('README.md', encodeBase64(textA), undefined)
    expect(mocks.api.readRoomEventFile).toHaveBeenLastCalledWith('room', 'event-a', 'README.md')
    await close()
    clickFile('event-b')
    dialog = await screen.findByRole('dialog')
    await within(dialog).findByRole('heading', { name: 'Agent B' })
    expect(within(dialog).queryByText('A-END-MARKER')).toBeNull()
    expect(mocks.api.readRoomEventFile).toHaveBeenLastCalledWith('room', 'event-b', 'README.md')
    expect(mocks.api.readNativeRoomFile).not.toHaveBeenCalled()
})

it.each([
    ['`docs/guide.md`', 'docs/guide.md'],
    ['[Absolute](/workspace/a/README.md#intro)', '/workspace/a/README.md'],
    ['[Absolute](/Volumes/Data%20Disk/plan%231%25%3F%3A42)', '/Volumes/Data Disk/plan#1%?:42']
])(
    'resolves %s through the message event rather than the currently selected Agent', async (text, path) => {
        mocks.api.readRoomEventFile.mockResolvedValue({ success: true, content: encodeBase64('# File') })
        setup({ events: [event('event-a')], text })
        clickFile('event-a', text.startsWith('`') ? path : 'Absolute')
        if (path.endsWith('.md')) await screen.findByRole('heading', { name: 'File' })
        else await screen.findByText('# File')
        expect(mocks.api.readRoomEventFile).toHaveBeenCalledExactlyOnceWith('room', 'event-a', path)
    })

it.each(['human', 'system'] as const)('leaves %s messages without a native author inert', kind => {
    setup({ events: [event('unbound-event', kind)] })
    expect(screen.queryByRole('button')).toBeNull()
    expect(mocks.api.readRoomEventFile).not.toHaveBeenCalled()
})

it.each([true, false])('shows the event-author or file error without another-member fallback (transport=%s)', async transport => {
    if (transport) mocks.api.readRoomEventFile.mockRejectedValue(new Error('The message author is unavailable'))
    else mocks.api.readRoomEventFile.mockResolvedValue({ success: false, error: 'File not found' })
    setup(); clickFile('event-a')
    const dialog = await screen.findByRole('dialog')
    await within(dialog).findByRole('alert')
    expect(mocks.api.readRoomEventFile).toHaveBeenCalledExactlyOnceWith('room', 'event-a', 'README.md')
    expect(mocks.api.readNativeRoomFile).not.toHaveBeenCalled()
    await close()
})

it('refreshes the current workspace file when the same message link is reopened', async () => {
    mocks.api.readRoomEventFile.mockResolvedValueOnce({ success: true, content: encodeBase64('# Version one') })
        .mockResolvedValueOnce({ success: true, content: encodeBase64('# Version two') })
    setup(); clickFile('event-a')
    await screen.findByRole('heading', { name: 'Version one' }); await close()
    clickFile('event-a')
    await screen.findByRole('heading', { name: 'Version two' })
    expect(screen.queryByRole('heading', { name: 'Version one' })).toBeNull()
    expect(mocks.api.readRoomEventFile).toHaveBeenCalledTimes(2)
})

it('does not replace author B with a late response from a closed author A preview', async () => {
    let finishA!: (value: unknown) => void
    mocks.api.readRoomEventFile.mockImplementation((_room: string, id: string) => id === 'event-a'
        ? new Promise(resolve => { finishA = resolve }) : Promise.resolve({ success: true, content: encodeBase64('# Author B') }))
    setup(); clickFile('event-a')
    await screen.findByRole('dialog'); await close()
    clickFile('event-b'); await screen.findByRole('heading', { name: 'Author B' })
    await act(async () => finishA({ success: true, content: encodeBase64('# Author A') }))
    expect(screen.queryByRole('heading', { name: 'Author A' })).toBeNull()
    expect(screen.getByRole('heading', { name: 'Author B' })).toBeInTheDocument()
})
