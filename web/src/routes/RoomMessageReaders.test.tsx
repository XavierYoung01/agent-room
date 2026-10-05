import { describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import { RoomMessageReaders } from './RoomMessageReaders'
import { isRoomConversationMessage, isRoomSystemNotice, type RoomMessageReader } from '@hapi/protocol/roomMessageReads'
import type { RoomEvent } from '@hapi/protocol/rooms'
const reader=(n:number):RoomMessageReader=>({eventId:'event',memberId:'m'+n,displayName:'Reader '+n,provider:'claude',kind:'worker',source:'mcp-result',readAt:1})
describe('message readers and notice classification',()=>{
    it('shows no invented reader and compact avatars for removed members with name/count',()=>{
        const {rerender}=render(<RoomMessageReaders readers={[]} members={[]} />)
        expect(screen.queryByLabelText('Read by')).toBeNull()
        rerender(<RoomMessageReaders readers={Array.from({length:7},(_,n)=>reader(n))} members={[]} />)
        expect(screen.getByLabelText('Read by').querySelectorAll('svg')).toHaveLength(5)
        expect(screen.getByText('+2')).toBeTruthy()
        expect(screen.getByLabelText('Read by').tagName).toBe('BUTTON')
    })
    it('separates system notices from actual Agent notices and supervision bodies',()=>{
        const event=(kind:RoomEvent['kind'],payload:Record<string,unknown>={})=>({kind,payload})
        expect(isRoomSystemNotice(event('member_added'))).toBe(true)
        expect(isRoomSystemNotice(event('manager_decision',{provider:'room-supervision',action:'cancelled'}))).toBe(true)
        expect(isRoomSystemNotice(event('reminder_received',{provider:'room-supervision',cycle:1,text:'Inspect Room'}))).toBe(false)
        expect(isRoomConversationMessage(event('reminder_received',{provider:'room-supervision',cycle:1}))).toBe(true)
        expect(isRoomConversationMessage(event('message',{text:'hello [仅通知]'}))).toBe(true)
        expect(isRoomConversationMessage(event('member_added'))).toBe(false)
        expect(isRoomSystemNotice(event('attention_required'))).toBe(false)
    })
})

it('keeps removed author and reader avatar numbering using the historical identity list',()=>{
    const older={id:'old',kind:'worker' as const,provider:'codex' as const,displayName:'Earlier task',createdAt:1}
    const current={...older,id:'current',displayName:'Current task',createdAt:2}
    render(<RoomMessageReaders readers={[{...reader(0),memberId:older.id,displayName:older.displayName,provider:'codex'}]} members={[current,older]}/> )
    expect(screen.getByRole('img',{name:'Earlier task codex avatar 1'})).toBeTruthy()
})
