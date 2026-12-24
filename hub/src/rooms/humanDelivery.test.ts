import { describe, expect, it } from 'bun:test'
import { Database } from 'bun:sqlite'
import { RoomStore } from './store'

function fixture(){
    const db=new Database(':memory:'),rooms=new RoomStore(db)
    const room=rooms.createRoom('test',1,{commandId:crypto.randomUUID(),name:'Private',directory:'/tmp',arrangement:''}).snapshot.room
    const manager=room.managerMemberId
    db.prepare("UPDATE room_members SET execution_backend='native-hapi',session_id='fake-private-manager',state='ready' WHERE id=?").run(manager)
    return {db,rooms,room,manager}
}

describe('human Room message delivery',()=>{
    it('defaults to Manager, including notices, and deduplicates retries without changing the body',()=>{
        const f=fixture();try{
            for(const text of ['请检查目录','This is context [仅通知]']){
                const input={commandId:crypto.randomUUID(),text,recipientIds:[]}
                const first=f.rooms.postHumanMessage('test',f.room.id,1,input)
                expect(first.event.recipientIds).toEqual([f.manager]);expect(first.deliveries).toHaveLength(1)
                const envelope=f.rooms.getDeliveryEnvelope(first.deliveries[0].id)
                expect(first.event.payload.text).toBe(`@manager\n${text}`)
                expect(envelope.text).toContain(`Room #${first.event.seq} · You\n\n${first.event.payload.text}`)
                expect(envelope.text).toContain('Message ID: '+first.event.id)
                expect(envelope.text).not.toContain('Room event #')
                expect(f.rooms.postHumanMessage('test',f.room.id,1,input).deliveries.map(d=>d.id)).toEqual(first.deliveries.map(d=>d.id))
                expect(()=>f.rooms.postHumanMessage('test',f.room.id,2,input)).toThrow()
            }
            expect(()=>f.rooms.postHumanMessage('test',f.room.id,2,{commandId:crypto.randomUUID(),text:'bad',recipientIds:[]})).toThrow()
            expect(()=>f.rooms.postHumanMessage('other',f.room.id,1,{commandId:crypto.randomUUID(),text:'bad',recipientIds:[]})).toThrow()
        }finally{f.db.close()}
    })
    it('routes explicit mentions only, rejects hidden recipients and never crosses Rooms',()=>{
        const f=fixture();try{
            const worker=f.rooms.addMember('test',f.room.id,1,{commandId:crypto.randomUUID(),kind:'worker',role:'Worker',provider:'codex',state:'ready',displayName:'Writer',sessionId:'fake-private-worker',machineId:null,capabilities:{message:'exact',interrupt:'exact',resume:'exact',takeover:'exact'}}).member
            const first=f.rooms.postHumanMessage('test',f.room.id,1,{commandId:crypto.randomUUID(),text:'@writer 请检查',recipientIds:[worker.id]})
            expect(first.event.recipientIds).toEqual([worker.id]);expect(first.deliveries.map(d=>d.memberId)).toEqual([worker.id])
            expect(()=>f.rooms.postHumanMessage('test',f.room.id,1,{commandId:crypto.randomUUID(),text:'Hello',recipientIds:[worker.id]})).toThrow()
        }finally{f.db.close()}
    })
})

it('multi-reference owner forwarding is atomic, ordered, bounded and not a read of originals',()=>{
 const f=fixture();try{
  const post=(text:string)=>f.rooms.postHumanMessage('test',f.room.id,1,{commandId:crypto.randomUUID(),text,recipientIds:[]});
  const a=post('original A'),b=post('original B');
  const body={commandId:crypto.randomUUID(),text:'@manager combine these',recipientIds:[f.manager],referenceEventIds:[b.event.id,a.event.id,b.event.id]};
  const result=f.rooms.postHumanMessage('test',f.room.id,1,body);
  expect(result.event.payload.referenceEventIds).toEqual([b.event.id,a.event.id]);expect(result.deliveries).toHaveLength(1);
  const text=f.rooms.getDeliveryEnvelope(result.deliveries[0].id).text;
  expect(text).toContain(`#${a.event.seq} (${a.event.id})`);expect(text).toContain(`#${b.event.seq} (${b.event.id})`);expect(text).not.toContain('original A');
  expect(f.rooms.messageReaders('test',f.room.id,1,[a.event.id,b.event.id])).toEqual([]);
  expect(f.rooms.postHumanMessage('test',f.room.id,1,body).inserted).toBe(false);
  expect(()=>f.rooms.postHumanMessage('test',f.room.id,1,{...body,referenceEventIds:[a.event.id]})).toThrow('different message');
  const other=f.rooms.createRoom('test',1,{commandId:crypto.randomUUID(),name:'Other',directory:'/tmp',arrangement:''}).event;
  const before=f.db.query('SELECT count(*) n FROM room_events').get();
  for(const refs of [[a.event.id,other.id],[a.event.id,crypto.randomUUID()],Array(21).fill(a.event.id)]){
   expect(()=>f.rooms.postHumanMessage('test',f.room.id,1,{...body,commandId:crypto.randomUUID(),referenceEventIds:refs})).toThrow();
   expect(f.db.query('SELECT count(*) n FROM room_events').get()).toEqual(before);
  }
  expect(()=>f.rooms.postHumanMessage('test',f.room.id,1,{...body,commandId:crypto.randomUUID(),replyToEventId:a.event.id})).toThrow();
  expect(()=>f.rooms.postHumanMessage('test',f.room.id,2,{...body,commandId:crypto.randomUUID()})).toThrow();
  expect(f.db.query('PRAGMA foreign_key_check').all()).toEqual([]);
 }finally{f.db.close()}
});
