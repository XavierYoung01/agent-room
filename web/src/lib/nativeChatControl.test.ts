import {describe,it,expect,vi} from 'vitest'
import {NativeChatControl} from './nativeChatControl'
describe('native chat lifetimes',()=>{
 it('allows an explicit reception ON without an automatic opening hold',async()=>{
  const request=vi.fn(async()=>({controlUpdatedAt:3}))
  const chat=new NativeChatControl('saved-off-choice',true,request,()=>false)
  expect(request).not.toHaveBeenCalled()
  await chat.setHeld(false)
  expect(request).toHaveBeenCalledExactlyOnceWith(false,false,undefined)
  expect(chat.visibleHeld(true,2)).toBe(false)
 })
 it('never lets an older window release a newer chat in the same browser',async()=>{
  const oldRequest=vi.fn(async()=>({controlUpdatedAt:1})),newRequest=vi.fn(async()=>({controlUpdatedAt:2}))
  const old=new NativeChatControl('same-window-binding',false,oldRequest,()=>false)
  const fresh=new NativeChatControl('same-window-binding',false,newRequest,()=>false)
  await old.setHeld(true);const opening=fresh.setHeld(true);const cleanup=old.release(true);await Promise.all([opening,cleanup])
  expect(oldRequest).toHaveBeenCalledTimes(1);expect(newRequest).toHaveBeenCalledTimes(1)
  await fresh.release(true);expect(newRequest).toHaveBeenLastCalledWith(false,true,2)
 })
 it('does not send an automatic release without an acknowledged server version',async()=>{
  const request=vi.fn(async()=>({}));const chat=new NativeChatControl('unknown-version',false,request,()=>false)
  await chat.setHeld(true);await chat.release(true);expect(request).toHaveBeenCalledTimes(1)
  await chat.release();expect(request).toHaveBeenCalledTimes(2)
 })
})
