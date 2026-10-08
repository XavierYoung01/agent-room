import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { NativeAgentSkills } from './NativeAgentSkills'
import type { NativeRoomMember } from './NativeRoomAgents'
import type { ApiClient } from '@/api/client'

const member = {id:'member',provider:'codex',sessionId:'session',controlEpoch:7,session:{active:true}} as NativeRoomMember
function mount(fail=false) {
    let preferences = {revision:2,names:['skill-001']}
    const skills = Array.from({length:100}, (_,i) => ({name:`skill-${String(i).padStart(3,'0')}`,description:`Useful task ${i}`}))
    const calls = vi.fn(async (_room:string,_path:string,body?:any,method?:string) => {
        if (method === 'PUT') {
            if (fail) throw Error('Skill preferences changed; refresh Agent settings')
            preferences = {revision:preferences.revision+1,names:body.names}
            return {preferences}
        }
        return {success:true,skills,preferences}
    })
    const cache = new QueryClient({defaultOptions:{queries:{retry:false},mutations:{retry:false}}})
    render(<QueryClientProvider client={cache}><NativeAgentSkills api={{nativeRoom:calls} as unknown as ApiClient} roomId="room" member={member} busy={false}/></QueryClientProvider>)
    return calls
}
describe('Agent preferred skill selection', () => {
    it('searches a large bounded list, changes only this Agent and reloads saved preferences', async () => {
        const calls=mount()
        const select=await screen.findByRole('combobox',{name:'Preferred skills'})
        await waitFor(()=>expect(select.textContent).toContain('skill-001'))
        fireEvent.click(select)
        expect(screen.getAllByRole('option')).toHaveLength(100)
        expect(screen.getByRole('listbox').className).toContain('overflow-y-auto')
        fireEvent.change(screen.getByRole('textbox',{name:'Search skills'}),{target:{value:'Useful task 99'}})
        expect(screen.getAllByRole('option')).toHaveLength(1)
        fireEvent.click(screen.getByRole('option',{name:/skill-099/}))
        fireEvent.keyDown(screen.getByRole('textbox'),{key:'Escape'})
        fireEvent.click(screen.getByRole('button',{name:'Save skills'}))
        await waitFor(()=>expect(calls).toHaveBeenCalledWith('room','agents/member/skills',{expectedControlEpoch:7,revision:2,names:['skill-001','skill-099']},'PUT'))
        await waitFor(()=>expect((screen.getByRole('button',{name:'Save skills'}) as HTMLButtonElement).disabled).toBe(true))
        fireEvent.click(screen.getByRole('button',{name:'Refresh'}))
        await waitFor(()=>expect(select.textContent).toContain('skill-099'))
    })
    it('keeps failed saves visible and lets Refresh reload the authoritative revision', async () => {
        mount(true)
        fireEvent.click(await screen.findByRole('combobox',{name:'Preferred skills'}))
        fireEvent.change(screen.getByRole('textbox',{name:'Search skills'}),{target:{value:'nothing matches'}})
        expect(screen.getByText('No matching skills')).toBeTruthy()
        fireEvent.click(screen.getByRole('button',{name:'Clear'}))
        fireEvent.keyDown(screen.getByRole('textbox'),{key:'Escape'})
        fireEvent.click(screen.getByRole('button',{name:'Save skills'}))
        expect(await screen.findByRole('alert')).toHaveTextContent('refresh Agent settings')
        fireEvent.click(screen.getByRole('button',{name:'Refresh'}))
        await waitFor(()=>expect(screen.queryByRole('alert')).toBeNull())
        await waitFor(()=>expect(screen.getByRole('combobox').textContent).toContain('skill-001'))
    })
})
