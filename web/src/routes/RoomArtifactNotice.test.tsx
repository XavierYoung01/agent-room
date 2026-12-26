import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { RoomEvent } from '@hapi/protocol/rooms'
const mocks = vi.hoisted(() => ({ api: { getRoomArtifactInfo: vi.fn(), downloadRoomArtifact: vi.fn(), readNativeRoomFile: vi.fn() }, download: vi.fn() }))
vi.mock('@/lib/app-context', () => ({ useAppContext: () => ({ api: mocks.api }) }))
vi.mock('@/lib/file-download', () => ({ downloadBlobFile: mocks.download }))
vi.mock('@/components/PdfFilePreview', () => ({ PdfFilePreview: ({ fileName }: { fileName: string }) => <div role="document">PDF: {fileName}</div> }))
import { RoomArtifactNotice } from './RoomArtifactNotice'
import { readPreviewBlob } from './RoomFilePreviewDialog'

const clients: QueryClient[] = []
beforeEach(() => {
    localStorage.clear()
    mocks.api.getRoomArtifactInfo.mockResolvedValue({ originalPath: '/offline-author/README.md', mimeType: 'application/octet-stream', size: 100 })
})
afterEach(() => {
    cleanup()
    for (const client of clients.splice(0)) client.clear()
    vi.resetAllMocks()
})
function renderArtifact(displayPath = 'README.md', artifactId = 'snapshot-a') {
    const event: RoomEvent = { id: 'event-a', roomId: 'room-a', seq: 123, kind: 'artifact_submitted',
        commandId: null, externalEventId: null, recipientIds: [], assignmentId: null, causeEventId: null,
        createdAt: 1, schemaVersion: 1,
        actor: { kind: 'worker', id: 'removed-original-author', displayName: 'Past Agent' },
        payload: { artifactId, displayPath } }
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } }); clients.push(client)
    const view = render(<QueryClientProvider client={client}><RoomArtifactNotice event={event} /></QueryClientProvider>)
    const details = view.container.querySelector('details')!
    fireEvent.click(details.querySelector('summary')!)
    return view
}

describe('retained Room artifact preview', () => {
    it('previews full >64KiB UTF-8 Markdown, source, and the identical downloaded snapshot without consulting the author path', async () => {
        const text = '# Snapshot README\n\n' + '正文记录。'.repeat(6000) + '\n\n## FULL-TEXT-END-MARKER\n\n[local](../private/README.md)\n'
        expect(new TextEncoder().encode(text).length).toBeGreaterThan(65536)
        const blob = new Blob([text], { type: 'application/octet-stream' })
        mocks.api.downloadRoomArtifact.mockResolvedValue(blob)
        renderArtifact()
        const preview = await screen.findByRole('button', { name: 'Preview' })
        expect(screen.getByRole('button', { name: 'Download' })).toBeInTheDocument()
        fireEvent.click(preview)
        const dialog = await screen.findByRole('dialog')
        await within(dialog).findByRole('heading', { name: 'FULL-TEXT-END-MARKER' })
        expect(within(dialog).getByRole('heading', { name: 'Snapshot README' })).toBeInTheDocument()
        fireEvent.click(within(dialog).getByRole('button', { name: 'Source' }))
        expect(dialog.querySelector('pre')?.textContent).toBe(text)
        fireEvent.click(within(dialog).getByRole('button', { name: 'Download' }))
        await waitFor(() => expect(mocks.download).toHaveBeenCalledWith('README.md', blob))
        expect(mocks.download.mock.calls[0][1]).toBe(blob)
        expect(mocks.api.downloadRoomArtifact).toHaveBeenCalledExactlyOnceWith('room-a', 'snapshot-a')
        expect(mocks.api.readNativeRoomFile).not.toHaveBeenCalled()
        expect(dialog.querySelector('a[href^="file:"]')).toBeNull()
        fireEvent.click(within(dialog).getByRole('button', { name: 'Preview' }))
        await within(dialog).findByRole('heading', { name: 'FULL-TEXT-END-MARKER' })
        fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }))
        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    })

    it('handles extensionless README and UTF-8 BOM safely without executing HTML or fetching local links/images', async () => {
        mocks.api.downloadRoomArtifact.mockResolvedValue(new Blob(['\uFEFF# BOM README\n\n<script>window.pwned=true</script>\n\n<img src="/private.png" onerror="alert(1)">\n\n[bad](javascript:alert(1))\n\n![remote](https://example.test/private.png)\n\n[local](README.md)'], { type: 'application/octet-stream' }))
        renderArtifact('README')
        fireEvent.click(await screen.findByRole('button', { name: 'Preview' }))
        const dialog = await screen.findByRole('dialog')
        await within(dialog).findByRole('heading', { name: 'BOM README' })
        expect(dialog.querySelector('script, img, a[href^="javascript:"], a[href^="file:"]')).toBeNull()
        expect(mocks.api.readNativeRoomFile).not.toHaveBeenCalled()
    })

    it('reports invalid UTF-8 explicitly and preserves the exact original bytes for Download', async () => {
        const blob = new Blob([new Uint8Array([0x23, 0x20, 0xc3, 0x28])], { type: 'text/markdown' })
        mocks.api.downloadRoomArtifact.mockResolvedValue(blob)
        renderArtifact()
        fireEvent.click(await screen.findByRole('button', { name: 'Preview' }))
        const dialog = await screen.findByRole('dialog')
        expect(await within(dialog).findByRole('alert')).toHaveTextContent('Unable to preview this file as UTF-8 text')
        expect(dialog.textContent).not.toContain('\uFFFD')
        fireEvent.click(within(dialog).getByRole('button', { name: 'Download' }))
        await waitFor(() => expect(mocks.download).toHaveBeenCalledWith('README.md', blob))
    })

    it.each(['Saved file is unavailable', 'Forbidden'])('shows %s without a live-file fallback and allows closing', async message => {
        mocks.api.downloadRoomArtifact.mockRejectedValue(new Error(message))
        renderArtifact()
        fireEvent.click(await screen.findByRole('button', { name: 'Preview' }))
        const dialog = await screen.findByRole('dialog')
        expect(await within(dialog).findByRole('alert')).toHaveTextContent(message)
        expect(mocks.api.readNativeRoomFile).not.toHaveBeenCalled()
        fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }))
        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    })

    it('keeps authorized snapshot preview and download available when original-path info is forbidden', async () => {
        const blob = new Blob(['# Retained snapshot'], { type: 'text/markdown' })
        mocks.api.getRoomArtifactInfo.mockRejectedValue(new Error('Forbidden'))
        mocks.api.downloadRoomArtifact.mockResolvedValue(blob)
        renderArtifact()
        await screen.findByText('File details unavailable.')
        fireEvent.click(screen.getByRole('button', { name: 'Preview' }))
        const dialog = await screen.findByRole('dialog')
        await within(dialog).findByRole('heading', { name: 'Retained snapshot' })
        expect(dialog.textContent).not.toContain('/offline-author')
        fireEvent.click(within(dialog).getByRole('button', { name: 'Download' }))
        await waitFor(() => expect(mocks.download).toHaveBeenCalledWith('README.md', blob))
    })

    it('recovers from a failed card download and keeps a successful preview visible if saving later fails', async () => {
        const text = '# Recovered snapshot\n\nComplete content'
        mocks.api.downloadRoomArtifact.mockRejectedValueOnce(new Error('Temporary download failure'))
            .mockResolvedValue(new Blob([text], { type: 'text/markdown' }))
        renderArtifact()
        fireEvent.click(await screen.findByRole('button', { name: 'Download' }))
        await screen.findByText('Temporary download failure')
        fireEvent.click(screen.getByRole('button', { name: 'Preview' }))
        const dialog = await screen.findByRole('dialog')
        await within(dialog).findByRole('heading', { name: 'Recovered snapshot' })
        expect(within(dialog).queryByText('Temporary download failure')).toBeNull()
        mocks.download.mockImplementationOnce(() => { throw new Error('Browser could not save the file') })
        fireEvent.click(within(dialog).getByRole('button', { name: 'Download' }))
        expect(await within(dialog).findByRole('alert')).toHaveTextContent('Browser could not save the file')
        expect(within(dialog).getByRole('heading', { name: 'Recovered snapshot' })).toBeInTheDocument()
        fireEvent.click(within(dialog).getByRole('button', { name: 'Source' }))
        expect(dialog.querySelector('pre')?.textContent).toBe(text)
    })

    it('keeps unsupported binary downloadable and reuses the shared PDF renderer', async () => {
        mocks.api.downloadRoomArtifact.mockResolvedValue(new Blob([new Uint8Array([0, 255])]))
        const view = renderArtifact('archive.bin')
        fireEvent.click(await screen.findByRole('button', { name: 'Preview' }))
        let dialog = await screen.findByRole('dialog')
        await within(dialog).findByText('Binary file. Use Download to open it.')
        expect(within(dialog).getByRole('button', { name: 'Download' })).toBeInTheDocument()
        view.unmount()
        mocks.api.downloadRoomArtifact.mockResolvedValue(new Blob(['%PDF-1.7'], { type: 'application/pdf' }))
        renderArtifact('paper.pdf', 'snapshot-pdf')
        fireEvent.click(await screen.findByRole('button', { name: 'Preview' }))
        dialog = await screen.findByRole('dialog')
        expect(await within(dialog).findByRole('document')).toHaveTextContent('PDF: paper.pdf')
    })

    it('base64-encodes every byte of a complete Blob', async () => {
        expect(await readPreviewBlob(new Blob([new Uint8Array([0, 1, 127, 128, 255])]))).toBe('AAF/gP8=')
    })
})
