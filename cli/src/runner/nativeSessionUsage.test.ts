import {expect,it,vi} from 'vitest'
import {inspectNativeSessionUsage} from './nativeSessionUsage'
const id='00000000-0000-4000-8000-000000000001'
const deps=()=>({run:vi.fn(),readOwners:vi.fn().mockResolvedValue([]),mayBeAlive:vi.fn().mockReturnValue(true),stat:vi.fn().mockResolvedValue({isFile:()=>true}),home:()=>'/private/codex'})
it('uses the native Claude catalog, includes idle live sessions and excludes finished background sessions',async()=>{
 const d=deps();d.run.mockResolvedValue({stdout:JSON.stringify([{sessionId:id,status:'idle'},{sessionId:'done',state:'completed'}])})
 expect(await inspectNativeSessionUsage('claude',[id,'done','missing'],d as any)).toEqual(new Map([[id,'in_use'],['done','not_detected'],['missing','not_detected']]))
 expect(d.run.mock.calls[0][1]).toEqual(['agents','--json'])
})
it.each(['rejected','invalid','schema'])('does not convert failed Claude discovery into free sessions (%s)',async kind=>{
 const d=deps();if(kind==='rejected')d.run.mockRejectedValue(Error('timeout'));else d.run.mockResolvedValue({stdout:kind==='invalid'?'bad':'[{}]'})
 expect((await inspectNativeSessionUsage('claude',[id],d as any)).get(id)).toBe('unknown')
})
it('blocks live store-wide Codex owners and their orphaned servers, without exposing identities',async()=>{
 const d=deps();d.readOwners.mockResolvedValue([{sessions:{private:{threadId:id,active:true}}}]);
 expect((await inspectNativeSessionUsage('codex',[id],d as any)).get(id)).toBe('in_use');expect(d.run).not.toHaveBeenCalled()
 d.mayBeAlive.mockReturnValue(false);d.run.mockResolvedValue({stdout:''});
 expect((await inspectNativeSessionUsage('codex',[id],d as any)).get(id)).toBe('not_detected')
})
it('checks native Codex writer files, not their existence alone, and keeps inspection errors unknown',async()=>{
 const d=deps();d.run.mockResolvedValue({stdout:`p123\nn/private/codex/thread-writer-locks/${id}.lock\n`})
 expect((await inspectNativeSessionUsage('codex',[id],d as any)).get(id)).toBe('in_use')
 d.run.mockRejectedValue({code:1,stdout:'',stderr:''});expect((await inspectNativeSessionUsage('codex',[id],d as any)).get(id)).toBe('not_detected')
 d.run.mockRejectedValue({code:1,stdout:'',stderr:'Permission denied'});expect((await inspectNativeSessionUsage('codex',[id],d as any)).get(id)).toBe('unknown')
 d.readOwners.mockRejectedValue(Error('corrupt'));expect((await inspectNativeSessionUsage('codex',[id],d as any)).get(id)).toBe('unknown')
})
it('missing Codex writer files are not active; permission failures and non-files remain unknown',async()=>{
 const d=deps();d.stat.mockRejectedValue({code:'ENOENT'});expect((await inspectNativeSessionUsage('codex',[id],d as any)).get(id)).toBe('not_detected')
 d.stat.mockRejectedValue({code:'EACCES'});expect((await inspectNativeSessionUsage('codex',[id],d as any)).get(id)).toBe('unknown')
 d.stat.mockResolvedValue({isFile:()=>false});expect((await inspectNativeSessionUsage('codex',[id],d as any)).get(id)).toBe('unknown')
 expect(d.run).not.toHaveBeenCalled()
})

it('leaves unresolved native creations unknown instead of claiming the target is free',async()=>{
 const d=deps();d.readOwners.mockResolvedValue([{pendingCreations:['unbound'],sessions:{}}]);expect((await inspectNativeSessionUsage('codex',[id],d as any)).get(id)).toBe('unknown');expect(d.run).not.toHaveBeenCalled()
})

it('checks Antigravity conversation DB open descriptors via lsof',async()=>{
 const d={...deps(),agyHome:()=>'/private/agy',stat:vi.fn().mockResolvedValue({isFile:()=>true,isSymbolicLink:()=>false})};d.run.mockResolvedValue({stdout:`p456\nn/private/agy/conversations/${id}.db\n`})
 expect((await inspectNativeSessionUsage('agy',[id],d as any)).get(id)).toBe('in_use')
 d.run.mockRejectedValue({code:1,stdout:'',stderr:''});expect((await inspectNativeSessionUsage('agy',[id],d as any)).get(id)).toBe('not_detected')
 d.stat.mockRejectedValue({code:'ENOENT'});expect((await inspectNativeSessionUsage('agy',[id],d as any)).get(id)).toBe('not_detected')
})
