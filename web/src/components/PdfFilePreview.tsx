import { useEffect, useRef, useState } from 'react'
import { useRoomText } from '@/lib/room-ui'
import type { PDFDocumentLoadingTask, PDFDocumentProxy, RenderTask } from 'pdfjs-dist'

let pdfModule: Promise<typeof import('pdfjs-dist')> | undefined
async function loadPdfModule() {
    pdfModule ??= import('pdfjs-dist').then(pdf => {
        pdf.GlobalWorkerOptions.workerSrc = `${import.meta.env.BASE_URL}assets/pdfjs/${pdf.version}/pdf.worker.min.mjs`
        return pdf
    })
    return pdfModule
}

/** Render authenticated PDF bytes locally, including browsers without a native PDF plugin. */
export function PdfFilePreview({ content, fileName }: { content: string; fileName: string }) {
    const rt = useRoomText()
    const host = useRef<HTMLDivElement>(null)
    const canvas = useRef<HTMLCanvasElement>(null)
    const [document, setDocument] = useState<PDFDocumentProxy | null>(null)
    const [pageNumber, setPageNumber] = useState(1)
    const [width, setWidth] = useState(640)
    const [zoom, setZoom] = useState(1)
    const [rendering, setRendering] = useState(true)
    const [renderedPage, setRenderedPage] = useState<number | null>(null)
    const [error, setError] = useState<string | null>(null)

    useEffect(() => {
        let active = true
        let task: PDFDocumentLoadingTask | undefined
        setDocument(null)
        setPageNumber(1)
        setRenderedPage(null)
        setZoom(1)
        setRendering(true)
        setError(null)
        void loadPdfModule().then(async pdf => {
            if (!active) return
            const binary = atob(content)
            const bytes = Uint8Array.from(binary, character => character.charCodeAt(0))
            task = pdf.getDocument({
                data: bytes,
                isEvalSupported: false,
                cMapUrl: `${import.meta.env.BASE_URL}assets/pdfjs/${pdf.version}/cmaps/`,
                cMapPacked: true,
                standardFontDataUrl: `${import.meta.env.BASE_URL}assets/pdfjs/${pdf.version}/standard_fonts/`,
                wasmUrl: `${import.meta.env.BASE_URL}assets/pdfjs/${pdf.version}/wasm/`
            })
            const loaded = await task.promise
            if (active) setDocument(loaded)
        }).catch(() => {
            if (active) setError('Unable to preview this PDF. Use Download to open it.')
        })
        return () => {
            active = false
            void task?.destroy().catch(() => {})
        }
    }, [content])

    useEffect(() => {
        const element = host.current
        if (!element) return
        const measure = () => setWidth(Math.max(1, element.clientWidth))
        measure()
        const observer = new ResizeObserver(measure)
        observer.observe(element)
        return () => observer.disconnect()
    }, [])

    useEffect(() => {
        if (!document || !canvas.current) return
        let active = true
        let task: RenderTask | undefined
        const target = canvas.current
        setRendering(true)
        setError(null)
        void document.getPage(pageNumber).then(async page => {
            if (!active) return
            const natural = page.getViewport({ scale: 1 })
            const viewport = page.getViewport({ scale: width / natural.width * zoom })
            // Bound bitmap memory on large pages while preserving HiDPI text.
            const pixelRatio = Math.min(window.devicePixelRatio || 1, 2,
                Math.sqrt(16_000_000 / (viewport.width * viewport.height)))
            target.width = Math.max(1, Math.floor(viewport.width * pixelRatio))
            target.height = Math.max(1, Math.floor(viewport.height * pixelRatio))
            target.style.width = `${viewport.width}px`
            target.style.height = `${viewport.height}px`
            task = page.render({
                canvas: target,
                viewport,
                transform: pixelRatio === 1 ? undefined : [pixelRatio, 0, 0, pixelRatio, 0, 0]
            })
            await task.promise
            if (active) {
                setRenderedPage(pageNumber)
                setRendering(false)
            }
        }).catch(() => {
            if (active) setError('Unable to render this PDF page. Use Download to open it.')
        })
        return () => {
            active = false
            task?.cancel()
        }
    }, [document, pageNumber, width, zoom])

    return <div ref={host} className="flex min-w-0 flex-col gap-3" aria-label={`${rt("PDF preview")}: ${fileName}`}>
        {document ? <div className="flex shrink-0 flex-wrap items-center justify-center gap-2">
            <button type="button" className="ui-button" aria-label={rt("Previous PDF page")} disabled={pageNumber === 1} onClick={() => setPageNumber(value => value - 1)}>{rt("Previous")}</button>
            <span className="text-sm" aria-live="polite">{pageNumber} / {document.numPages}</span>
            <button type="button" className="ui-button" aria-label={rt("Next PDF page")} disabled={pageNumber === document.numPages} onClick={() => setPageNumber(value => value + 1)}>{rt("Next")}</button>
            <button type="button" className="ui-button" aria-label={rt("Zoom out PDF")} disabled={zoom <= 0.5} onClick={() => setZoom(value => Math.max(0.5, value - 0.25))}>-</button>
            <span className="text-xs">{Math.round(zoom * 100)}%</span>
            <button type="button" className="ui-button" aria-label={rt("Zoom in PDF")} disabled={zoom >= 3} onClick={() => setZoom(value => Math.min(3, value + 0.25))}>+</button>
        </div> : null}
        {error ? <p role="alert">{rt(error)}</p> : !document || rendering || renderedPage !== pageNumber ? <p role="status">{rt("Loading PDF…")}</p> : null}
        <div className="overflow-auto" aria-busy={rendering || renderedPage !== pageNumber}>
            <canvas ref={canvas} data-rendered-page={renderedPage} aria-label={`${fileName}, page ${pageNumber}`} className="mx-auto bg-white" style={{ visibility: document && !error && !rendering && renderedPage === pageNumber ? 'visible' : 'hidden' }} />
        </div>
    </div>
}
