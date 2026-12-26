import { describe, expect, it, vi } from 'vitest'
import { RoomMessageReadTracker } from './messageReadTracker'
const id = '11111111-1111-4111-8111-111111111111'
function fixture(provider: 'claude' | 'codex') {
    let identity: { token: string; nativeSessionKey: string; provider: typeof provider } | null = { token:'token',nativeSessionKey:'session',provider }
    const send = vi.fn(async (_credential: string, _evidence: unknown) => {})
    return { tracker:new RoomMessageReadTracker(() => identity,send),send,setIdentity:(next: typeof identity) => { identity=next } }
}
const claude = (type: string, content: unknown, session_id='session') => ({type,session_id,parent_tool_use_id:null,message:{content}})
describe('provider-confirmed Room readers', () => {
    it('does not mark a queued prompt or fetched MCP body, only a bound Claude input echo', async () => {
        const f=fixture('claude'); f.tracker.notePrompt('hello',[id]); f.tracker.cacheMcpResponse('body','proof')
        await f.tracker.flush(); expect(f.send).not.toHaveBeenCalled()
        f.tracker.observeClaude(claude('user','hello','other')); await f.tracker.flush(); expect(f.send).not.toHaveBeenCalled()
        f.tracker.observeClaude(claude('user','hello')); await f.tracker.flush()
        expect(f.send).toHaveBeenCalledWith('token',{nativeSessionKey:'session',deliveryIds:[id]})
        f.tracker.observeClaude(claude('user','hello')); await f.tracker.flush(); expect(f.send).toHaveBeenCalledTimes(1)
    })
    it('confirms exact Claude reply UUIDs but never synthetic API errors or unrelated turns', async () => {
        const f=fixture('claude');f.tracker.notePrompt('hello',[id],'prompt')
        f.tracker.observeClaude({...claude('assistant',[]),user_message_uuid:'other'})
        f.tracker.observeClaude({...claude('assistant',[]),user_message_uuid:'prompt',error:'authentication_failed'})
        await f.tracker.flush();expect(f.send).not.toHaveBeenCalled()
        f.tracker.observeClaude({...claude('assistant',[]),user_message_uuids:['prompt']})
        await f.tracker.flush();expect(f.send).toHaveBeenCalledTimes(1)
    })
    it('confirms only exact successful referenced/read tool results, not IDs or errors', async () => {
        const f=fixture('claude'); f.tracker.cacheMcpResponse('original text','proof')
        f.tracker.observeClaude(claude('assistant',[{type:'tool_use',id:'call',name:'mcp__hapi__room_message'}]))
        f.tracker.observeClaude(claude('user',[{type:'tool_result',tool_use_id:'call',content:'reference ID only'}]))
        await f.tracker.flush(); expect(f.send).not.toHaveBeenCalled()
        f.tracker.observeClaude(claude('assistant',[{type:'tool_use',id:'call2',name:'mcp__hapi__room_message'}]))
        f.tracker.observeClaude(claude('user',[{type:'tool_result',tool_use_id:'call2',content:[{type:'text',text:'original text'}]}]))
        await f.tracker.flush(); expect(f.send).toHaveBeenCalledTimes(1)
        expect(f.send.mock.calls[0][1]).toMatchObject({proof:'proof',nativeSessionKey:'session'})
    })
    it('rejects errors, child session, cancelled/restored prompts and stale enrollment', async () => {
        const f=fixture('claude'); f.tracker.notePrompt('hello',[id]); f.tracker.discardPrompt(id)
        f.tracker.observeClaude(claude('user','hello'))
        f.tracker.cacheMcpResponse('body','proof');f.tracker.observeClaude(claude('assistant',[{type:'tool_use',id:'call',name:'mcp__hapi__room_read'}]))
        f.tracker.observeClaude(claude('user',[{type:'tool_result',tool_use_id:'call',content:'body',is_error:true}]))
        f.tracker.notePrompt('hello',[id]);f.setIdentity({token:'new',nativeSessionKey:'session',provider:'claude'})
        f.tracker.observeClaude(claude('user','hello')); await f.tracker.flush();expect(f.send).not.toHaveBeenCalled()
    })
    it('discards a cancelled Claude streamed command by its native UUID', async () => {
        const f = fixture('claude')
        f.tracker.notePrompt('queued input', [id], 'native-command')
        f.tracker.discardPrompt('native-command')
        f.tracker.observeClaude({ ...claude('assistant', []), user_message_uuids: ['native-command'] })
        await f.tracker.flush()
        expect(f.send).not.toHaveBeenCalled()
    })
    it('uses Codex actual userMessage clientId and completed parent tool result, never turn/start acceptance', async () => {
        const f=fixture('codex');f.tracker.cacheMcpResponse('body','proof')
        f.tracker.observeCodex('turn/started',{threadId:'session',turn:{id:'turn'}})
        f.tracker.observeCodex('item/completed',{threadId:'other',item:{type:'userMessage',clientId:id}})
        f.tracker.observeCodex('item/completed',{threadId:'session',item:{type:'mcpToolCall',tool:'room_read',status:'failed',result:{content:[{type:'text',text:'body'}]}}})
        await f.tracker.flush();expect(f.send).not.toHaveBeenCalled()
        f.tracker.observeCodex('item/started',{threadId:'session',item:{type:'userMessage',clientId:id}})
        f.tracker.observeCodex('item/completed',{threadId:'session',item:{type:'mcpToolCall',tool:'room_read',status:'completed',result:{content:[{type:'text',text:'body'}]}}})
        await f.tracker.flush();expect(f.send).toHaveBeenCalledTimes(2)
    })
    it('does not infer read after expiry or missing identity; report errors never affect execution', async () => {
        vi.useFakeTimers()
        try {
            const f=fixture('claude');f.tracker.notePrompt('hello',[id]);vi.advanceTimersByTime(300001)
            f.tracker.observeClaude(claude('user','hello'));await f.tracker.flush();expect(f.send).not.toHaveBeenCalled()
            f.setIdentity(null);f.tracker.observeClaude(claude('user','hello'))
            const broken=new RoomMessageReadTracker(()=>({token:'t',nativeSessionKey:'s',provider:'codex'}),async()=>{throw new Error('timeout')})
            broken.observeCodex('item/started',{threadId:'s',item:{type:'userMessage',clientId:id}});await expect(broken.flush()).resolves.toBeUndefined()
        } finally {vi.useRealTimers()}
    })
})

it('confirms Pi input only from a native user echo, not queue acceptance or assistant text',async()=>{
    const sent:any[]=[]
    const tracker=new RoomMessageReadTracker(()=>({provider:'pi',token:'room-pi',nativeSessionKey:'native-pi'}),async(token,evidence)=>{sent.push({token,evidence})})
    tracker.notePrompt('Room hello',['delivery-pi'])
    tracker.observePi({role:'assistant',content:[{type:'text',text:'Room hello'}]})
    await tracker.flush();expect(sent).toEqual([])
    tracker.observePi({role:'user',content:[{type:'text',text:'Room hello'}]})
    await tracker.flush();expect(sent).toEqual([{token:'room-pi',evidence:{nativeSessionKey:'native-pi',deliveryIds:['delivery-pi']}}])
})

it('confirms Antigravity prompt and room_read/room_message tool results only for the bound ACP session',async()=>{
    const sent:any[]=[]
    const tracker=new RoomMessageReadTracker(()=>({provider:'agy',token:'room-agy',nativeSessionKey:'native-agy'}),async(token,evidence)=>{sent.push({token,evidence})})
    tracker.notePrompt('Agy hello',['delivery-agy'])
    tracker.cacheMcpResponse('Room message content','proof-agy')
    tracker.observeAgy('other-session',{type:'prompt',text:'Agy hello'})
    await tracker.flush();expect(sent).toEqual([])
    tracker.observeAgy('native-agy',{type:'prompt',text:'Agy hello'})
    tracker.observeAgy('native-agy',{type:'toolResult',toolName:'mcp__hapi__room_read',content:'Room message content',isError:false})
    await tracker.flush()
    expect(sent).toHaveLength(2)
    expect(sent[0]).toEqual({token:'room-agy',evidence:{nativeSessionKey:'native-agy',deliveryIds:['delivery-agy']}})
    expect(sent[1].evidence).toMatchObject({nativeSessionKey:'native-agy',proof:'proof-agy'})
})
