import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { NativeAgentRuntimeSettings } from './NativeAgentRuntimeSettings'
import type { NativeRoomMember } from './NativeRoomAgents'
import type { ApiClient } from '@/api/client'
const state=vi.hoisted(()=>({claudeUnavailable:false,codexUnavailable:false}))
vi.mock('@/hooks/queries/useCodexModels',()=>({useCodexModels:()=>({models:[{id:'gpt-test',displayName:'Native test',isDefault:true,supportedReasoningEfforts:['low','high'],serviceTiers:['fast','standard']}],isLoading:false,error:state.codexUnavailable?'Unavailable':null})}))
function mount(provider:'codex'|'claude',active=true,legacy=false) {
    const onConfig=vi.fn()
    const member={id:'member',sessionId:'session',controlEpoch:7,provider,session:{active,model:provider==='codex'?'gpt-test':'sonnet',metadata:{capabilities:{concurrentClients:true}}}} as NativeRoomMember
    if(legacy){member.provider='system';member.session!.metadata={...member.session!.metadata,flavor:provider} as any}
    render(<QueryClientProvider client={new QueryClient({defaultOptions:{queries:{retry:false}}})}><NativeAgentRuntimeSettings api={{nativeRoom:vi.fn(async()=>state.claudeUnavailable?{success:false}:{success:true,source:'provider-api',models:[{value:'opus-live',displayName:'Live Opus'},{value:'sonnet',displayName:'Live Sonnet',supportedEffortLevels:['low','high']}]}),forRoomAgent:vi.fn(()=>({}))} as unknown as ApiClient} roomId="room" member={member} busy={false} onConfig={onConfig}/></QueryClientProvider>)
    return onConfig
}
it('uses live Claude SDK model/effort catalogs and never offers Codex-only controls',async()=>{
    const save=mount('claude')
    await vi.waitFor(()=>expect(screen.getByRole('combobox',{name:'Agent model'})).not.toBeDisabled())
    fireEvent.click(screen.getByRole('combobox',{name:'Agent model'}));fireEvent.click(screen.getByRole('option',{name:'Live Opus'}))
    expect(save).toHaveBeenLastCalledWith({model:'opus-live'})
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

it('uses the bound native Codex catalog for an old system Manager placeholder',()=>{
 const save=mount('codex',true,true)
 fireEvent.click(screen.getByRole('combobox',{name:'Agent model'}))
 fireEvent.click(screen.getByRole('option',{name:'Native test'}));expect(save).toHaveBeenLastCalledWith({model:'gpt-test'})
 expect(screen.getByRole('switch',{name:'Fast mode'})).not.toBeDisabled()
})

it('does not substitute fixed Claude choices when the native catalog is unsupported',async()=>{
 state.claudeUnavailable=true
 try {
  mount('claude')
  await screen.findByText('Model catalog unavailable.')
  expect(screen.getByRole('combobox',{name:'Agent model'})).toBeDisabled()
  expect(screen.getByRole('combobox',{name:'Agent reasoning effort'})).toBeDisabled()
  expect(screen.queryByText('Opus')).toBeNull()
 } finally {state.claudeUnavailable=false}
})
it('does not keep stale Codex choices editable after native discovery fails',()=>{
 state.codexUnavailable=true
 try {
  mount('codex')
  expect(screen.getByRole('combobox',{name:'Agent model'})).toBeDisabled()
  expect(screen.getByRole('combobox',{name:'Agent reasoning effort'})).toBeDisabled()
  expect(screen.queryByRole('switch',{name:'Fast mode'})).toBeNull()
 } finally {state.codexUnavailable=false}
})

it('shows every native choice while Fable is selected and refreshes without changing model', async () => {
    const onConfig = vi.fn()
    const nativeRoom = vi.fn().mockResolvedValueOnce({ success: true, source: 'provider-api', models: [
        { value: 'default', displayName: 'Default' }, { value: 'opus', displayName: 'Opus' },
        { value: 'fable', displayName: 'Fable' }, { value: 'sonnet', displayName: 'Sonnet' },
        { value: 'haiku', displayName: 'Haiku' }, { value: 'opus-old', displayName: 'Opus old' }
    ] }).mockResolvedValue({ success: true, source: 'provider-api', freshness: 'live', observedAt: 1234,
        models: [{ value: 'fable', displayName: 'Fable' }, { value: 'new-native', displayName: 'New native choice' }] })
    const member = { id: 'model-refresh', sessionId: 'session', controlEpoch: 7, provider: 'claude',
        session: { active: true, model: 'fable' } } as NativeRoomMember
    render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <NativeAgentRuntimeSettings api={{ nativeRoom, forRoomAgent: vi.fn(() => ({})) } as unknown as ApiClient}
            roomId="room" member={member} busy={false} onConfig={onConfig} />
    </QueryClientProvider>)
    await screen.findByText('This Agent provides its startup model list. Live refresh becomes available after a normal session resume.')
    fireEvent.click(screen.getByRole('combobox', { name: 'Agent model' }))
    expect(screen.getAllByRole('option')).toHaveLength(6)
    expect(screen.getByRole('option', { name: 'Fable' })).toHaveAttribute('aria-selected', 'true')
    fireEvent.keyDown(screen.getByRole('listbox'), { key: 'Escape' })
    fireEvent.click(screen.getByRole('button', { name: 'Refresh model list' }))
    await screen.findByText('Live native model list.')
    fireEvent.click(screen.getByRole('combobox', { name: 'Agent model' }))
    expect(screen.getByRole('option', { name: 'New native choice' })).toBeTruthy()
    expect(onConfig).not.toHaveBeenCalled()
})
