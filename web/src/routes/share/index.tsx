import { useEffect, useRef, useState } from 'react'
import { useNavigate, useSearch } from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import { useAppContext } from '@/lib/app-context'
import { queryKeys } from '@/lib/query-keys'
import { ChoiceSelect } from '@/components/ui/choice-select'
import {
    buildSharePayloadFromDeepLink,
    deleteShareTransfer,
    getShareTransfer,
    hasShareDeepLinkContent,
    parseShareHash,
    putShareTransfer,
    scrubShareHashFromLocation,
    type ShareTransferPayload,
} from '@/lib/shareTransfer'

const imageTypes = new Set(['image/png', 'image/jpeg', 'image/webp'])

function shareText(payload: ShareTransferPayload): string {
    return [payload.title, payload.text, payload.url].filter((part, index, all) =>
        part.trim() && all.findIndex(other => other.trim() === part.trim()) === index,
    ).join('\n')
}

/** The operating-system share target is a Room action, never a global Session picker. */
export default function SharePage() {
    const { api } = useAppContext()
    const navigate = useNavigate()
    const search = useSearch({ from: '/share' })
    const [deepLink] = useState(() => parseShareHash(typeof window === 'undefined' ? '' : window.location.hash))
    const ingestRef = useRef<Promise<string> | null>(null)
    const commandId = useRef(crypto.randomUUID())
    const [payload, setPayload] = useState<ShareTransferPayload | null>(null)
    const [text, setText] = useState('')
    const [roomId, setRoomId] = useState('')
    const [error, setError] = useState<string | null>(null)
    const [sending, setSending] = useState(false)
    const [attempted, setAttempted] = useState(false)
    const rooms = useQuery({ queryKey: queryKeys.rooms, queryFn: () => api.getRooms() })
    const availableRooms = rooms.data?.rooms ?? []

    useEffect(() => {
        if (!roomId && availableRooms[0]) setRoomId(availableRooms[0].id)
    }, [availableRooms, roomId])

    useEffect(() => {
        let active = true
        if (search.error === 'ingest') { setError('The shared item could not be saved.'); return }
        if (search.id) {
            scrubShareHashFromLocation()
            void getShareTransfer(search.id).then(item => {
                if (!active) return
                if (!item) { setError('This shared item has expired.'); return }
                setPayload(item)
                setText(shareText(item))
            }).catch(() => { if (active) setError('The shared item could not be opened.') })
            return () => { active = false }
        }
        scrubShareHashFromLocation()
        if (!hasShareDeepLinkContent(deepLink)) { setError('No shared item was provided.'); return }
        ingestRef.current ??= buildSharePayloadFromDeepLink(deepLink).then(putShareTransfer)
        void ingestRef.current.then(id => {
            if (active) void navigate({ to: '/share', search: { id }, replace: true })
        }).catch(() => { if (active) setError('The shared item could not be saved.') })
        return () => { active = false }
    }, [search.id, search.error, deepLink, navigate])

    const unsupported = payload?.files.filter(file => !imageTypes.has(file.type)) ?? []
    const send = async () => {
        if (!payload || !roomId || !search.id || attempted || unsupported.length || payload.files.length > 4) return
        setAttempted(true)
        setSending(true)
        setError(null)
        try {
            const imageIds: string[] = []
            for (const file of payload.files) {
                const image = await api.uploadRoomImage(roomId, new File([file.blob], file.name, { type: file.type }))
                imageIds.push(image.id)
            }
            await api.postRoomMessage(roomId, { commandId: commandId.current, text, imageIds, recipientIds: [] })
            await deleteShareTransfer(search.id)
            void navigate({ to: '/rooms/$roomId', params: { roomId }, replace: true })
        } catch (cause) {
            setError(`${cause instanceof Error ? cause.message : String(cause)} Check the Room before sending again; the result may be uncertain.`)
        } finally {
            setSending(false)
        }
    }

    return <main className="mx-auto flex h-full max-w-xl flex-col gap-4 overflow-y-auto p-4 text-[var(--app-fg)]">
        <h1 className="text-lg font-semibold">Share to a Room</h1>
        {error ? <p role="alert" className="text-sm text-red-700">{error}</p> : null}
        {!payload && !error ? <p role="status">Loading shared item…</p> : null}
        {payload ? <>
            <label className="text-sm">Room
                <ChoiceSelect label="Share to Room" value={roomId} options={availableRooms.map(room=>({value:room.id,label:room.name}))} onChange={setRoomId} className="mt-1"/>
            </label>
            <label className="text-sm">Message
                <textarea aria-label="Shared message" className="ui-field mt-1 min-h-32" value={text} onChange={event => setText(event.target.value)} />
            </label>
            {payload.files.map(file => <p key={file.name} className="text-sm">{file.name} ({file.type || 'unknown type'})</p>)}
            {unsupported.length ? <p role="alert" className="text-sm text-amber-700">Only PNG, JPEG and WebP images can be shared to a Room. Remove unsupported files from the source and share again.</p> : null}
            {payload.files.length > 4 ? <p role="alert" className="text-sm text-amber-700">A Room message accepts at most four images.</p> : null}
            {!availableRooms.length && !rooms.isLoading ? <p role="alert" className="text-sm">Create a Room before sharing.</p> : null}
            <div className="flex gap-2">
                <button className="ui-button" onClick={() => void navigate({ to: '/rooms' })}>Back to Rooms</button>
                <button className="ui-button ui-button-primary" disabled={sending || attempted || !roomId || Boolean(unsupported.length) || payload.files.length > 4 || (!text.trim() && !payload.files.length)} onClick={() => void send()}>{sending ? 'Sharing…' : 'Share'}</button>
            </div>
        </> : <button className="ui-button self-start" onClick={() => void navigate({ to: '/rooms' })}>Back to Rooms</button>}
    </main>
}
