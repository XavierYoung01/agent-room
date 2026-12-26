import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import type { RoomEvent } from '@hapi/protocol/rooms'
import { useAppContext } from '@/lib/app-context'
import { useRoomText } from '@/lib/room-ui'
import { downloadBlobFile } from '@/lib/file-download'
import { readPreviewBlob, RoomFilePreviewDialog } from './RoomFilePreviewDialog'

/** Retained snapshots are historical file records, not new Agent chat messages. */
export function RoomArtifactNotice({event}:{event:RoomEvent}) {
    const rt=useRoomText(),{api}=useAppContext()
    const [open,setOpen]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState<string|null>(null)
    const [preview,setPreview]=useState(false)
    const artifactId=String(event.payload.artifactId??'')
    const displayPath=String(event.payload.displayPath??'file')
    const info=useQuery({queryKey:['room-artifact-info',event.roomId,artifactId],queryFn:()=>api.getRoomArtifactInfo(event.roomId,artifactId),enabled:open&&Boolean(artifactId),staleTime:Infinity,retry:false})
    const file=useQuery({queryKey:['room-artifact-preview',event.roomId,artifactId],queryFn:async()=>{
        const blob=await api.downloadRoomArtifact(event.roomId,artifactId)
        return {blob,content:await readPreviewBlob(blob)}
    },enabled:preview&&Boolean(artifactId),staleTime:Infinity,retry:false})
    const download=async()=>{
        setBusy(true);setError(null)
        try {
            const blob=file.data?.blob??await api.downloadRoomArtifact(event.roomId,artifactId)
            downloadBlobFile(displayPath.split(/[/\\]/).pop()||'file',blob)
        }catch(reason){setError(reason instanceof Error?reason.message:String(reason))}finally{setBusy(false)}
    }
    return <><details open={open} onToggle={event=>setOpen(event.currentTarget.open)} className="py-1 text-xs text-[var(--app-hint)]">
        <summary className="flex min-w-0 cursor-pointer list-none items-center gap-2 [&::-webkit-details-marker]:hidden">
            <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" className="h-4 w-4 shrink-0"><path d="M4 2h5l3 3v9H4Z"/><path d="M9 2v4h3"/></svg>
            <span className="min-w-0 truncate">{rt('Saved file')}: {String(event.payload.displayPath??'file')}</span><span className="ml-auto shrink-0">#{event.seq}</span>
        </summary>
        <div className="mt-2 rounded-lg border border-[var(--app-border)] p-3">
            {info.data?<><p className="font-medium">{rt('Original path')}</p><p className="mt-1 break-all select-text">{info.data.originalPath}</p></>:info.error?<p role="alert">{rt('File details unavailable.')}</p>:<p>{rt('Loading…')}</p>}
            <div className="mt-2 flex justify-end gap-2"><button type="button" className="ui-button ui-button-ghost" disabled={!artifactId} onClick={()=>{setError(null);setPreview(true)}}>{rt('Preview')}</button><button type="button" className="ui-button ui-button-ghost" disabled={busy||!artifactId} onClick={()=>void download()}>{busy?rt('Loading…'):rt('Download')}</button></div>
            {error?<p role="alert">{error}</p>:null}
        </div>
    </details><RoomFilePreviewDialog path={preview?displayPath:null} content={file.data?.content}
        mimeType={info.data?.mimeType||file.data?.blob.type} loading={file.isLoading}
        error={file.error?file.error.message:null} downloadError={error} downloadBusy={busy}
        onDownload={artifactId?()=>void download():undefined} onClose={()=>setPreview(false)}/></>
}
