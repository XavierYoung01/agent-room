import {afterEach,expect,it,vi} from 'vitest'
import {cleanup,fireEvent,render,screen,within} from '@testing-library/react'
import {TransferManagerSetting} from './TransferManagerSetting'
import type {NativeRoomMember} from './NativeRoomAgents'
vi.mock('@/lib/use-translation',()=>({useTranslation:()=>({t:(key:string)=>key==='button.cancel'?'Cancel':key})}))
afterEach(cleanup)
const agent=(id:string,overrides:Partial<NativeRoomMember>={})=>({id,displayName:id,kind:'worker',origin:'owned',executionBackend:'native-hapi',state:'ready',sessionId:`session-${id}`,controlEpoch:0,
    profile:{lifecycle:'permanent',contextPolicy:{mode:'off'},revision:1,archivedAt:null},...overrides}) as NativeRoomMember

it('offers only existing standing Agents, requires confirmation and preserves the choice after an error',async()=>{
    const target=agent('Robin'),onTransfer=vi.fn().mockRejectedValueOnce(Error('Room members changed'))
    const members=[agent('Manager',{kind:'manager'}),target,agent('Temporary',{profile:{lifecycle:'task',revision:1,contextPolicy:{mode:'off'},archivedAt:null}}),
        agent('Archived',{profile:{lifecycle:'permanent',revision:1,contextPolicy:{mode:'off'},archivedAt:1}}),agent('Offline',{state:'offline'}),agent('Legacy',{executionBackend:'legacy-wt'})]
    render(<TransferManagerSetting members={members} busy={false} onTransfer={onTransfer}/>)
    expect((screen.getByRole('button',{name:'Transfer'}) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(screen.getByRole('combobox',{name:'Next Manager'}))
    expect(screen.queryByRole('option',{name:'Manager'})).toBeNull();expect(screen.queryByRole('option',{name:'Temporary'})).toBeNull()
    expect(screen.queryByRole('option',{name:'Archived'})).toBeNull();expect(screen.queryByRole('option',{name:'Legacy'})).toBeNull()
    expect((screen.getByRole('option',{name:'Offline'}) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(screen.getByRole('option',{name:'Robin'}));fireEvent.click(screen.getByRole('button',{name:'Transfer'}))
    expect(onTransfer).not.toHaveBeenCalled()
    const dialog=screen.getByRole('dialog');expect(dialog.textContent).toContain('Robin')
    fireEvent.click(within(dialog).getByRole('button',{name:'Transfer'}))
    expect(await screen.findByRole('alert')).toHaveTextContent('Room members changed')
    expect(onTransfer).toHaveBeenCalledWith(target)
    fireEvent.click(within(dialog).getByRole('button',{name:'Cancel'}))
    expect(screen.getByRole('combobox',{name:'Next Manager'})).toHaveTextContent('Robin')
})

it('keeps a styled empty control disabled and does not require the outgoing session online',()=>{
    const {rerender}=render(<TransferManagerSetting members={[]} busy={false} onTransfer={vi.fn()}/>)
    expect(screen.getByRole('combobox',{name:'Next Manager'}).className).toContain('ui-field')
    expect((screen.getByRole('combobox',{name:'Next Manager'}) as HTMLButtonElement).disabled).toBe(true)
    rerender(<TransferManagerSetting members={[agent('Robin')]} busy={false} onTransfer={vi.fn()}/>)
    expect((screen.getByRole('combobox',{name:'Next Manager'}) as HTMLButtonElement).disabled).toBe(false)
})
