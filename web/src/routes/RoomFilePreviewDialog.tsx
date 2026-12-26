import { useEffect, useId, useMemo, useState } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import { PdfFilePreview } from '@/components/PdfFilePreview'
import { useRoomText } from '@/lib/room-ui'
import { RoomMarkdown } from './RoomMarkdown'

const imageMime: Record<string, string> = {
    png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
    webp: 'image/webp', svg: 'image/svg+xml'
}

export function roomFilePreviewMime(path: string | null): string | undefined {
    const extension = path?.split('.').pop()?.toLowerCase()
    return extension === 'pdf' ? 'application/pdf' : imageMime[extension ?? '']
}

/** Convert the complete authenticated snapshot, without a text excerpt or a
 * live-path fallback. Download keeps the original Blob and its exact bytes. */
export function readPreviewBlob(blob: Blob): Promise<string> {
    return new Promise((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => {
            if (typeof reader.result !== 'string' || !reader.result.includes(',')) {
                reject(new Error('Unable to read this file for preview.'))
                return
            }
            resolve(reader.result.slice(reader.result.indexOf(',') + 1))
        }
        reader.onerror = () => reject(new Error('Unable to read this file for preview.'))
        reader.readAsDataURL(blob)
    })
}

function decodePreviewText(content: string): string | null {
    try {
        const bytes = Uint8Array.from(atob(content), character => character.charCodeAt(0))
        return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    } catch { return null }
}

/** Shared read-only renderer for retained Room snapshots and native files. */
export function RoomFilePreviewDialog({ path, content, mimeType, description, loading, error, downloadError, downloadBusy, onDownload, onClose }: {
    path: string | null
    content?: string
    mimeType?: string | null
    description?: string
    loading?: boolean
    error?: string | null
    downloadError?: string | null
    downloadBusy?: boolean
    onDownload?: () => void
    onClose: () => void
}) {
    const rt = useRoomText()
    const descriptionId = useId()
    const [source, setSource] = useState(false)
    const [copyStatus, setCopyStatus] = useState('')
    useEffect(() => { setSource(false); setCopyStatus('') }, [path, content])
    const filename = path?.split(/[/\\]/).pop() || 'file'
    const extension = filename.split('.').pop()?.toLowerCase()
    const mime = mimeType?.split(';')[0].trim().toLowerCase()
    const pdf = extension === 'pdf' || mime === 'application/pdf'
    const image = imageMime[extension ?? '']
    const markdown = extension === 'md' || extension === 'markdown' || /^readme$/i.test(filename) || mime === 'text/markdown'
    const decoded = useMemo(() => content !== undefined && !pdf && !image ? decodePreviewText(content) : null, [content, pdf, image])
    const text = decoded !== null && !decoded.includes('\0') ? decoded : null
    return <Dialog.Root open={path !== null} onOpenChange={open => { if (!open) onClose() }}><Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-[60] bg-black/60" />
        <Dialog.Content aria-describedby={description ? descriptionId : undefined} className="fixed inset-4 z-[70] flex min-h-0 flex-col rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] p-4 shadow-xl sm:inset-12">
            <div className="flex shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-2">
                <Dialog.Title className="max-h-24 w-full min-w-0 select-text overflow-auto break-all text-sm font-semibold sm:w-auto sm:flex-1" title={path ?? undefined}>{path}</Dialog.Title>
                <div className="flex w-full max-w-full shrink-0 flex-wrap justify-end gap-2 sm:w-auto">
                    {markdown && text !== null ? <button type="button" className="ui-button" aria-pressed={source} onClick={() => setSource(value => !value)}>{source ? rt('Preview') : rt('Source')}</button> : null}
                    {path?.startsWith('/') && onDownload ? <button type="button" className="ui-button" onClick={async () => {
                        try { await navigator.clipboard.writeText(path); setCopyStatus(rt('Path copied')) }
                        catch { setCopyStatus(rt('Could not copy the path')) }
                    }}>{rt('Copy path')}</button> : null}
                    {onDownload ? <button type="button" className="ui-button" disabled={downloadBusy} onClick={onDownload}>{downloadBusy ? rt('Loading…') : rt('Download')}</button> : null}
                    <Dialog.Close className="ui-button">{rt('Close')}</Dialog.Close>
                </div>
            </div>
            {description ? <Dialog.Description id={descriptionId} className="mt-2 shrink-0 text-xs text-[var(--app-hint)]">{description}</Dialog.Description> : null}
            <div className="mt-3 min-h-0 flex-1 overflow-auto rounded-md border border-[var(--app-border)] p-3">
                {loading ? <p role="status">{rt('Loading file…')}</p> : error ? <p role="alert">{error}</p>
                    : pdf && content !== undefined ? <PdfFilePreview key={path} content={content} fileName={filename} />
                    : image && content !== undefined ? <img src={`data:${image};base64,${content}`} alt={filename} className="max-h-full max-w-full object-contain" />
                    : markdown && content !== undefined && text === null ? <p role="alert">{rt('Unable to preview this file as UTF-8 text. Use Download to open it.')}</p>
                    : text !== null ? markdown && !source ? <div className="ui-chat-copy"><RoomMarkdown text={text} /></div> : <pre className="whitespace-pre-wrap break-words font-mono text-xs">{text}</pre>
                    : <p role="status">{rt('Binary file. Use Download to open it.')}</p>}
            </div>
            {copyStatus && <p role="status" className="mt-2 text-xs">{copyStatus}</p>}
            {downloadError ? <p role="alert" className="mt-2 text-xs">{downloadError}</p> : null}
        </Dialog.Content>
    </Dialog.Portal></Dialog.Root>
}
