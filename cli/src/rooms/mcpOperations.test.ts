import {describe,it,expect} from 'vitest'
import {mkdtempSync,rmSync,chmodSync,writeFileSync,readFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {RoomMcpOperations} from './mcpOperations'
import {withNativeRoomInstructions} from './nativeInstructions'
describe('Room operation identities',()=>{
 it('persists uncertain operations, rejects fresh duplicates, and uses explicit retry once',()=>{
  const dir=mkdtempSync(join(tmpdir(),'room-ops-'));try {
   const file=join(dir,'journal.json'),a=new RoomMcpOperations(file),body={text:'same',to:'manager'}
   const first=a.begin('/post',body,'credential-a')
   const b=new RoomMcpOperations(file)
   expect(()=>b.begin('/post',body,'credential-a')).toThrow('unsettled')
   expect(b.begin('/post',{to:'manager',text:'same'},'credential-a',first.retry).commandId).toBe(first.commandId)
   expect(()=>b.begin('/post',{text:'other',to:'manager'},'credential-a',first.retry)).toThrow('body changed')
   expect(()=>b.begin('/post',body,'credential-b',first.retry)).toThrow('identity changed')
   b.settle(first.commandId,'delivered',false)
   expect(b.begin('/post',body,'credential-a',first.retry).result).toBe('delivered')
   expect(b.begin('/post',body,'credential-a').commandId).not.toBe(first.commandId)
   chmodSync(file,0o644);expect(()=>b.list()).toThrow('Unsafe')
  }finally{rmSync(dir,{recursive:true,force:true})}
 })
 it('does not overwrite a locked or malformed journal',()=>{
  const dir=mkdtempSync(join(tmpdir(),'room-ops-'));try{
   const file=join(dir,'journal.json');writeFileSync(file+'.lock','locked',{mode:0o600})
   expect(()=>new RoomMcpOperations(file).begin('/post',{},'a')).toThrow()
   expect(new RoomMcpOperations(file).list()).toEqual([])
  }finally{rmSync(dir,{recursive:true,force:true})}
 })
 it('preserves custom instructions without accumulating protocol blocks',()=>{
  const once=withNativeRoomInstructions('User custom rules')
  expect(withNativeRoomInstructions(once)).toBe(once)
  expect(once).toContain('User custom rules')
  expect(once.match(/<agent_room_protocol/g)).toHaveLength(1)
  expect(once).toContain('Work is managed through visible messages')
  expect(once).toContain('never substitute a message ID')
  expect(once).toContain('final conversation response is one brief confirmation')
  expect(once).toContain('do not supply nativeTurnId')
  expect(withNativeRoomInstructions('Custom\n<agent_room_protocol version="2">old instructions</agent_room_protocol>')).not.toContain('old instructions')
  expect(once).toContain('NO task prompt is sent at startup')
  expect(once).toContain("to:'owner'")
  expect(once).toContain('choose restore versus a new Agent')
  expect(once).not.toContain('Only the owner restores archived workers')
  expect(once).toContain('instead of copying it')
 })
})

it('reclaims a proven dead process lock but retains an uncertain operation after restart',()=>{
 const dir=mkdtempSync(join(tmpdir(),'room-ops-stale-'));try{
 const file=join(dir,'ops.json'),journal=new RoomMcpOperations(file),first=journal.begin('/post',{text:'a'},'a')
 writeFileSync(file+'.lock',JSON.stringify({pid:99999999,marker:'dead'}),{mode:0o600})
 expect(journal.begin('/post',{text:'a'},'a',first.retry).commandId).toBe(first.commandId)
 }finally{rmSync(dir,{recursive:true,force:true})}
})

it('keeps a pending creation separate from visible messages without dropping its identity',()=>{
 const dir=mkdtempSync(join(tmpdir(),'room-ops-lanes-'));try {
  const file=join(dir,'journal.json'),journal=new RoomMcpOperations(file)
  const create=journal.begin('/api/room-tools/create-agent',{provider:'claude',workspace:'/tmp'},'a')
  const original=JSON.parse(readFileSync(file,'utf8'))[0]
  writeFileSync(file,JSON.stringify([original,...Array.from({length:199},(_,i)=>({...original,retry:'old-'+i,commandId:'old-'+i,path:'/api/room-tools/post-short',state:'settled',result:'posted'}))]))
  for(let i=0;i<3;i++) {
   const post=journal.begin('/api/room-tools/post-short',{to:'owner',text:'Report '+i},'a')
   journal.settle(post.commandId,'posted',false)
  }
  expect(journal.list().find(op=>op.retry===create.retry)?.state).toBe('pending')
  expect(()=>journal.begin('/api/room-tools/create-agent',{provider:'claude',workspace:'/other'},'a')).toThrow('unsettled')
  expect(journal.begin('/api/room-tools/create-agent',{workspace:'/tmp',provider:'claude'},'a',create.retry).commandId).toBe(create.commandId)
  expect(()=>journal.begin('/api/room-tools/create-agent',{provider:'claude',workspace:'/other'},'a',create.retry)).toThrow('body changed')
  expect(()=>journal.begin('/api/room-tools/create-agent',{provider:'claude',workspace:'/tmp'},'b',create.retry)).toThrow('identity changed')
 }finally{rmSync(dir,{recursive:true,force:true})}
})
it('keeps post aliases and forwards behind the same uncertain visible-message fence',()=>{
 const dir=mkdtempSync(join(tmpdir(),'room-ops-message-'));try {
  const journal=new RoomMcpOperations(join(dir,'journal.json'))
  journal.begin('/api/room-tools/post-short',{to:'owner',text:'Original'},'a')
  for(const path of ['/api/room-tools/post','/api/room-tools/forward'])
   expect(()=>journal.begin(path,{text:'changed'},'a')).toThrow('unsettled')
 }finally{rmSync(dir,{recursive:true,force:true})}
})
