import { useRoomText } from '@/lib/room-ui'
import { useEffect, useState } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import { useInfiniteQuery } from '@tanstack/react-query'
import { useAppContext } from '@/lib/app-context'
import { ChoiceMultiSelect } from '@/components/ui/choice-multiselect'
import { SearchIcon } from '@/components/icons'

/** Search persisted messages, including cards outside the mounted timeline window. */
export function RoomMessageSearch({ roomId, onJump, triggerClassName }: {
    roomId: string
    onJump: (eventId: string) => void
    triggerClassName: string
}) {
    const rt = useRoomText()
    const { api } = useAppContext()
    const [open, setOpen] = useState(false)
    const [input, setInput] = useState('')
    const [keyword, setKeyword] = useState('')
    const [actorIds, setActorIds] = useState<string[]>([])
    useEffect(()=>{setInput('');setKeyword('');setActorIds([])},[roomId])
    useEffect(() => {
        const timer = window.setTimeout(() => setKeyword(input.trim()), 250)
        return () => window.clearTimeout(timer)
    }, [input])
    const speakers = useInfiniteQuery({ queryKey: ['room-message-speakers', roomId],
        queryFn: ({ pageParam }) => api.getRoomMessageSpeakers(roomId, pageParam ?? undefined),
        initialPageParam: null as string | null,
        getNextPageParam: page => page.nextAfterId ?? undefined,
        enabled: open, retry: false })
    const speakerOptions = speakers.data?.pages.flatMap(page => page.speakers)
        .sort((a, b) => a.displayName.localeCompare(b.displayName) || a.id.localeCompare(b.id)) ?? []
    const enabled = open && Boolean(keyword || actorIds.length)
    const search = useInfiniteQuery({
        queryKey: ['room-message-search', roomId, keyword, actorIds],
        queryFn: ({ pageParam }) => api.searchRoomMessages(roomId, { q: keyword,
            actorIds: actorIds.length ? actorIds : undefined, beforeSeq: pageParam ?? undefined }),
        initialPageParam: null as number | null,
        getNextPageParam: page => page.nextBeforeSeq ?? undefined,
        enabled,
        staleTime: 10_000
    })
    const results = search.data?.pages.flatMap(page => page.results) ?? []
    const scanned = search.data?.pages.reduce((sum, page) => sum + page.scannedCount, 0) ?? 0
    return <Dialog.Root open={open} onOpenChange={setOpen}>
        <Dialog.Trigger asChild><button type="button" aria-label={rt("Search messages")} title={rt("Search messages")} className={triggerClassName}><SearchIcon className="h-5 w-5" /></button></Dialog.Trigger>
        <Dialog.Portal>
            <Dialog.Overlay className="fixed inset-0 z-40 bg-black/45" />
            <Dialog.Content className="ui-centered-dialog fixed left-1/2 top-1/2 z-50 flex max-h-[min(85dvh,48rem)] w-[min(42rem,calc(100vw-1rem))] -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden ui-dialog ui-form p-5" aria-label={rt("Search room messages")}>
                <div className="flex items-start gap-3"><div className="min-w-0 flex-1"><Dialog.Title className="ui-dialog-title">{rt("Search messages")}</Dialog.Title><Dialog.Description className="text-xs text-[var(--app-hint)]">{rt("Search this Room's message text by speaker or keyword. Results are newest first.")}</Dialog.Description></div><Dialog.Close asChild><button type="button" aria-label={rt("Close search")} className="ui-icon-button">×</button></Dialog.Close></div>
                <div className="mt-3 grid gap-2 sm:grid-cols-[minmax(0,1fr)_12rem]">
                    <label className="min-w-0 text-xs font-semibold">{rt("Keyword")}<input autoFocus type="search" aria-label={rt("Message keyword")} value={input} maxLength={200} onChange={event => setInput(event.target.value)} placeholder={rt("Search message text")} className="ui-field mt-2" /></label>
                    <label className="min-w-0 text-xs font-semibold">{rt("Speakers")}<ChoiceMultiSelect label="Message speakers" values={actorIds} onChange={setActorIds} disabled={!speakers.data} placeholder={speakers.isPending?rt("Loading speakers…"):rt("Everyone")} options={speakerOptions.map(speaker=>({value:speaker.id,label:speaker.displayName}))} className="mt-2"/></label>
                </div>
                {speakers.hasNextPage ? <button type="button" disabled={speakers.isFetchingNextPage} onClick={() => void speakers.fetchNextPage()} className="mt-1 min-h-11 self-end text-xs font-semibold text-[var(--app-link)] disabled:opacity-50">{speakers.isFetchingNextPage ? rt("Loading speakers…") : rt("Load more speakers")}</button> : null}
                {speakers.isError ? <div role="alert" className="mt-2 flex items-center gap-2 text-xs text-red-600">{rt("Historical speakers are unavailable.")}<button type="button" onClick={() => void speakers.refetch()} className="min-h-11 underline">{rt("Retry")}</button></div> : null}
                <p className="mt-2 text-xs text-[var(--app-hint)]">{rt("Message bodies only; image contents, terminal transcripts and delivery receipts are not searched.")}</p>
                <div className="app-scroll-y mt-3 min-h-0 flex-1 overflow-y-auto border-t border-[var(--app-border)] pt-2" aria-label={rt("Message search results")}>
                    {!enabled ? <p className="py-4 text-center text-sm text-[var(--app-hint)]">{rt("Enter a keyword or choose a speaker.")}</p> : null}
                    {enabled && search.isPending ? <p role="status" className="py-4 text-center text-sm">{rt("Searching messages…")}</p> : null}
                    {enabled && search.isError ? <p role="alert" className="py-4 text-center text-sm text-red-600">{rt("Could not search this Room. Try again.")}</p> : null}
                    {enabled && search.isSuccess && results.length === 0 && !search.hasNextPage ? <p role="status" className="py-4 text-center text-sm text-[var(--app-hint)]">{rt("No matching messages in this Room.")}</p> : null}
                    {results.map(result => <button key={result.eventId} type="button" onClick={() => { setOpen(false); onJump(result.eventId) }} className="flex min-h-14 w-full min-w-0 flex-col gap-1 border-b border-[var(--app-border)] px-2 py-3 text-left text-sm hover:bg-[var(--app-subtle-bg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)]"><span className="flex w-full items-center gap-2"><strong className="min-w-0 flex-1 truncate">{result.actor.displayName}</strong><time className="shrink-0 text-xs text-[var(--app-hint)]">#{result.seq} · {new Date(result.createdAt).toLocaleDateString()}</time></span><span className="w-full break-words text-[var(--app-hint)]">{result.preview}{result.hasImages && result.preview !== 'Image message' ? ' · image' : ''}</span></button>)}
                    {enabled && search.hasNextPage ? <button type="button" disabled={search.isFetchingNextPage} onClick={() => void search.fetchNextPage()} className="my-2 min-h-11 w-full rounded-lg border border-[var(--app-border)] text-sm font-semibold text-[var(--app-link)] disabled:opacity-50">{search.isFetchingNextPage ? rt("Searching older messages…") : results.length ? rt("More results") : rt("Search older messages")}</button> : null}
                </div>
                {enabled && search.isSuccess ? <p role="status" className="mt-2 text-xs text-[var(--app-hint)]">{results.length} {results.length === 1 ? 'result' : 'results'} in {scanned} messages checked{search.hasNextPage ? rt("; older messages remain") : rt("; reached the start of this Room")}.</p> : null}
            </Dialog.Content>
        </Dialog.Portal>
    </Dialog.Root>
}
