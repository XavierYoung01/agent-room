import { expect, test } from 'bun:test'
import { localRoomRunner } from './localRunner'
import type { Machine } from '../sync/syncEngine'
const machine=(id:string,host:string,active=true,capabilities=['launch-native-room-task'])=>({id,active,metadata:{host,capabilities}} as Machine)
test('local Runner selection never falls back to remote, stale or ambiguous machines',()=>{
    const local=machine('local','this-host')
    expect(localRoomRunner([machine('remote','elsewhere'),local],'this-host')).toBe(local)
    expect(localRoomRunner([machine('remote','elsewhere')],'this-host')).toBeNull()
    expect(localRoomRunner([machine('offline','this-host',false)],'this-host')).toBeNull()
    expect(localRoomRunner([machine('ordinary','this-host',true,[])],'this-host')).toBeNull()
    expect(localRoomRunner([local,machine('other-local','this-host')],'this-host')).toBeNull()
})
