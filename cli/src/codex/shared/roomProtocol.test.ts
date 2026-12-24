import {expect,it,vi,afterEach} from 'vitest'
import {mkdtemp,rm,readdir,stat} from 'node:fs/promises'
import {assertRoomProtocolResumeIsCold,ensureRoomProtocol} from './roomProtocol'
const dirs:string[]=[];afterEach(async()=>{for(const d of dirs.splice(0))await rm(d,{recursive:true,force:true})})
async function setup(){const dir=await mkdtemp('/tmp/room-protocol-');dirs.push(dir);return dir}
it('inserts developer context once, persists confirmation and does not start a model turn',async()=>{
 const dir=await setup(),request=vi.fn().mockResolvedValue({}),client={request} as any
 await ensureRoomProtocol(client,dir,'hapi','native');await ensureRoomProtocol(client,dir,'hapi','native')
 expect(request).toHaveBeenCalledOnce();expect(request.mock.calls[0]).toEqual(['thread/inject_items',expect.objectContaining({threadId:'native',items:[expect.objectContaining({role:'developer'})]})])
 expect((await stat(dir+'/'+(await readdir(dir))[0])).mode&0o777).toBe(0o600)
 await ensureRoomProtocol(client,dir,'neighbor','other-native');expect(request).toHaveBeenCalledTimes(2)
})
it('fences uncertain insertion across process restart, without repeating or accepting input',async()=>{
 const dir=await setup(),request=vi.fn().mockRejectedValue(Error('transport lost'))
 await expect(ensureRoomProtocol({request} as any,dir,'hapi','native')).rejects.toThrow('transport lost')
 const next=vi.fn();await expect(ensureRoomProtocol({request:next} as any,dir,'hapi','native')).rejects.toThrow('unconfirmed native insertion');expect(next).not.toHaveBeenCalled()
})
it('rejects a loaded external thread before resume overrides can be silently ignored',async()=>{
 const request=vi.fn().mockResolvedValueOnce({data:['neighbor'],nextCursor:'page2'}).mockResolvedValueOnce({data:['native'],nextCursor:null})
 await expect(assertRoomProtocolResumeIsCold({request} as any,'native')).rejects.toThrow('already loaded')
 expect(request.mock.calls.map(([method])=>method)).toEqual(['thread/loaded/list','thread/loaded/list'])
})
it('allows a cold thread, never mutating the conversation during inspection',async()=>{
 const request=vi.fn().mockResolvedValue({data:['neighbor'],nextCursor:null})
 await assertRoomProtocolResumeIsCold({request} as any,'native')
 expect(request.mock.calls).toEqual([['thread/loaded/list',{cursor:undefined}]])
})
it.each([{data:null},{data:[],nextCursor:'loop'}])('fails closed on invalid or looping native inspection (%j)',async page=>{
 const request=vi.fn().mockResolvedValue(page)
 await expect(assertRoomProtocolResumeIsCold({request} as any,'native')).rejects.toThrow()
 expect(request.mock.calls.length).toBeLessThanOrEqual(2)
})
