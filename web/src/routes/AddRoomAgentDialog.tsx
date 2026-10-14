import { useEffect, useRef, useState } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import { useInfiniteQuery, useMutation } from '@tanstack/react-query'
import type { RoomRecord } from '@hapi/protocol/rooms'
import { useAppContext } from '@/lib/app-context'
import { useRoomText } from '@/lib/room-ui'
import { CloseIcon } from '@/components/icons'
import { ChoiceSelect } from '@/components/ui/choice-select'
import { RoomDirectoryPicker } from './RoomDirectoryPicker'

type SavedSession = {nativeSessionId:string;providerStoreFingerprint:string;title:string;modifiedAt:number;unavailable?:boolean}
type SavedPage = {sessions:SavedSession[];nextOffset:number|null}
export function AddRoomAgentDialog({room,lifecycle,machineId,home,onClose,onCreated}:{
    room:RoomRecord;lifecycle:'permanent'|'task';machineId:string;home?:string;onClose:()=>void;onCreated:(memberId:string)=>Promise<void>
}) {
    const rt=useRoomText(),{api}=useAppContext()
    const [provider,setProvider]=useState<'codex'|'claude'>('codex')
    const [workspace,setWorkspace]=useState(''),[name,setName]=useState(''),[objective,setObjective]=useState('')
    const [source,setSource]=useState<'new'|'resume'>('new'),[selected,setSelected]=useState<SavedSession|null>(null)
    const [confirmed,setConfirmed]=useState(false),[search,setSearch]=useState('')
    const [command,setCommand]=useState(()=>crypto.randomUUID()),inFlight=useRef(false)
    const saved=useInfiniteQuery({queryKey:['native-saved-sessions',room.id,machineId,provider,workspace],
        initialPageParam:0,queryFn:({pageParam})=>api.nativeRoom<SavedPage>(room.id,'saved-sessions',{machineId,provider,workspace,offset:pageParam}),
        getNextPageParam:page=>page.nextOffset??undefined,enabled:source==='resume'&&Boolean(workspace&&machineId),retry:false,staleTime:0})
    const sessions=[...new Map((saved.data?.pages.flatMap(page=>page.sessions)??[]).map(session=>[session.nativeSessionId,session])).values()]
    useEffect(()=>{setSelected(null);setConfirmed(false);setSearch('')},[provider,workspace])
    const changed=()=>setCommand(crypto.randomUUID())
    const create=useMutation({mutationFn:async()=>{
        if(source==='resume'&&(!selected||selected.unavailable||!confirmed))throw Error(rt('Select a session and confirm its original process has ended.'))
        const result=await api.nativeRoom<{member?:{id:string};inspectionRequired?:boolean}>(room.id,lifecycle==='task'?'task-agents':'agents',{
            commandId:command,provider,workspace,machineId,displayName:name.trim()||'Agent',
            ...(lifecycle==='task'?{objective:objective.trim()}:{role:'worker',contextPolicy:{mode:'off'}}),
            ...(source==='resume'&&selected?{confirmPreviousProcessEnded:true,resume:{nativeSessionId:selected.nativeSessionId,providerStoreFingerprint:selected.providerStoreFingerprint}}:{})
        })
        if(!result.member)throw Error(rt('Connection is not confirmed. Check the Agent before trying again.'))
        await onCreated(result.member.id)
        onClose()
    }})
    const close=()=>{if(!inFlight.current)onClose()}
    return <Dialog.Root open onOpenChange={open=>{if(!open)close()}}><Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-40 bg-black/50"/>
        <Dialog.Content aria-describedby={undefined} className="ui-dialog ui-form fixed left-1/2 top-1/2 z-50 flex max-h-[calc(100dvh-2rem)] w-[min(92vw,32rem)] -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden">
            <header className="flex shrink-0 items-center justify-between gap-3 border-b border-[var(--app-border)] p-4">
                <Dialog.Title className="ui-dialog-title">{rt(lifecycle==='permanent'?'Add standing Agent':'Add task Agent')}</Dialog.Title>
                <button type="button" className="ui-icon-button" aria-label={rt('Close Add Agent')} disabled={create.isPending} onClick={close}><CloseIcon className="h-4 w-4"/></button>
            </header>
            <form className="flex min-h-0 flex-col" onSubmit={event=>{event.preventDefault();if(inFlight.current)return;inFlight.current=true;void create.mutateAsync().catch(()=>{}).finally(()=>{inFlight.current=false})}}>
                <div className="app-scroll-y min-h-0 overflow-y-auto p-4"><fieldset disabled={create.isPending} className="min-w-0 space-y-3">
                    {create.error?<p role="alert" className="text-sm text-[var(--ui-warning)]">{create.error.message}</p>:null}
                    <label className="block space-y-1 text-xs">{rt('Name')}<input className="ui-field" maxLength={80} value={name} onChange={event=>{setName(event.target.value);changed()}}/></label>
                    {lifecycle==='task'?<label className="block space-y-1 text-xs">{rt('Task')}<input required className="ui-field" value={objective} maxLength={20000} onChange={event=>{setObjective(event.target.value);changed()}} placeholder={rt('What should this Agent do?')}/></label>:null}
                    <div className="space-y-1 text-xs"><span>{rt('Provider')}</span><ChoiceSelect label={rt('Provider')} value={provider} onChange={value=>{setProvider(value as typeof provider);changed()}} options={[{value:'codex',label:'Codex'},{value:'claude',label:'Claude'}]}/></div>
                    <div className="space-y-1 text-xs"><span>{rt('Working directory')}</span><RoomDirectoryPicker api={api} machineId={machineId} home={home} value={workspace} onChange={path=>{setWorkspace(path);changed()}} roomId={room.id}/></div>
                    <div className="space-y-1 text-xs"><span>{rt('Conversation')}</span><div className="flex gap-2" role="group" aria-label={rt('Session source')}>
                        {(['new','resume'] as const).map(value=><button key={value} type="button" aria-pressed={source===value} className={`ui-button flex-1 ${source===value?'ui-button-primary':''}`} onClick={()=>{setSource(value);setSelected(null);setConfirmed(false);changed()}}>{rt(value==='new'?'New conversation':'Existing conversation')}</button>)}
                    </div></div>
                    {source==='resume'?<section className="space-y-2" aria-label={rt('Saved sessions')}>
                        {!workspace?<p className="text-xs text-[var(--app-hint)]">{rt('Choose a folder to find conversations.')}</p>:<>
                            <input type="search" className="ui-field" aria-label={rt('Search conversations')} placeholder={rt('Search conversations')} value={search} onChange={event=>setSearch(event.target.value)}/>
                            {saved.isLoading?<p role="status" className="text-xs text-[var(--app-hint)]">{rt('Loading conversations…')}</p>:null}
                            {saved.error?<div><p role="alert" className="text-xs">{rt('Could not load conversations.')}</p><button type="button" className="ui-button ui-button-ghost" onClick={()=>void saved.refetch()}>{rt('Retry')}</button></div>:null}
                            <div role="group" aria-label={rt('Choose session')} className="app-scroll-y max-h-56 overflow-y-auto rounded-lg border border-[var(--app-border)] p-1">
                                {sessions.filter(session=>`${session.title} ${session.nativeSessionId}`.toLocaleLowerCase().includes(search.toLocaleLowerCase())).map(session=><button type="button" key={session.nativeSessionId} disabled={session.unavailable} aria-pressed={selected?.nativeSessionId===session.nativeSessionId} title={session.nativeSessionId} className={`flex min-h-12 w-full min-w-0 items-center gap-3 rounded-md px-3 py-2 text-left hover:bg-[var(--app-subtle-bg)] disabled:opacity-50 ${selected?.nativeSessionId===session.nativeSessionId?'bg-[var(--app-subtle-bg)] ring-1 ring-inset ring-[var(--app-link)]':''}`} onClick={()=>{setSelected(session);setConfirmed(false);changed()}}>
                                    <span className="min-w-0 flex-1"><span className="block truncate text-sm font-medium">{session.title===session.nativeSessionId?session.nativeSessionId.slice(0,8):session.title}</span><span className="block text-xs text-[var(--app-hint)]">{session.unavailable?rt('Already in use'):session.modifiedAt?new Date(session.modifiedAt).toLocaleString():rt('Date unavailable')}</span></span>
                                    {selected?.nativeSessionId===session.nativeSessionId?<span aria-hidden="true">✓</span>:null}
                                </button>)}
                                {!saved.isLoading&&!saved.error&&!sessions.filter(session=>`${session.title} ${session.nativeSessionId}`.toLocaleLowerCase().includes(search.toLocaleLowerCase())).length?<p className="p-3 text-xs text-[var(--app-hint)]">{rt(search?'No matching conversations':'No saved conversations in this folder')}</p>:null}
                            </div>
                            {saved.hasNextPage?<button type="button" disabled={saved.isFetchingNextPage} className="ui-button ui-button-ghost w-full" onClick={()=>void saved.fetchNextPage()}>{rt(saved.isFetchingNextPage?'Loading…':'Load more')}</button>:null}
                            {selected?<label className="flex items-start gap-2 text-xs text-[var(--app-hint)]"><input type="checkbox" className="mt-0.5 accent-[var(--app-link)]" checked={confirmed} onChange={event=>{setConfirmed(event.target.checked);changed()}}/>{rt('I have ended the original process; no other client is using this conversation.')}</label>:null}
                        </>}
                    </section>:null}
                </fieldset></div>
                <footer className="flex shrink-0 justify-end gap-2 border-t border-[var(--app-border)] p-3">
                    <button type="button" className="ui-button" disabled={create.isPending} onClick={close}>{rt('Cancel')}</button>
                    <button className="ui-button ui-button-primary" type="submit" disabled={create.isPending||!workspace||!machineId||lifecycle==='task'&&!objective.trim()||source==='resume'&&(!selected||!confirmed||selected.unavailable)}>{rt(create.isPending?'Connecting…':source==='resume'?'Open conversation':'Create Agent')}</button>
                </footer>
            </form>
        </Dialog.Content>
    </Dialog.Portal></Dialog.Root>
}
