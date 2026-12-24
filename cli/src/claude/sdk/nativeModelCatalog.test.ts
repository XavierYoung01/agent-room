import { describe, expect, it, vi } from 'vitest'
import { bindNativeModelCatalog, listNativeClaudeModels } from './nativeModelCatalog'

describe('native Claude model catalog',()=>{
 it('reads SDK control metadata afresh without a prompt; old cleanup cannot erase its successor',async()=>{
  const supportedModels=vi.fn().mockResolvedValueOnce([{value:'first',displayName:'First',supportedEffortLevels:['low','high']}]).mockResolvedValue([{value:'second',displayName:'Second'}])
  const release=bindNativeModelCatalog('native',{supportedModels})
  expect((await listNativeClaudeModels('native')).models[0]?.value).toBe('first')
  expect((await listNativeClaudeModels('native')).models[0]?.value).toBe('second')
  const next=bindNativeModelCatalog('native',{supportedModels})
  release()
  expect((await listNativeClaudeModels('native')).models[0]?.value).toBe('second')
  next()
  await expect(listNativeClaudeModels('native')).rejects.toThrow('unavailable')
 })
 it('rejects a stale response after identity cleanup and validates native output',async()=>{
  let done!:(value:unknown)=>void
  const supportedModels=vi.fn(()=>new Promise<any>(resolve=>{done=resolve}))
  const release=bindNativeModelCatalog('native',{supportedModels})
  const first=listNativeClaudeModels('native'),second=listNativeClaudeModels('native')
  expect(supportedModels).toHaveBeenCalledTimes(1)
  release();done([{value:'native-model',displayName:'Old'}])
  await expect(first).rejects.toThrow('binding changed');await expect(second).rejects.toThrow('binding changed')
  const invalid=bindNativeModelCatalog('native',{supportedModels:vi.fn().mockResolvedValue([{value:'',displayName:'Invalid'}])})
  await expect(listNativeClaudeModels('native')).rejects.toThrow()
  invalid()
 })
})
