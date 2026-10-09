import { useRoomText } from '@/lib/room-ui'
import { useMemo, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { RoomEvent, RoomRecord } from '@hapi/protocol/rooms'
import { useAppContext } from '@/lib/app-context'
import { queryKeys } from '@/lib/query-keys'
import { roomMessagePreview, pendingReplyMessages, unreadOwnerMessages } from '@/lib/roomMessageIntent'
import { NativeRoomAgents } from './NativeRoomAgents'

type Tab = 'agents' | 'reply' | 'unread'
export function RoomAgentSidebar({room,events,onJump,onClose}:{room:RoomRecord;events:RoomEvent[];onJump:(id:string)=>void;onClose:()=>void}) {
    const rt = useRoomText()
    const {api,user}=useAppContext(),cache=useQueryClient()
    const owner=user?.id===room.ownerUserId
    const [tab,setTab]=useState<Tab>('agents'),[limit,setLimit]=useState(50)
    const key=queryKeys.roomOwnerMentionReads(room.id)
    const reads=useQuery({queryKey:key,queryFn:()=>api.getRoomMessageReads(room.id),enabled:owner,staleTime:30_000})
    const refreshReads=()=>Promise.all([cache.invalidateQueries({queryKey:key}),cache.invalidateQueries({queryKey:['room-message-readers',room.id]})])
    const markRead=useMutation({mutationFn:(id:string)=>api.markRoomMessagesRead(room.id,[id]),onSuccess:refreshReads})
    const clear=useMutation({mutationFn:()=>api.markAllRoomMessagesRead(room.id),onSuccess:refreshReads})
    const dismissalKey=['room-reply-dismissals',room.id]
    const dismissals=useQuery({queryKey:dismissalKey,queryFn:()=>api.getRoomReplyDismissals(room.id),enabled:owner,staleTime:30_000,refetchInterval:5_000})
    const dismiss=useMutation({
        mutationFn:async (ids:string[])=>{
            let result={eventIds:[] as string[]}
            for(let start=0;start<ids.length;start+=200)
                result=await api.dismissRoomReplies(room.id,{commandId:crypto.randomUUID(),eventIds:ids.slice(start,start+200)})
            return result
        },
        onSuccess:result=>cache.setQueryData(dismissalKey,result),
        onSettled:()=>cache.invalidateQueries({queryKey:dismissalKey})
    })
    const pending=useMemo(()=>owner&&dismissals.data?pendingReplyMessages(events,room.id,new Set(dismissals.data.eventIds)):[],[events,room.id,owner,dismissals.data])
    const unread=useMemo(()=>{
        if(!owner||!reads.data)return []
        const seen=new Set(reads.data.eventIds)
        return unreadOwnerMessages(events,room.id,seen)
    },[events,room.id,owner,reads.data])
    const list=tab==='reply'?pending:unread
    return <div className="flex h-full min-h-0 w-full flex-col border-l border-[var(--app-border)] bg-[var(--app-bg)]">
        <div role="tablist" aria-label={rt("Agent and message sidebar")} className="flex shrink-0 gap-1 border-b border-[var(--app-border)] px-2 py-1.5">
            {([{id:'agents',label:rt("Agents"),count:null},{id:'reply',label:rt("To reply"),count:dismissals.data?pending.length:null},{id:'unread',label:rt("Unread"),count:reads.data?unread.length:null}] as const).map(item=><button key={item.id} type="button" role="tab" aria-selected={tab===item.id} disabled={!owner&&item.id!=='agents'} onClick={()=>{setTab(item.id);setLimit(50)}} className={`ui-button ui-button-ghost min-w-0 flex-1 px-1 ${tab===item.id?'bg-[var(--app-subtle-bg)]':''}`}>
                <span className="truncate">{item.label}</span>{item.count? <span className="text-xs tabular-nums text-[var(--app-hint)]">{item.count}</span>:null}
            </button>)}
        </div>
        {tab==='agents'?<div role="tabpanel" aria-label={rt("Agents")} className="min-h-0 flex-1"><NativeRoomAgents room={room} sidebar withTitle={false}/></div>:
            <section role="tabpanel" aria-label={tab==='reply'?rt("Pending replies"):rt("Unread messages")} className="flex min-h-0 flex-1 flex-col p-3">
                <header className="mb-2 flex shrink-0 items-center gap-2"><h2 className="ui-section-title flex-1">{tab==='reply'?rt("Awaiting reply"):rt("Unread messages")}</h2>{list.length?<button type="button" className="ui-button ui-button-ghost px-2" disabled={clear.isPending||dismiss.isPending} onClick={()=>tab==='reply'?dismiss.mutate(pending.map(event=>event.id)):clear.mutate()}>{rt("Clear")}</button>:null}</header>
                {reads.error&&tab==='unread'?<p role="alert" className="text-xs text-[var(--ui-warning)]">{rt("Read state unavailable.")}</p>:null}
                {markRead.error&&tab==='unread'?<p role="alert" className="text-xs text-[var(--ui-warning)]">{markRead.error.message}</p>:null}
                {clear.error?<p role="alert" className="text-xs text-[var(--ui-warning)]">{clear.error.message}</p>:null}
                {dismissals.error&&tab==='reply'?<p role="alert" className="text-xs text-[var(--ui-warning)]">{rt("Reply list unavailable.")}</p>:null}
                {dismiss.error&&tab==='reply'?<p role="alert" className="text-xs text-[var(--ui-warning)]">{dismiss.error.message}</p>:null}
                {!dismissals.data&&tab==='reply'&&!dismissals.error?<p className="text-xs text-[var(--app-hint)]">{rt("Loading…")}</p>:null}
                {!reads.data&&tab==='unread' &&!reads.error?<p className="text-xs text-[var(--app-hint)]">{rt("Loading…")}</p>:null}
                <div className="app-scroll-y min-h-0 flex-1 space-y-2 overflow-y-auto">
                    {list.slice().reverse().slice(0,limit).map(event=>{
                        const sent=new Date(event.createdAt),today=new Date()
                        const time=sent.toLocaleTimeString([], {hour:'2-digit',minute:'2-digit'})
                        const date=sent.toDateString()===today.toDateString()?'':sent.toLocaleDateString([], {month:'short',day:'numeric'})+' '
                        return <article key={event.id} aria-label={`Message #${event.seq}`} className="min-w-0 rounded-lg border border-[var(--app-border)]">
                            <button type="button" aria-label={`Open message #${event.seq}`} onClick={()=>{onJump(event.id);if(window.matchMedia('(max-width:1023px)').matches)onClose()}} className="block w-full min-w-0 rounded-lg p-2.5 text-left hover:bg-[var(--app-subtle-bg)] focus-visible:outline-2 focus-visible:outline-[var(--app-link)]">
                                <span className="flex min-w-0 items-baseline gap-2 text-xs"><strong className="min-w-0 flex-1 truncate">{event.actor.displayName}</strong><time dateTime={sent.toISOString()} title={sent.toLocaleString()} className="shrink-0 text-[var(--app-hint)]">{date}{time}</time></span>
                                <span className="mt-1 line-clamp-2 break-words text-sm leading-normal text-[var(--app-hint)]">{roomMessagePreview(event)}</span>
                            </button>
                            {tab==='unread'?<div className="flex justify-end px-2 pb-1"><button type="button" aria-label={`Mark message #${event.seq} as read`} className="ui-button ui-button-ghost px-2" disabled={markRead.isPending||clear.isPending} onClick={()=>markRead.mutate(event.id)}>{markRead.isPending&&markRead.variables===event.id?rt("Saving…"):rt("Mark read")}</button></div>:<div className="flex justify-end px-2 pb-1"><button type="button" aria-label={`Clear reply request #${event.seq}`} className="ui-button ui-button-ghost px-2" disabled={dismiss.isPending} onClick={()=>dismiss.mutate([event.id])}>{dismiss.isPending&&dismiss.variables?.includes(event.id)?rt("Saving…"):rt("Clear")}</button></div>}
                        </article>
                    })}
                    {list.length>limit?<button type="button" className="ui-button w-full" onClick={()=>setLimit(value=>value+50)}>{rt("Show more")}</button>:null}
                    {!list.length&&(tab==='reply'?dismissals.data:reads.data)?<p className="py-4 text-center text-xs text-[var(--app-hint)]">{tab==='reply'?rt("No replies outstanding"):rt("All read")}</p>:null}
                </div>
            </section>}
    </div>
}
