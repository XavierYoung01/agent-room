import { useRoomText } from '@/lib/room-ui'
import { useRef, useState, useEffect } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import type { ApiClient } from '@/api/client'

type Props = { api: ApiClient; machineId: string; home?: string; value: string; onChange: (path: string) => void; roomId?: string }
const parent = (path: string) => path.replace(/\/+$/, '').split('/').slice(0, -1).join('/') || '/'
const folderName = (path: string) => path.replace(/\/$/, '').split('/').pop() || '/'
function FolderIcon() { return <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" className="h-4 w-4 shrink-0 text-[var(--app-hint)]"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v10H3Z" strokeLinejoin="round"/></svg> }

/** Browsing is temporary; only Choose folder changes the confirmed working directory. */
export function RoomDirectoryPicker({ api, machineId, home, value, onChange, roomId }: Props) {
    const rt = useRoomText()
    const [open, setOpen] = useState(false), [path, setPath] = useState('')
    const [directories, setDirectories] = useState<string[]>([]), [loading, setLoading] = useState(false)
    const [error, setError] = useState<string | null>(null), [retry, setRetry] = useState(0)
    const opened = useRef(false)
    const navigate = (next: string) => { setLoading(true); setError(null); setPath(next) }
    useEffect(() => {
        if (!open || !path || !machineId) return
        let cancelled = false
        setLoading(true); setError(null); setDirectories([])
        const request = roomId
            ? api.nativeRoom<{ directories: string[] }>(roomId, `directories?machineId=${encodeURIComponent(machineId)}&path=${encodeURIComponent(path)}`)
            : api.listMachineDirectory(machineId, path).then(result => {
                if (!result.success) throw new Error(result.error || 'Cannot open this folder')
                return { directories: (result.entries ?? []).filter(entry => entry.type === 'directory').map(entry => entry.name) }
            })
        void request.then(result => {
            if (!cancelled) setDirectories([...new Set(result.directories.filter(name => name && name !== '.' && name !== '..' && !name.includes('/') && !name.includes('\0')))].sort((a, b) => a.localeCompare(b)))
        }).catch(reason => { if (!cancelled) setError(reason instanceof Error ? reason.message : String(reason)) })
          .finally(() => { if (!cancelled) setLoading(false) })
        return () => { cancelled = true }
    }, [open, path, machineId, api, roomId, retry])
    return <Dialog.Root open={open} onOpenChange={setOpen}>
        <Dialog.Trigger asChild><button type="button" className="ui-field flex min-w-0 items-center gap-2 text-left" disabled={!machineId || !home}
            aria-label={rt("Browse working directory")} onClick={() => { navigate(opened.current && value ? value : home!); opened.current = true }}>
            <FolderIcon/><span className="min-w-0 flex-1 truncate" title={value}>{value || 'Choose a folder'}</span><span aria-hidden="true">›</span>
        </button></Dialog.Trigger>
        <Dialog.Portal><Dialog.Overlay className="fixed inset-0 z-[70] bg-black/50"/>
            <Dialog.Content aria-describedby={undefined} className="ui-dialog ui-centered-dialog fixed left-1/2 top-1/2 z-[80] flex max-h-[calc(100dvh-2rem)] w-[min(92vw,32rem)] -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden">
                <Dialog.Title className="ui-dialog-title px-4 pt-4">{rt("Choose a folder")}</Dialog.Title>
                <div className="mt-3 flex min-w-0 items-center gap-2 border-y border-[var(--app-border)] px-3 py-2">
                    <button type="button" className="ui-icon-button shrink-0" aria-label={rt("Parent directory")} disabled={path === '/'} onClick={() => navigate(parent(path))}>↑</button>
                    <span className="min-w-0 flex-1 truncate text-xs" title={path} aria-label={rt("Current directory")}>{path}</span>
                    <button type="button" className="ui-button ui-button-ghost" onClick={() => navigate(home!)}>{rt("Home")}</button>
                </div>
                <div className="app-scroll-y min-h-40 overflow-y-auto p-2" aria-label={rt("Directory folders")}>
                    {loading ? <p role="status" className="p-2 text-xs text-[var(--app-hint)]">{rt("Loading…")}</p> : null}
                    {error ? <div className="p-2"><p role="alert" className="text-xs text-red-600">{error}</p><button type="button" className="ui-button mt-2" onClick={() => setRetry(n => n + 1)}>{rt("Retry")}</button></div> : null}
                    {!loading && !error && !directories.length ? <p className="p-2 text-xs text-[var(--app-hint)]">{rt("No subfolders")}</p> : null}
                    {!loading && !error ? directories.map(name => <button key={name} type="button" aria-label={`Open folder ${name}`} className="flex min-h-10 w-full min-w-0 items-center gap-2 rounded-md px-2 text-left text-sm hover:bg-[var(--app-subtle-bg)] focus-visible:ring-2 focus-visible:ring-[var(--app-link)]"
                        onClick={() => navigate(`${path.replace(/\/$/, '')}/${name}`)}><FolderIcon/><span className="min-w-0 flex-1 truncate">{name}</span><span aria-hidden="true" className="text-[var(--app-hint)]">›</span></button>) : null}
                </div>
                <footer className="flex shrink-0 justify-end gap-2 border-t border-[var(--app-border)] p-3"><Dialog.Close className="ui-button">{rt("Cancel")}</Dialog.Close><button type="button" className="ui-button ui-button-primary" disabled={loading || Boolean(error) || !path} onClick={() => { onChange(path); setOpen(false) }}>{rt("Choose folder")}</button></footer>
            </Dialog.Content>
        </Dialog.Portal>
    </Dialog.Root>
}
