import {useState} from 'react'
import {useInfiniteQuery} from '@tanstack/react-query'
import type {ApiClient} from '@/api/client'
import {useRoomText} from '@/lib/room-ui'

export type SavedSession={nativeSessionId:string;providerStoreFingerprint:string;title:string;modifiedAt:number;unavailable?:boolean;usage?:'in_use'|'not_detected'|'unknown'}
type SavedPage={sessions:SavedSession[];nextOffset:number|null}
export type ConversationChoice={source:'new'|'resume';selected:SavedSession|null;confirmed:boolean}
export const emptyConversationChoice=(source:'new'|'resume'='new'):ConversationChoice=>({source,selected:null,confirmed:false})

/** One provider-backed picker for Room Managers and other Room Agents. */
export function RoomConversationPicker({api,roomId,machineId,provider,workspace,choice,onChange}:{
    api:ApiClient;roomId?:string;machineId:string;provider:'claude'|'codex'|'agy';workspace:string;
    choice:ConversationChoice;onChange:(value:ConversationChoice)=>void
}) {
    const rt=useRoomText(),[search,setSearch]=useState('')
    const {source,selected}=choice
    const saved=useInfiniteQuery({queryKey:['native-saved-sessions',roomId??'create-room',machineId,provider,workspace],
        initialPageParam:0,queryFn:({pageParam})=>roomId
            ?api.nativeRoom<SavedPage>(roomId,'saved-sessions',{machineId,provider,workspace,offset:pageParam})
            :api.getManagerSavedSessions({machineId,provider,workspace,offset:pageParam}),
        getNextPageParam:page=>page.nextOffset??undefined,enabled:source==='resume'&&Boolean(workspace&&machineId),retry:false,staleTime:0})
    const sessions=[...new Map((saved.data?.pages.flatMap(page=>page.sessions)??[]).map(session=>[session.nativeSessionId,session])).values()]
    return <>
                    <div className="space-y-1 text-xs"><span>{rt('Conversation')}</span><div className="flex gap-2" role="group" aria-label={rt('Session source')}>
                        {(['new','resume'] as const).map(value=><button key={value} type="button" aria-pressed={source===value} className={`ui-button flex-1 ${source===value?'ui-button-primary':''}`} onClick={()=>{onChange(emptyConversationChoice(value))}}>{rt(value==='new'?'New conversation':'Existing conversation')}</button>)}
                    </div></div>
                    {source==='resume'?<section className="space-y-2" aria-label={rt('Saved sessions')}>
                        {!workspace?<p className="text-xs text-[var(--app-hint)]">{rt('Choose a folder to find conversations.')}</p>:<>
                            <input type="search" className="ui-field" aria-label={rt('Search conversations')} placeholder={rt('Search conversations')} value={search} onChange={event=>setSearch(event.target.value)}/>
                            {saved.isLoading?<p role="status" className="text-xs text-[var(--app-hint)]">{rt('Loading conversations…')}</p>:null}
                            {saved.error?<div><p role="alert" className="text-xs">{rt('Could not load conversations.')}</p><button type="button" className="ui-button ui-button-ghost" onClick={()=>void saved.refetch()}>{rt('Retry')}</button></div>:null}
                            <div role="group" aria-label={rt('Choose session')} className="app-scroll-y max-h-56 overflow-y-auto rounded-lg border border-[var(--app-border)] p-1">
                                {sessions.filter(session=>`${session.title} ${session.nativeSessionId}`.toLocaleLowerCase().includes(search.toLocaleLowerCase())).map(session=><button type="button" key={session.nativeSessionId} disabled={session.unavailable||session.usage!=='not_detected'} aria-pressed={selected?.nativeSessionId===session.nativeSessionId} title={session.nativeSessionId} className={`flex min-h-12 w-full min-w-0 items-center gap-3 rounded-md px-3 py-2 text-left hover:bg-[var(--app-subtle-bg)] disabled:opacity-50 ${selected?.nativeSessionId===session.nativeSessionId?'bg-[var(--app-subtle-bg)] ring-1 ring-inset ring-[var(--app-link)]':''}`} onClick={()=>{onChange({...choice,selected:session,confirmed:session.usage==='not_detected'})}}>
                                    <span className="min-w-0 flex-1"><span className="block truncate text-sm font-medium">{session.title===session.nativeSessionId?session.nativeSessionId.slice(0,8):session.title}</span><span className="block text-xs text-[var(--app-hint)]">{session.unavailable||session.usage==='in_use'?rt('Already in use'):session.usage!=='not_detected'?rt('Could not check usage'):session.modifiedAt?new Date(session.modifiedAt).toLocaleString():rt('Date unavailable')}</span></span>
                                    {selected?.nativeSessionId===session.nativeSessionId?<span aria-hidden="true">✓</span>:null}
                                </button>)}
                                {!saved.isLoading&&!saved.error&&!sessions.filter(session=>`${session.title} ${session.nativeSessionId}`.toLocaleLowerCase().includes(search.toLocaleLowerCase())).length?<p className="p-3 text-xs text-[var(--app-hint)]">{rt(search?'No matching conversations':'No saved conversations in this folder')}</p>:null}
                            </div>
                            {saved.hasNextPage?<button type="button" disabled={saved.isFetchingNextPage} className="ui-button ui-button-ghost w-full" onClick={()=>void saved.fetchNextPage()}>{rt(saved.isFetchingNextPage?'Loading…':'Load more')}</button>:null}
                            <button type="button" className="ui-button ui-button-ghost w-full" disabled={saved.isFetching} onClick={()=>{onChange({...choice,selected:null,confirmed:false});void saved.refetch()}}>{rt('Refresh conversations')}</button>
                        </>}
                    </section>:null}
    </>
}
