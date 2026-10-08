import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { NativeAgentRuntimeSettings } from './NativeAgentRuntimeSettings'
import type { NativeRoomMember } from './NativeRoomAgents'
import type { ApiClient } from '@/api/client'
vi.mock('@/hooks/queries/useCodexModels',()=>({useCodexModels:()=>({models:[{id:'gpt-test',displayName:'Native test',isDefault:true,supportedReasoningEfforts:['low','high'],serviceTiers:['fast','standard']}],isLoading:false,error:null})}))
function mount(provider:'codex'|'claude',active=true) {
    const onConfig=vi.fn()
    const member={id:'member',sessionId:'session',controlEpoch:7,provider,session:{active,model:provider==='codex'?'gpt-test':'sonnet',metadata:{capabilities:{concurrentClients:true}}}} as NativeRoomMember
    render(<NativeAgentRuntimeSettings api={{forRoomAgent:vi.fn(()=>({}))} as unknown as ApiClient} roomId="room" member={member} busy={false} onConfig={onConfig}/>)
    return onConfig
}
it('uses Claude composer model/effort catalogs and never offers Codex-only controls',()=>{
    const save=mount('claude')
    fireEvent.click(screen.getByRole('combobox',{name:'Agent model'}));fireEvent.click(screen.getByRole('option',{name:'Opus'}))
    expect(save).toHaveBeenLastCalledWith({model:'opus'})
    fireEvent.click(screen.getByRole('combobox',{name:'Agent reasoning effort'}));fireEvent.click(screen.getByRole('option',{name:'High'}))
    expect(save).toHaveBeenLastCalledWith({effort:'high'})
    expect(screen.queryByRole('combobox',{name:'Agent collaboration mode'})).toBeNull()
    expect(screen.queryByRole('switch',{name:'Fast mode'})).toBeNull()
})
it('uses reported Codex model and capability controls; offline edits are disabled',()=>{
    const save=mount('codex')
    fireEvent.click(screen.getByRole('combobox',{name:'Agent collaboration mode'}));fireEvent.click(screen.getByRole('option',{name:'Plan'}))
    expect(save).toHaveBeenLastCalledWith({collaborationMode:'plan'})
    fireEvent.click(screen.getByRole('combobox',{name:'Agent reasoning effort'}));fireEvent.click(screen.getByRole('option',{name:'High'}))
    expect(save).toHaveBeenLastCalledWith({modelReasoningEffort:'high'})
    fireEvent.click(screen.getByRole('switch',{name:'Fast mode'}));expect(save).toHaveBeenLastCalledWith({serviceTier:'fast'})
})
it('never allows settings mutations on a disconnected native session',()=>{
    mount('claude',false)
    expect(screen.getAllByRole('combobox').every(e=>(e as HTMLButtonElement).disabled)).toBe(true)
})
