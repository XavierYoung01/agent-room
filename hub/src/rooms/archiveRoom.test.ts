import {describe,it,expect} from 'bun:test';
import {Database} from 'bun:sqlite';
import {RoomStore} from './store';
import {archiveRoomWithPausedAgents} from './archiveRoom';
function fixture(){const db=new Database(':memory:');db.exec("CREATE TABLE sessions(id TEXT PRIMARY KEY,namespace TEXT,machine_id TEXT,metadata TEXT);CREATE TABLE machines(id TEXT PRIMARY KEY,namespace TEXT,active INTEGER);INSERT INTO machines VALUES('machine','test',1)");const store=new RoomStore(db);const room=store.createRoom('test',1,{commandId:crypto.randomUUID(),name:'Private',directory:'/tmp',arrangement:''}).snapshot.room;
function agent(roomId=room.id,name='Alex'){const r=store.native.reservePermanentAgent('test',roomId,1,{commandId:crypto.randomUUID(),role:name==='Manager'?'manager':'worker',displayName:name,provider:'codex',workspace:'/tmp',machineId:'machine',contextPolicy:{mode:'off'}}).reservation;store.native.markLaunchStarted(roomId,r.commandId);const receipt={roomId,commandId:r.commandId,memberId:r.memberId,launchNonce:r.launchNonce,provider:'codex' as const,nativeSessionKey:crypto.randomUUID(),providerStoreFingerprint:'a'.repeat(64),hapiSessionId:crypto.randomUUID(),machineId:'machine',runnerGeneration:'r1'};db.prepare('INSERT INTO sessions VALUES(?,?,?,?)').run(receipt.hapiSessionId,'test','machine',JSON.stringify({startedBy:'runner',machineId:'machine',codexSessionId:receipt.nativeSessionKey,codexStoreFingerprint:receipt.providerStoreFingerprint,capabilities:{concurrentClients:true}}));store.native.bindTaskSession('test',receipt);const issued=store.prepareNativeTaskEnrollment('test',roomId,r.commandId);store.activateNativeTaskEnrollment('test',roomId,r.commandId,issued.credentialId,issued.token,receipt.hapiSessionId,'r1');return {r,receipt}}
return {db,store,room,agent,input:{commandId:crypto.randomUUID(),confirmation:'Private'}}}
describe('Room archive pauses native Agents',()=>{
 it('uses the exact completed receipt for an offline Agent and still asks Runner to confirm Stop',async()=>{const f=fixture();try{
  const a=f.agent(f.room.id,'Manager');
  f.db.prepare("UPDATE room_native_task_reservations SET state='completed' WHERE room_id=? AND command_id=?")
   .run(f.room.id,a.r.commandId);
  f.db.prepare("UPDATE room_members SET state='offline' WHERE room_id=? AND id=?").run(f.room.id,a.r.memberId);
  const calls:any[]=[];
  const result=await archiveRoomWithPausedAgents(f.store,'test',f.room.id,1,f.input,
   {stopNativeRoomSession:async request=>{calls.push(request);return {operationId:request.operationId,
    hapiSessionId:request.hapiSessionId,state:'stopped' as const}}});
  expect(result.archiveState).toBe('archived');
  expect(calls).toHaveLength(1);
  expect(calls[0].hapiSessionId).toBe(a.receipt.hapiSessionId);
  expect(calls[0].launch.commandId).toBe(a.r.commandId);
 }finally{f.db.close()}});
 it('inspects an old unknown resume before archiving without replaying the launch',async()=>{const f=fixture();try{
  const a=f.agent(f.room.id,'Manager');
  let stops=0,inspections=0;
  const stop=async(request:any)=>{stops++;return {operationId:request.operationId,hapiSessionId:request.hapiSessionId,state:'stopped' as const}};
  await archiveRoomWithPausedAgents(f.store,'test',f.room.id,1,f.input,{stopNativeRoomSession:stop});
  f.store.restoreRoom('test',f.room.id,1,crypto.randomUUID());
  const resume=f.store.native.reservePermanentResume('test',f.room.id,1,a.r.memberId,crypto.randomUUID(),1).reservation;
  f.store.native.markLaunchStarted(f.room.id,resume.commandId);
  f.store.native.markLaunchUnknown(f.room.id,resume.commandId);
  const result=await archiveRoomWithPausedAgents(f.store,'test',f.room.id,1,
   {...f.input,commandId:crypto.randomUUID()},
   {stopNativeRoomSession:stop,inspectNativeRoomTask:async request=>{
    inspections++;
    expect(request.commandId).toBe(resume.commandId);
    return {state:'failed' as const,proof:{...a.receipt,commandId:resume.commandId,
     launchNonce:resume.launchNonce,runnerGeneration:'r2',reason:'verified_exit' as const}};
   }});
  expect(result.archiveState).toBe('archived');
  expect(inspections).toBe(1);
  expect(stops).toBe(1);
  expect(f.store.native.getReservation('test',f.room.id,resume.commandId)?.state).toBe('failed');
 }finally{f.db.close()}});
 it('keeps an unconfirmed launch fenced and returns a retryable archive state',async()=>{const f=fixture();try{
  const a=f.agent(f.room.id,'Manager');
  await archiveRoomWithPausedAgents(f.store,'test',f.room.id,1,f.input,{stopNativeRoomSession:async request=>
   ({operationId:request.operationId,hapiSessionId:request.hapiSessionId,state:'stopped' as const})});
  f.store.restoreRoom('test',f.room.id,1,crypto.randomUUID());
  const resume=f.store.native.reservePermanentResume('test',f.room.id,1,a.r.memberId,crypto.randomUUID(),1).reservation;
  f.store.native.markLaunchStarted(f.room.id,resume.commandId);
  f.store.native.markLaunchUnknown(f.room.id,resume.commandId);
  const result=await archiveRoomWithPausedAgents(f.store,'test',f.room.id,1,
   {...f.input,commandId:crypto.randomUUID()},
   {stopNativeRoomSession:async()=>{throw Error('must not stop')},
    inspectNativeRoomTask:async()=>({state:'unknown_attempt' as const})});
  expect(result.archiveState).toBe('waiting');
  expect(result.pendingAgents).toEqual([{memberId:a.r.memberId,displayName:'Manager',state:'launch-unconfirmed'}]);
  expect(f.store.getSnapshot('test',f.room.id).room.lifecycleState).toBe('active');
 }finally{f.db.close()}});
 it('can archive again after an exact failed resume is settled, without repeating Stop',async()=>{const f=fixture();try{
  const a=f.agent(f.room.id,'Manager');let stops=0;
  const engine={stopNativeRoomSession:async(request:any)=>{stops++;return {operationId:request.operationId,hapiSessionId:request.hapiSessionId,state:'stopped' as const}}};
  await archiveRoomWithPausedAgents(f.store,'test',f.room.id,1,f.input,engine);
  f.store.restoreRoom('test',f.room.id,1,crypto.randomUUID());
  const resume=f.store.native.reservePermanentResume('test',f.room.id,1,a.r.memberId,crypto.randomUUID(),1).reservation;
  f.store.native.markLaunchStarted(f.room.id,resume.commandId);f.store.native.markLaunchUnknown(f.room.id,resume.commandId);
  const next={...f.input,commandId:crypto.randomUUID()};
  expect((await archiveRoomWithPausedAgents(f.store,'test',f.room.id,1,next,engine)).archiveState).toBe('waiting');
  f.store.native.settleExitedResume('test',{...a.receipt,commandId:resume.commandId,launchNonce:resume.launchNonce,runnerGeneration:'r2',reason:'verified_exit'});
  expect((await archiveRoomWithPausedAgents(f.store,'test',f.room.id,1,next,engine)).archiveState).toBe('archived');
  expect(stops).toBe(1);
  expect(f.store.getSnapshot('test',f.room.id).members.find(m=>m.id===a.r.memberId)).toMatchObject({state:'offline',controlEpoch:1,sessionId:a.receipt.hapiSessionId});
 }finally{f.db.close()}});
 it('holds all targets before stopping, archives after exact receipts and keeps neighbor/context identities',async()=>{const f=fixture();try{const a=f.agent(f.room.id,'Manager'),b=f.agent(f.room.id,'Casey'),other=f.store.createRoom('test',1,{commandId:crypto.randomUUID(),name:'Neighbor',directory:'/tmp',arrangement:''}).snapshot.room,n=f.agent(other.id,'Neighbor');const calls:string[]=[];
 const engine={stopNativeRoomSession:async(request:any)=>{expect(f.store.getSnapshot('test',f.room.id).members.filter(m=>m.executionBackend==='native-hapi').every(m=>m.automationHeld)).toBe(true);calls.push(request.hapiSessionId);return {operationId:request.operationId,hapiSessionId:request.hapiSessionId,state:'stopped' as const}}};
 const result=await archiveRoomWithPausedAgents(f.store,'test',f.room.id,1,f.input,engine);expect(result.archiveState).toBe('archived');expect(result.snapshot.room.lifecycleState).toBe('deleted');expect(calls.sort()).toEqual([a.receipt.hapiSessionId,b.receipt.hapiSessionId].sort());expect(result.event?.payload.nativeAgentsStopped).toBe(true);
 for(const agent of [a,b])expect(result.snapshot.members.find(m=>m.id===agent.r.memberId)).toMatchObject({sessionId:agent.receipt.hapiSessionId,state:'offline',controlEpoch:1});expect(f.store.getSnapshot('test',other.id).members.find(m=>m.id===n.r.memberId)).toMatchObject({state:'ready',controlEpoch:0});
 await archiveRoomWithPausedAgents(f.store,'test',f.room.id,1,f.input,engine);expect(calls).toHaveLength(2);expect(f.db.query('PRAGMA foreign_key_check').all()).toEqual([])
 }finally{f.db.close()}});
 it('persists unknown through reopening and inspects the same stop without replay',async()=>{const f=fixture();try{f.agent();const requests:any[]=[];let settled=false;const engine={stopNativeRoomSession:async(request:any)=>{requests.push(request);return {operationId:request.operationId,hapiSessionId:request.hapiSessionId,state:settled?'stopped' as const:'unknown' as const}}};
 const first=await archiveRoomWithPausedAgents(f.store,'test',f.room.id,1,f.input,engine);expect(first.archiveState).toBe('waiting');expect(first.snapshot.room.lifecycleState).toBe('active');expect(first.pendingAgents).toHaveLength(1);settled=true;const reopened=new RoomStore(f.db);const second=await archiveRoomWithPausedAgents(reopened,'test',f.room.id,1,f.input,engine);expect(second.archiveState).toBe('archived');expect(requests[0].inspectOnly).toBeUndefined();expect(requests[1]).toEqual({...requests[0],inspectOnly:true});
 }finally{f.db.close()}});
 it('rejects owner/namespace/name/identity changes before any external stop and rolls back partial holds',async()=>{const f=fixture();try{const a=f.agent();f.agent(f.room.id,'Casey');let calls=0;const engine={stopNativeRoomSession:async()=>{calls++;throw Error('must not call')}};for(const [namespace,owner,input] of [['other',1,f.input],['test',2,f.input],['test',1,{...f.input,confirmation:'wrong'}]] as const)await expect(archiveRoomWithPausedAgents(f.store,namespace,f.room.id,owner,input,engine)).rejects.toThrow();f.db.prepare('UPDATE room_members SET session_id=NULL WHERE id=?').run(a.r.memberId);await expect(archiveRoomWithPausedAgents(f.store,'test',f.room.id,1,f.input,engine)).rejects.toThrow();expect(calls).toBe(0);expect(f.store.native.listMemberOperations('test',f.room.id)).toEqual([]);
 }finally{f.db.close()}});
 it('does not treat an offline observation as a confirmed process stop',async()=>{const f=fixture();try{const a=f.agent();f.db.prepare("UPDATE room_members SET state='offline' WHERE id=?").run(a.r.memberId);let calls=0;const result=await archiveRoomWithPausedAgents(f.store,'test',f.room.id,1,f.input,{stopNativeRoomSession:async(request:any)=>{calls++;return {operationId:request.operationId,hapiSessionId:request.hapiSessionId,state:'stopped'}}});expect(calls).toBe(1);expect(result.archiveState).toBe('archived');}finally{f.db.close()}});
 it('holds a sending target, resumes the same stop after settlement and never replays delivery',async()=>{const f=fixture();try{const a=f.agent();const eid=(f.db.query('SELECT id FROM room_events WHERE room_id=? LIMIT 1').get(f.room.id) as {id:string}).id,did=crypto.randomUUID();f.db.prepare("INSERT INTO room_deliveries(id,room_id,event_id,member_id,session_id,control_epoch,state,created_at,updated_at) VALUES(?,?,?,?,?,0,'sending',0,0)").run(did,f.room.id,eid,a.r.memberId,a.receipt.hapiSessionId);let calls=0;const engine={stopNativeRoomSession:async(request:any)=>{calls++;return {operationId:request.operationId,hapiSessionId:request.hapiSessionId,state:'stopped' as const}}};expect((await archiveRoomWithPausedAgents(f.store,'test',f.room.id,1,f.input,engine)).archiveState).toBe('waiting');expect(calls).toBe(0);f.db.prepare("UPDATE room_deliveries SET state='unknown' WHERE id=?").run(did);expect((await archiveRoomWithPausedAgents(f.store,'test',f.room.id,1,f.input,engine)).archiveState).toBe('archived');expect(calls).toBe(1);expect(f.db.query('SELECT state FROM room_deliveries WHERE id=?').get(did)).toEqual({state:'unknown'});}finally{f.db.close()}});

});
