import {expect,it} from 'bun:test'
import {SyncEngine} from './syncEngine'
function queued(content:unknown,scheduledAt:number|null=null,deliveryState?:'indeterminate') {
 return {content,scheduledAt,deliveryState}
}
function check(messages:ReturnType<typeof queued>[],onlyCompaction=false) {
 return SyncEngine.prototype.hasUninvokedMessages.call({store:{messages:{getUninvokedLocalMessages:()=>messages}}} as unknown as SyncEngine,'fixed-session',onlyCompaction)
}
it('blocks compaction on native queued/unknown input but not future unsent schedules',()=>{
 expect(check([queued({role:'user',content:{type:'text',text:'hello'}})])).toBe(true)
 expect(check([queued({},Date.now()+60_000)])).toBe(false)
 expect(check([queued({},Date.now()+60_000,'indeterminate')])).toBe(true)
 expect(check([])).toBe(false)
})
it('suppresses active steer while a compact command is queued, including legacy plain content',()=>{
 for(const content of [{type:'text',text:'/compact'},' /compact\n'])expect(check([queued({role:'user',content})],true)).toBe(true)
 expect(check([queued({role:'user',content:{type:'text',text:'discuss /compact'}})],true)).toBe(false)
})
