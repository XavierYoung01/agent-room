import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { NativeAgentSettings } from './NativeAgentSettings'
import { compactMemberStatus, nativeMemberStatus } from '@/lib/nativeRoomStatus'
import { roomPermissionOptions } from '@/lib/roomPermissionOptions'
import type { NativeRoomMember, NativeRoomState } from './NativeRoomAgents'
afterEach(cleanup)
const member={id:'m',displayName:'Manager',kind:'manager',provider:'claude',executionBackend:'native-hapi',state:'held',automationHeld:true,
    profile:{lifecycle:'permanent',revision:3,contextPolicy:{mode:'off'},archivedAt:null},
    session:{active:true,thinking:false,permissionMode:'default',metadata:{claudeSessionId:'native',nativeRoomContext:{source:'claude-sdk',nativeSessionId:'native',measurementId:'measure',usedTokens:20000,windowTokens:100000,observedAt:100}}}
} as NativeRoomMember
const delegation={revision:7,policy:{managerMayCreateTaskAgents:false,allowedProviders:['claude'],allowedWorkspaceRoots:['/private'],maxConcurrent:2,maxPerAssignment:1,maxTotal:9,maxTokensPerTask:23000,allowUnknownProviderResource:false}} as NativeRoomState['delegation']
function mount(m=member,busy=false){const callbacks={onConfig:vi.fn(),onContext:vi.fn(),onDelegation:vi.fn(),onRelease:vi.fn(),onStop:vi.fn()};render(<NativeAgentSettings member={m} busy={busy} workspace="/private" delegation={delegation} {...callbacks}/>);return callbacks}
describe('native state and settings',()=>{
    it('allows online old wrappers to rename without requiring resume',()=>{
        const rename=vi.fn()
        render(<NativeAgentSettings member={member} delegation={delegation} busy={false} workspace="/private"
            onConfig={()=>{}} onContext={()=>{}} onDelegation={()=>{}} onRelease={()=>{}} onStop={()=>{}} onSessionRename={rename}/>)
        const input=screen.getByRole('textbox',{name:'Session name'}) as HTMLInputElement
        expect(input.disabled).toBe(false)
        fireEvent.change(input,{target:{value:'Room - Alex'}})
        fireEvent.click(screen.getAllByRole('button',{name:'Save'})[0])
        expect(rename).toHaveBeenCalledWith('Room - Alex')
        expect(screen.queryByText('Resume this Agent to rename its session.')).toBeNull()
    })
    it('owner control never replaces native Online/Working/Needs input',()=>{
        expect(nativeMemberStatus(member)).toBe('Online');expect(compactMemberStatus(member).label).toBe('Online')
        expect(compactMemberStatus({...member,session:{...member.session!,thinking:true}}).label).toBe('Working')
        expect(compactMemberStatus({...member,session:{...member.session!,agentState:{requests:{q:{}}} as never}}).label).toBe('Needs input')
        expect(compactMemberStatus({...member,session:{...member.session!,active:false}}).label).toBe('Offline')
        expect(compactMemberStatus({...member,session:null}).label).toBe('Unknown')
    })
    it('always exposes the threshold while automatic compact is off without enabling it',()=>{
        const c=mount()
        const slider=screen.getByRole('slider',{name:'Compaction threshold'})
        expect(slider.getAttribute('min')).toBe('40');expect(slider.getAttribute('max')).toBe('100')
        expect((slider as HTMLInputElement).value).toBe('80')
        expect((slider as HTMLInputElement).disabled).toBe(true)
        expect((screen.getByRole('switch',{name:'Automatic compact'}) as HTMLInputElement).checked).toBe(false)
        fireEvent.click(screen.getByRole('button',{name:'Save'}));expect(c.onContext).toHaveBeenLastCalledWith({mode:'off'})
        fireEvent.click(screen.getByRole('switch',{name:'Automatic compact'}))
        expect((slider as HTMLInputElement).disabled).toBe(false)
        fireEvent.change(slider,{target:{value:'65'}})
        fireEvent.click(screen.getByRole('button',{name:'Save'}))
        expect(c.onContext).toHaveBeenLastCalledWith({mode:'automatic',triggerPercent:65,reserveTokens:8000})
    })
    it('keeps standing Agent thresholds visible and locks edits while busy',()=>{
        mount({...member,kind:'worker'},true)
        expect((screen.getByRole('slider',{name:'Compaction threshold'}) as HTMLInputElement).disabled).toBe(true)
        expect(screen.queryByRole('switch',{name:'Agent delegation'})).toBeNull()
    })
    it('preserves delegation budgets while toggling only permission',()=>{
        const c=mount();fireEvent.click(screen.getByRole('switch',{name:'Agent delegation'}))
        expect(c.onDelegation).toHaveBeenCalledWith({...delegation.policy,managerMayCreateTaskAgents:true})
    })
    it('restricts future delegated tasks to the selected provider without changing budgets',()=>{
        const c=mount()
        fireEvent.click(screen.getByRole('combobox',{name:'Delegated Agent provider'}))
        fireEvent.click(screen.getByRole('option',{name:'Codex'}))
        expect(c.onDelegation).toHaveBeenCalledWith({...delegation.policy,allowedProviders:['codex']})
        expect(screen.getByRole('combobox',{name:'Delegated Agent provider'}).className).toContain('ui-field')
    })
    it('does not offer a Manager delegation provider on a worker',()=>{
        mount({...member,kind:'worker'})
        expect(screen.queryByRole('combobox',{name:'Delegated Agent provider'})).toBeNull()
    })

    it('uses measured context, right aligned actions and validated threshold',()=>{
        const c=mount();expect(screen.getByRole('progressbar',{name:'Context usage'}).getAttribute('aria-valuenow')).toBe('20')
        expect(screen.getByRole('button',{name:'Save'}).parentElement?.className).toContain('justify-end')
        expect(screen.getByRole('button',{name:'Stop session'}).parentElement?.className).toContain('justify-end')
        fireEvent.click(screen.getByRole('switch',{name:'Automatic compact'}));fireEvent.change(screen.getByRole('slider'),{target:{value:'90'}})
        fireEvent.click(screen.getByRole('button',{name:'Save'}));expect(c.onContext).toHaveBeenCalledWith({mode:'automatic',triggerPercent:90,reserveTokens:8000})
        for(const value of [40,100]){fireEvent.change(screen.getByRole('slider'),{target:{value:String(value)}});fireEvent.click(screen.getByRole('button',{name:'Save'}));expect(c.onContext).toHaveBeenLastCalledWith({mode:'automatic',triggerPercent:value,reserveTokens:8000})}
        fireEvent.click(screen.getByRole('button',{name:'Release'}));expect(c.onRelease).toHaveBeenCalledTimes(1)
    })
    it('does not estimate missing context and disables mutations while busy',()=>{
        mount({...member,session:{...member.session!,metadata:{...member.session!.metadata!,claudeSessionId:'different',nativeRoomContext:member.session!.metadata!.nativeRoomContext}}},true)
        expect(screen.queryByRole('progressbar')).toBeNull();expect(screen.getByText('Not reported')).toBeTruthy()
        expect((screen.getByRole('switch',{name:'Agent delegation'}) as HTMLInputElement).disabled).toBe(true)
    })
    it('never offers Codex raw modes to Claude or Claude modes to Codex',()=>{
        const claude=roomPermissionOptions('claude',member.session),codex=roomPermissionOptions('codex',{...member.session!,metadata:{capabilities:{concurrentClients:true}}} as never)
        expect(claude.map(x=>x.value)).toEqual(['default','acceptEdits','auto','bypassPermissions','plan'])
        expect(claude.find(x=>x.value==='bypassPermissions')?.label).toBe('Bypass permissions')
        expect(codex.map(x=>x.value)).toEqual(['default','read-only','yolo'])
        expect(codex.find(x=>x.value==='yolo')?.label).toBe('Yolo')
    })
})

it('Task archival does not claim the native session was stopped',()=>{
    const task={...member,kind:'worker' as const,profile:{...member.profile!,lifecycle:'task' as const,archivedAt:1},session:{...member.session!,active:true,thinking:true}}
    expect(nativeMemberStatus(task)).toBe('Archived · Working · native turn in progress')
    expect(nativeMemberStatus({...task,session:{...task.session,thinking:false}})).toBe('Archived · Online')
    expect(nativeMemberStatus({...task,state:'offline'})).toBe('Archived · Stopped')
})

it('saves an explicit native session title and allows online legacy wrappers through Runner',()=>{
    const onSessionRename=vi.fn(),m={...member,session:{...member.session!,metadata:{...member.session!.metadata,nativeSessionRenameVersion:1,nativeSessionTitle:'Room - Manager'}}} as NativeRoomMember;
    const callbacks={onConfig:vi.fn(),onContext:vi.fn(),onDelegation:vi.fn(),onRelease:vi.fn(),onStop:vi.fn()};
    render(<NativeAgentSettings member={m} busy={false} workspace="/private" delegation={delegation} {...callbacks} onSessionRename={onSessionRename}/>);
    const field=screen.getByRole('textbox',{name:'Session name'});expect((field as HTMLInputElement).value).toBe('Room - Manager');expect(field.className).toContain('ui-field');
    fireEvent.change(field,{target:{value:'Custom title'}});fireEvent.click(field.parentElement!.querySelector('button')!);expect(onSessionRename).toHaveBeenCalledWith('Custom title');
    cleanup();render(<NativeAgentSettings member={member} busy={false} workspace="/private" delegation={delegation} {...callbacks} onSessionRename={onSessionRename}/>);
    expect((screen.getByRole('textbox',{name:'Session name'}) as HTMLInputElement).disabled).toBe(false);expect(screen.queryByText('Resume this Agent to rename its session.')).toBeNull();
});
