import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { ApiClient } from '@/api/client'
import { RoomDirectoryPicker } from './RoomDirectoryPicker'
afterEach(cleanup)
function fixture() { const folders: Record<string, string[]> = { '/home/user': ['first'], '/home/user/first': ['deep'], '/home/user/first/deep': [], '/home': ['user', 'neighbor'], '/': ['home'] }; return { listMachineDirectory: vi.fn(async (_id: string, path: string) => ({ success: true, entries: (folders[path] ?? []).map(name => ({ name, type: 'directory' })) })), nativeRoom: vi.fn(async (_room: string, url: string) => ({ directories: folders[new URL('http://private/'+url).searchParams.get('path')!] ?? [] })) } }
describe('working directory browser', () => {
    it('starts at Home, replaces pages, navigates up to root and commits only explicitly', async () => {
        const api=fixture(),change=vi.fn();render(<RoomDirectoryPicker api={api as unknown as ApiClient} machineId="local" home="/home/user" value="" onChange={change}/>)
        expect(api.listMachineDirectory).not.toHaveBeenCalled()
        fireEvent.click(screen.getByRole('button',{name:'Browse working directory'}));await screen.findByRole('button',{name:'Open folder first'})
        fireEvent.click(screen.getByRole('button',{name:'Open folder first'}));await screen.findByRole('button',{name:'Open folder deep'});expect(screen.queryByRole('button',{name:'Open folder first'})).toBeNull();expect(change).not.toHaveBeenCalled()
        fireEvent.click(screen.getByRole('button',{name:'Open folder deep'}));await screen.findByText('No subfolders')
        fireEvent.click(screen.getByRole('button',{name:'Choose folder'}));expect(change).toHaveBeenCalledWith('/home/user/first/deep')
        fireEvent.click(screen.getByRole('button',{name:'Browse working directory'}));await screen.findByRole('button',{name:'Open folder first'})
        for(const expected of ['Open folder neighbor','Open folder home']){fireEvent.click(screen.getByRole('button',{name:'Parent directory'}));await screen.findByRole('button',{name:expected})}
        expect((screen.getByRole('button',{name:'Parent directory'}) as HTMLButtonElement).disabled).toBe(true)
    })
    it('cancels without saving and reopens the confirmed path through the Room API', async () => {
        const api=fixture(),change=vi.fn();render(<RoomDirectoryPicker api={api as unknown as ApiClient} machineId="local" roomId="room" home="/home/user" value="/home/user/first" onChange={change}/>)
        fireEvent.click(screen.getByRole('button',{name:'Browse working directory'}));await screen.findByRole('button',{name:'Open folder first'})
        fireEvent.click(screen.getByRole('button',{name:'Cancel'}));expect(change).not.toHaveBeenCalled()
        fireEvent.click(screen.getByRole('button',{name:'Browse working directory'}));await screen.findByRole('button',{name:'Open folder deep'})
        expect(api.nativeRoom).toHaveBeenLastCalledWith('room','directories?machineId=local&path=%2Fhome%2Fuser%2Ffirst');expect(api.listMachineDirectory).not.toHaveBeenCalled()
    })
    it('keeps failed folders navigable, refuses confirmation and retries valid names', async () => {
        const api=fixture();api.listMachineDirectory.mockRejectedValueOnce(Error('Not allowed')).mockResolvedValueOnce({success:true,entries:[{name:'..',type:'directory'},{name:'bad/path',type:'directory'},{name:'valid',type:'directory'}]})
        render(<RoomDirectoryPicker api={api as unknown as ApiClient} machineId="local" home="/home/user" value="" onChange={()=>{}}/>);fireEvent.click(screen.getByRole('button',{name:'Browse working directory'}));expect(await screen.findByRole('alert')).toHaveProperty('textContent','Not allowed')
        expect((screen.getByRole('button',{name:'Choose folder'}) as HTMLButtonElement).disabled).toBe(true)
        fireEvent.click(screen.getByRole('button',{name:'Retry'}));await screen.findByRole('button',{name:'Open folder valid'});expect(screen.queryByRole('button',{name:'Open folder ..'})).toBeNull()
    })
    it('does not invent Home or browse without the identified local service', () => {
        const api=fixture();render(<RoomDirectoryPicker api={api as unknown as ApiClient} machineId="" value="" onChange={()=>{}}/>);expect((screen.getByRole('button',{name:'Browse working directory'}) as HTMLButtonElement).disabled).toBe(true);expect(api.listMachineDirectory).not.toHaveBeenCalled()
    })
})
