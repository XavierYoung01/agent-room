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
