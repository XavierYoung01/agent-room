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

it('uses fresh read-only list_models control rather than cached SDK initialization', async () => {
    const supportedModels = vi.fn().mockResolvedValue([{ value: 'cached', displayName: 'Cached' }])
    const request = vi.fn().mockResolvedValueOnce({ response: { models: [{ value: 'first', displayName: 'First' }] } })
        .mockResolvedValueOnce({ response: { models: [{ value: 'second', displayName: 'Second' }] } })
    const release = bindNativeModelCatalog('live-native', { supportedModels, request })
    try {
        expect(await listNativeClaudeModels('live-native')).toMatchObject({ freshness: 'live', models: [{ value: 'first' }] })
        expect(await listNativeClaudeModels('live-native')).toMatchObject({ freshness: 'live', models: [{ value: 'second' }] })
        expect(request).toHaveBeenCalledWith({ subtype: 'list_models' })
        expect(supportedModels).not.toHaveBeenCalled()
    } finally { release() }
})

it('marks old SDK initialization snapshots honestly without an observation timestamp', async () => {
    const release = bindNativeModelCatalog('old-native', { supportedModels: vi.fn().mockResolvedValue([{ value: 'old', displayName: 'Old' }]) })
    try {
        const result = await listNativeClaudeModels('old-native')
        expect(result.freshness).toBe('startup')
        expect(result.observedAt).toBeUndefined()
    } finally { release() }
})

it('falls back only for an unsupported native request and fails closed for real failures', async () => {
    const supportedModels = vi.fn().mockResolvedValue([{ value: 'old', displayName: 'Old' }])
    const request = vi.fn().mockRejectedValueOnce(new Error('Unknown control request: list_models'))
        .mockRejectedValueOnce(new Error('Disconnected'))
    const release = bindNativeModelCatalog('compat-native', { supportedModels, request })
    try {
        expect((await listNativeClaudeModels('compat-native')).freshness).toBe('startup')
        await expect(listNativeClaudeModels('compat-native')).rejects.toThrow('Disconnected')
        expect(supportedModels).toHaveBeenCalledTimes(1)
    } finally { release() }
})
