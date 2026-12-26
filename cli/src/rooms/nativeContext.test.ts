import {describe,it,expect} from 'vitest'
import {codexContext,ClaudeNativeContext} from './nativeContext'
describe('native context evidence',()=>{
 it('reads the SDK summary control measurement for the bound session, without guessing a window',()=>{
  const m=new ClaudeNativeContext()
  const event={type:'system',subtype:'room_context_usage',session_id:'one',uuid:'control-1',context_usage:{totalTokens:345,rawMaxTokens:200000,maxTokens:160000}}
  expect(m.observe('one',event)).toMatchObject({usedTokens:345,windowTokens:200000,source:'claude-sdk',measurementId:'control-1'})
  expect(m.observe('other',event)).toBeNull()
  expect(m.observe('one',{...event,parent_tool_use_id:'child'})).toBeNull()
  expect(m.observe('one',{...event,context_usage:{totalTokens:345,maxTokens:160000}})).toBeNull()
  expect(m.observe('one',{...event,context_usage:{totalTokens:NaN,rawMaxTokens:200000}})).toBeNull()
 })
 it('uses last Codex context, never cumulative total or a different thread',()=>{
  const p={threadId:'one',turnId:'turn',tokenUsage:{last:{totalTokens:90},total:{totalTokens:9000},modelContextWindow:100}}
  expect(codexContext('one','thread/tokenUsage/updated',p)?.usedTokens).toBe(90)
  expect(codexContext('two','thread/tokenUsage/updated',p)).toBeNull()
  expect(codexContext('one','thread/tokenUsage/updated',{...p,tokenUsage:{total:{totalTokens:9000},modelContextWindow:100}})).toBeNull()
 })
 it('pairs parent Claude prompt usage with an explicit model window, invalidates on compact',()=>{
  const m=new ClaudeNativeContext()
  expect(m.observe('one',{type:'assistant',session_id:'other',uuid:'a',message:{usage:{input_tokens:50,output_tokens:1}}})).toBeNull()
  expect(m.observe('one',{type:'result',session_id:'one',modelUsage:{model:{inputTokens:9999,contextWindow:100}}})).toBeNull()
  m.observe('one',{type:'assistant',session_id:'one',uuid:'a',message:{usage:{input_tokens:50,output_tokens:1,cache_read_input_tokens:20}}})
  expect(m.observe('one',{type:'result',session_id:'one',modelUsage:{model:{inputTokens:9999,contextWindow:100}}})?.usedTokens).toBe(71)
  m.observe('one',{type:'system',subtype:'compact_boundary',session_id:'one'})
  expect(m.observe('one',{type:'result',session_id:'one',modelUsage:{model:{contextWindow:100}}})).toBeNull()
 })
})

it.each([
 {session_id:'one',compact_metadata:{pre_tokens:850231,post_tokens:21307}},
 {sessionId:'one',compactMetadata:{preTokens:850231,postTokens:21307}}
])('retains the committed post-compact count through synthetic errors and summary-accounting zero ($compact_metadata)', boundary => {
 const meter=new ClaudeNativeContext()
 meter.observe('one',{type:'system',subtype:'room_context_usage',session_id:'one',uuid:'before',context_usage:{totalTokens:850231,rawMaxTokens:1000000}})
 expect(meter.observe('one',{type:'system',subtype:'compact_boundary',uuid:'boundary',...boundary})).toMatchObject({usedTokens:21307,windowTokens:1000000,measurementId:'boundary',nativeSessionId:'one',source:'claude-sdk'})
 meter.observe('one',{type:'assistant',session_id:'one',uuid:'quota',message:{model:'<synthetic>',usage:{input_tokens:0,output_tokens:0}}})
 expect(meter.observe('one',{type:'result',is_error:true,session_id:'one',modelUsage:{model:{contextWindow:1000000}}})).toBeNull()
 expect(meter.observe('one',{type:'system',subtype:'room_context_usage',session_id:'one',uuid:'zero',context_usage:{totalTokens:0,rawMaxTokens:1000000}})).toBeNull()
 meter.observe('one',{type:'assistant',session_id:'one',uuid:'next',message:{model:'real-model',usage:{input_tokens:100,output_tokens:2,cache_read_input_tokens:30000}}})
 expect(meter.observe('one',{type:'result',session_id:'one',modelUsage:{model:{contextWindow:1000000}}})).toMatchObject({usedTokens:30102,measurementId:'next'})
 expect(meter.observe('one',{type:'system',subtype:'room_context_usage',session_id:'one',uuid:'late-zero',context_usage:{totalTokens:0,rawMaxTokens:1000000}})).toBeNull()
})

it('waits for an authoritative window from the same query, then pairs it with the compact boundary UUID',()=>{
 const meter=new ClaudeNativeContext()
 const boundary={type:'system',subtype:'compact_boundary',session_id:'one',uuid:'boundary',compact_metadata:{post_tokens:21307}}
 expect(meter.observe('one',boundary)).toBeNull()
 expect(meter.observe('one',{type:'system',subtype:'room_context_usage',session_id:'one',uuid:'summary',context_usage:{totalTokens:0,rawMaxTokens:1000000}})).toMatchObject({usedTokens:21307,measurementId:'boundary',windowTokens:1000000})
 expect(new ClaudeNativeContext().observe('one',boundary)).toBeNull()
 expect(meter.observe('two',{...boundary,session_id:'two'})).toBeNull()
})

it('does not borrow an old model window after the provider changes its model',()=>{
 const meter=new ClaudeNativeContext()
 meter.observe('one',{type:'system',subtype:'init',session_id:'one',model:'first-model'})
 meter.observe('one',{type:'system',subtype:'room_context_usage',session_id:'one',uuid:'old-window',context_usage:{totalTokens:100,rawMaxTokens:1000000,model:'first-model'}})
 meter.observe('one',{type:'system',subtype:'init',session_id:'one',model:'second-model'})
 expect(meter.observe('one',{type:'system',subtype:'compact_boundary',session_id:'one',uuid:'boundary',compactMetadata:{postTokens:21307}})).toBeNull()
 expect(meter.observe('one',{type:'system',subtype:'room_context_usage',session_id:'one',uuid:'new-window',context_usage:{totalTokens:0,rawMaxTokens:200000,model:'second-model'}})).toMatchObject({usedTokens:21307,windowTokens:200000,model:'second-model'})
})

it('keeps missing or invalid compact counts unknown and ignores API-error usage',()=>{
 const meter=new ClaudeNativeContext()
 meter.observe('one',{type:'system',subtype:'room_context_usage',session_id:'one',uuid:'old',context_usage:{totalTokens:850231,rawMaxTokens:1000000}})
 expect(meter.observe('one',{type:'system',subtype:'compact_boundary',session_id:'one',uuid:'bad',compact_metadata:{post_tokens:-1}})).toBeNull()
 meter.observe('one',{type:'assistant',session_id:'one',uuid:'error',isApiErrorMessage:true,message:{model:'real-model',usage:{input_tokens:0,output_tokens:0}}})
 expect(meter.observe('one',{type:'result',session_id:'one',modelUsage:{model:{contextWindow:1000000}}})).toBeNull()
})
