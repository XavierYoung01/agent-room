import { StrictMode, type ReactNode } from 'react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import SharePage from './index'

const navigateMock = vi.fn()
const searchMock = vi.fn<() => Record<string, string | undefined>>(() => ({}))
const putMock = vi.fn(), getMock = vi.fn(), deleteMock = vi.fn()
const apiMock = vi.hoisted(() => ({ getRooms: vi.fn(), postRoomMessage: vi.fn(), uploadRoomImage: vi.fn() }))
vi.mock('@tanstack/react-router', () => ({ useNavigate: () => navigateMock, useSearch: () => searchMock() }))
vi.mock('@/lib/app-context', () => ({ useAppContext: () => ({ api: apiMock }) }))
vi.mock('@/lib/shareTransfer', async () => {
    const actual = await vi.importActual<typeof import('@/lib/shareTransfer')>('@/lib/shareTransfer')
    return { ...actual, putShareTransfer: (...args: unknown[]) => putMock(...args), getShareTransfer: (...args: unknown[]) => getMock(...args), deleteShareTransfer: (...args: unknown[]) => deleteMock(...args) }
})
function renderPage(children: ReactNode = <SharePage />) {
    return render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{children}</QueryClientProvider>)
}
const payload = { title: 'Title', text: 'note', url: 'https://example.com', files: [], createdAt: 1 }

describe('Room share target', () => {
    beforeEach(() => {
        navigateMock.mockReset(); searchMock.mockReset().mockReturnValue({}); putMock.mockReset(); getMock.mockReset(); deleteMock.mockReset().mockResolvedValue(undefined)
        apiMock.getRooms.mockReset().mockResolvedValue({ rooms: [{ id: 'room-a', name: 'Room A' }], deletedRooms: [] })
        apiMock.postRoomMessage.mockReset().mockResolvedValue({ inserted: true }); apiMock.uploadRoomImage.mockReset()
        window.history.replaceState(null, '', '/share')
    })
    it('returns to Rooms when no share is present', async () => {
        renderPage()
        expect(await screen.findByText('No shared item was provided.')).toBeInTheDocument()
        fireEvent.click(screen.getByRole('button', { name: 'Back to Rooms' }))
        expect(navigateMock).toHaveBeenCalledWith({ to: '/rooms' })
    })
    it('ingests a deep link once without putting content in the URL', async () => {
        window.history.replaceState(null, '', '/share#text=shared%20note')
        putMock.mockResolvedValue('transfer-a')
        renderPage(<StrictMode><SharePage /></StrictMode>)
        await waitFor(() => expect(navigateMock).toHaveBeenCalledWith({ to: '/share', search: { id: 'transfer-a' }, replace: true }))
        expect(putMock).toHaveBeenCalledTimes(1)
        expect(window.location.hash).toBe('')
    })
    it('sends an existing transfer only to a selected Room, never a new Session', async () => {
        searchMock.mockReturnValue({ id: 'transfer-a' }); getMock.mockResolvedValue(payload)
        renderPage()
        expect(await screen.findByRole('textbox', { name: 'Shared message' })).toHaveValue('Title\nnote\nhttps://example.com')
        expect(screen.getByRole('combobox', { name: 'Share to Room' })).toHaveTextContent('Room A')
        expect(screen.queryByText('New Session')).toBeNull()
        fireEvent.click(screen.getByRole('button', { name: 'Share' }))
        await waitFor(() => expect(apiMock.postRoomMessage).toHaveBeenCalledWith('room-a', expect.objectContaining({ text: 'Title\nnote\nhttps://example.com', recipientIds: [], imageIds: [] })))
        expect(deleteMock).toHaveBeenCalledWith('transfer-a')
        expect(navigateMock).toHaveBeenCalledWith({ to: '/rooms/$roomId', params: { roomId: 'room-a' }, replace: true })
    })
    it('blocks unsupported files before any Room write', async () => {
        searchMock.mockReturnValue({ id: 'transfer-a' })
        getMock.mockResolvedValue({ ...payload, files: [{ name: 'notes.pdf', type: 'application/pdf', blob: new Blob(['x']) }] })
        renderPage()
        expect(await screen.findByText(/Only PNG, JPEG and WebP/)).toBeInTheDocument()
        expect(screen.getByRole('button', { name: 'Share' })).toBeDisabled()
        expect(apiMock.postRoomMessage).not.toHaveBeenCalled()
    })
    it('uploads a supported image and never retries an uncertain Room write automatically', async () => {
        searchMock.mockReturnValue({ id: 'transfer-a' })
        getMock.mockResolvedValue({ ...payload, files: [{ name: 'photo.png', type: 'image/png', blob: new Blob(['png'], { type: 'image/png' }) }] })
        apiMock.uploadRoomImage.mockResolvedValue({ id: 'image-a' })
        apiMock.postRoomMessage.mockRejectedValue(new Error('Connection lost'))
        renderPage()
        fireEvent.click(await screen.findByRole('button', { name: 'Share' }))
        await waitFor(() => expect(apiMock.postRoomMessage).toHaveBeenCalledWith('room-a', expect.objectContaining({ imageIds: ['image-a'] })))
        expect(await screen.findByText(/Check the Room before sending again/)).toBeInTheDocument()
        expect(screen.getByRole('button', { name: 'Share' })).toBeDisabled()
        expect(deleteMock).not.toHaveBeenCalled()
    })
})
