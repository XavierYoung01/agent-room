import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
const fixture = vi.hoisted(() => {
    const cancel = vi.fn()
    const render = vi.fn(() => ({ promise: Promise.resolve(), cancel }))
    const page = { getViewport: ({ scale }: { scale: number }) => ({ width: 600 * scale, height: 800 * scale }), render }
    const getPage = vi.fn(async () => page)
    const destroy = vi.fn(async () => {})
    const getDocument = vi.fn((_options: { data: Uint8Array; isEvalSupported: boolean }) => ({ promise: Promise.resolve({ numPages: 2, getPage }), destroy }))
    return { cancel, render, getPage, destroy, getDocument }
})
vi.mock('pdfjs-dist', () => ({ version: '5.4.624', GlobalWorkerOptions: {}, getDocument: fixture.getDocument }))
vi.mock('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({ default: '/assets/pdf.worker.mjs' }))
import { PdfFilePreview } from './PdfFilePreview'
vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })

beforeEach(() => vi.clearAllMocks())

describe('PDF canvas preview', () => {
    it('renders authenticated binary bytes with a local worker and supports page two and zoom', async () => {
        render(<PdfFilePreview content={btoa('%PDF-1.7\nfixture')} fileName="paper.pdf" />)
        await waitFor(() => expect(fixture.render).toHaveBeenCalled())
        await waitFor(() => expect(screen.queryByRole('status')).toBeNull())
        expect(Array.from(fixture.getDocument.mock.calls[0]![0].data)).toEqual(Array.from(new TextEncoder().encode('%PDF-1.7\nfixture')))
        expect(fixture.getDocument.mock.calls[0]![0].isEvalSupported).toBe(false)
        expect(screen.getByLabelText('Previous PDF page')).toBeDisabled()
        fireEvent.click(screen.getByLabelText('Next PDF page'))
        await waitFor(() => expect(fixture.getPage).toHaveBeenLastCalledWith(2))
        expect(screen.getByText('2 / 2')).toBeTruthy()
        expect(screen.getByLabelText('Next PDF page')).toBeDisabled()
        fireEvent.click(screen.getByLabelText('Zoom in PDF'))
        expect(screen.getByText('125%')).toBeTruthy()
        await waitFor(() => expect(screen.queryByRole('status')).toBeNull())
    })

    it('destroys the worker document when the preview closes', async () => {
        const view = render(<PdfFilePreview content={btoa('%PDF-test')} fileName="paper.pdf" />)
        await waitFor(() => expect(fixture.render).toHaveBeenCalled())
        view.unmount()
        expect(fixture.destroy).toHaveBeenCalledTimes(1)
        expect(fixture.cancel).toHaveBeenCalled()
    })

    it('keeps download guidance visible when PDF parsing fails', async () => {
        fixture.getDocument.mockImplementationOnce(() => ({ promise: Promise.reject(new Error('Invalid PDF')), destroy: fixture.destroy }))
        render(<PdfFilePreview content={btoa('invalid')} fileName="bad.pdf" />)
        expect(await screen.findByRole('alert')).toHaveTextContent('Use Download to open it.')
    })
})
