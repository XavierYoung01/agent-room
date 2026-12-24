import {afterEach,describe,it,expect} from 'bun:test'
import {Database} from 'bun:sqlite'
import {RoomStore} from './store'
const uuid=()=>crypto.randomUUID(),fingerprint='a'.repeat(64),dbs:Database[]=[]
afterEach(()=>{for(const db of dbs.splice(0))db.close()})
function fixture() {
    const db=new Database(':memory:');dbs.push(db);db.exec('PRAGMA foreign_keys=ON')
    db.exec('CREATE TABLE sessions(id TEXT PRIMARY KEY,namespace TEXT,machine_id TEXT,metadata TEXT); CREATE TABLE machines(id TEXT PRIMARY KEY,namespace TEXT,active INTEGER); INSERT INTO machines VALUES (\'machine\',\'test\',1)')
    const store=new RoomStore(db),room=store.createRoom('test',1,{commandId:uuid(),name:'Read',directory:'/tmp',arrangement:'Work',native:true}).snapshot.room
    const r=store.native.reservePermanentAgent('test',room.id,1,{commandId:uuid(),role:'manager',displayName:'Manager',provider:'codex',workspace:'/tmp',machineId:'machine',contextPolicy:{mode:'off'}}).reservation
    store.native.markLaunchStarted(room.id,r.commandId)
    const receipt={roomId:room.id,commandId:r.commandId,memberId:r.memberId,launchNonce:r.launchNonce,provider:'codex' as const,nativeSessionKey:uuid(),providerStoreFingerprint:fingerprint,hapiSessionId:uuid(),machineId:'machine',runnerGeneration:'r1'}
    db.prepare('INSERT INTO sessions VALUES (?,?,?,?)').run(receipt.hapiSessionId,'test','machine',JSON.stringify({startedBy:'runner',machineId:'machine',codexSessionId:receipt.nativeSessionKey,codexStoreFingerprint:fingerprint,capabilities:{concurrentClients:true}}))
    store.native.bindTaskSession('test',receipt)
    const issued=store.prepareNativeTaskEnrollment('test',room.id,r.commandId)
    store.activateNativeTaskEnrollment('test',room.id,r.commandId,issued.credentialId,issued.token,issued.hapiSessionId,'r1')
    const post=(text='@manager hello')=>store.postHumanMessage('test',room.id,1,{commandId:uuid(),text,recipientIds:[r.memberId]})
    return {db,store,room,r,receipt,issued,post}
}

describe('automatic private-chat release version',()=>{
 it('does not release a later hold even at the same control epoch',()=>{
  const f=fixture(),first=f.store.setNativeOwnerControl('test',f.room.id,1,f.r.memberId,0,true)
  const later=f.store.setNativeOwnerControl('test',f.room.id,1,f.r.memberId,0,true)
  expect(later.controlUpdatedAt).toBeGreaterThan(first.controlUpdatedAt)
  const stale=f.store.setNativeOwnerControl('test',f.room.id,1,f.r.memberId,0,false,first.controlUpdatedAt)
  expect(stale).toMatchObject({held:true,stale:true})
  expect(f.db.prepare('SELECT automation_held FROM room_members WHERE id=?').get(f.r.memberId)).toMatchObject({automation_held:1})
  const result=f.store.setNativeOwnerControl('test',f.room.id,1,f.r.memberId,0,false,later.controlUpdatedAt)
  expect(result.held).toBe(false)
 })
 it('keeps pending messages intact and claimable after a matching release, while preserving identity guards',()=>{
  const f=fixture(),hold=f.store.setNativeOwnerControl('test',f.room.id,1,f.r.memberId,0,true),post=f.post()
  expect(f.store.nativeDeliveryBindingValid(post.deliveries[0])).toBe(false)
  expect(()=>f.store.setNativeOwnerControl('other',f.room.id,1,f.r.memberId,0,false,hold.controlUpdatedAt)).toThrow()
  expect(()=>f.store.setNativeOwnerControl('test',f.room.id,2,f.r.memberId,0,false,hold.controlUpdatedAt)).toThrow()
  expect(()=>f.store.setNativeOwnerControl('test',f.room.id,1,f.r.memberId,1,false,hold.controlUpdatedAt)).toThrow()
  f.store.setNativeOwnerControl('test',f.room.id,1,f.r.memberId,0,false,hold.controlUpdatedAt)
  expect(f.store.nativeDeliveryBindingValid(post.deliveries[0])).toBe(true)
  expect(f.db.prepare('SELECT state,attempt_count FROM room_deliveries WHERE id=?').get(post.deliveries[0].id)).toEqual({state:'pending',attempt_count:0})
 })
})
