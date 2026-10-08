import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { NativeAgentSkills } from './NativeAgentSkills'
import type { NativeRoomMember } from './NativeRoomAgents'
import type { ApiClient } from '@/api/client'

afterEach(cleanup)
const member = {id:'member',provider:'codex',sessionId:'session',controlEpoch:7,session:{active:true}} as NativeRoomMember
function mount(result?:unknown) {
    let data: unknown = result ?? {success:true,source:'provider-api',skills:Array.from({length:100},(_,i)=>({name:`skill-${String(i).padStart(3,'0')}`,description:`Useful task ${i}`}))}
    const calls=vi.fn(async(_room:string,_path:string)=>data)
    const cache=new QueryClient({defaultOptions:{queries:{retry:false}}})
    render(<QueryClientProvider client={cache}><NativeAgentSkills api={{nativeRoom:calls} as unknown as ApiClient} roomId="room" member={member} busy={false}/></QueryClientProvider>)
    return {calls,setData:(value:unknown)=>{data=value}}
}
describe('Read-only native skills',()=>{
    it('searches a scrollable directory, refreshes it and never writes preferences',async()=>{
        const f=mount();await screen.findByText('skill-099')
        expect(screen.getAllByRole('listitem')).toHaveLength(100)
        expect(screen.getByRole('list',{name:'Skills'}).className).toContain('overflow-y-auto')
        expect(screen.queryByRole('combobox')).toBeNull();expect(screen.queryByRole('button',{name:'Save skills'})).toBeNull()
        fireEvent.change(screen.getByRole('searchbox',{name:'Search skills'}),{target:{value:'Useful task 99'}})
        expect(screen.getAllByRole('listitem')).toHaveLength(1)
        fireEvent.change(screen.getByRole('searchbox'),{target:{value:'missing'}})
        expect(screen.getByText('No matching skills')).toBeTruthy()
        fireEvent.change(screen.getByRole('searchbox'),{target:{value:''}})
        f.setData({success:true,source:'provider-api',skills:[{name:'fresh'}]})
        fireEvent.click(screen.getByRole('button',{name:'Refresh'}));await screen.findByText('fresh')
        await waitFor(()=>expect(f.calls).toHaveBeenCalledTimes(2))
        expect(f.calls.mock.calls.every(args=>args.length===2)).toBe(true)
    })
    it('does not display unverified catalogs and can recover with Refresh',async()=>{
        const f=mount({success:true,skills:[{name:'unverified'}]})
        await screen.findByText('Skill catalog unavailable');expect(screen.queryByText('unverified')).toBeNull()
        f.setData({success:false,error:'This provider does not expose a native skill catalog'})
        fireEvent.click(screen.getByRole('button',{name:'Refresh'}));await screen.findByText('This provider does not expose a native skill catalog')
        f.setData({success:true,source:'provider-api',skills:[]})
        fireEvent.click(screen.getByRole('button',{name:'Refresh'}));await screen.findByText('No skills found for this Agent.')
    })
})
