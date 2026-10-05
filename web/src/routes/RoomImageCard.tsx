import { useEffect, useState } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import type { RoomImage } from '@hapi/protocol/rooms'
import { useAppContext } from '@/lib/app-context'

export function RoomImageCard({ image }: { image: RoomImage }) {
    const { api } = useAppContext()
    const [url, setUrl] = useState<string | null>(null)
    const [error, setError] = useState(false)
    useEffect(() => {
        let live = true
        setError(false)
        setUrl(null)
        api.roomImageBlob(image).then(blob => {
            if (!live) return
            setUrl(URL.createObjectURL(blob))
        }).catch(() => { if (live) setError(true) })
        return () => { live = false }
    }, [api, image.id, image.sha256])
    useEffect(() => () => { if (url) URL.revokeObjectURL(url) }, [url])
    const label = `Room image: ${image.originalName || 'image'}, ${image.width} by ${image.height} pixels`
    const scale = Math.min(1, 256 / image.width, 256 / image.height)
    const reservedSize = { width: Math.max(96, Math.round(image.width * scale)), minHeight: Math.round(image.height * scale) + 28 }
    if (error) return <span role="status" style={reservedSize} className="flex max-w-full items-center rounded-lg border border-amber-500/30 p-3 text-xs text-amber-700 dark:text-amber-300">Image unavailable or access revoked.</span>
    if (!url) return <span role="status" style={reservedSize} className="flex max-w-full items-center rounded-lg border border-[var(--app-border)] p-3 text-xs text-[var(--app-hint)]">Loading image…</span>
    return <Dialog.Root>
        <Dialog.Trigger asChild><button type="button" aria-label={`View ${label}`} className="max-w-full overflow-hidden rounded-lg border border-[var(--app-border)] text-left focus-visible:ring-2 focus-visible:ring-blue-500"><img src={url} alt={label} loading="lazy" className="max-h-64 max-w-64 object-contain" /><span className="block truncate px-2 py-1 text-[11px] text-[var(--app-hint)]">{image.originalName || 'Image'} · {image.width}×{image.height}</span></button></Dialog.Trigger>
        <Dialog.Portal><Dialog.Overlay className="fixed inset-0 z-50 bg-black/80" /><Dialog.Content aria-label={label} className="fixed inset-4 z-50 flex flex-col items-center justify-center gap-3 overflow-auto rounded-xl bg-[var(--app-dialog-bg)] p-3 sm:inset-10"><Dialog.Title className="text-sm font-semibold">{label}</Dialog.Title><img src={url} alt={label} className="max-h-[80vh] max-w-full object-contain" /><Dialog.Close className="rounded-lg border border-[var(--app-border)] px-3 py-2 text-sm">Close image</Dialog.Close></Dialog.Content></Dialog.Portal>
    </Dialog.Root>
}
