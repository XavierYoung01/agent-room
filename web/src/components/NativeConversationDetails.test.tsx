import { beforeEach, describe, expect, it } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { NativeConversationDetails, nativeConversationDetails } from './NativeConversationDetails'
import { DEFAULT_SESSION_HEADER_METADATA } from '@/hooks/useSessionHeaderMetadata'
import { I18nProvider } from '@/lib/i18n-context'
import type { Session } from '@/types/api'

const session={id:'s',createdAt:1000,updatedAt:2000,activeAt:3000,model:'native-model',modelReasoningEffort:'high',serviceTier:'fast',metadata:{path:'/work',host:'my-machine',flavor:'codex',worktree:{branch:'task-branch'}}} as Session
const all={...DEFAULT_SESSION_HEADER_METADATA,createdAt:true,updatedAt:true}
describe('native conversation header preferences',()=>{
    beforeEach(()=>localStorage.clear())
    it('renders every selected field and omits each disabled field',()=>{
        const fields=nativeConversationDetails(session,all)
        expect(fields.map(field=>field.key)).toEqual(['agent','model','reasoning','fastMode','lastActive','createdAt','updatedAt','worktree'])
        expect(fields.some(field=>field.key==='machine')).toBe(false)
        for(const field of fields)expect(nativeConversationDetails(session,{...all,[field.key]:false}).some(item=>item.key===field.key)).toBe(false)
    })
    it('never invents missing telemetry or a worktree, and uses Claude effort',()=>{
        expect(nativeConversationDetails({...session,metadata:null,model:null,modelReasoningEffort:null,serviceTier:null,activeAt:0,createdAt:0,updatedAt:0},all)).toEqual([])
        expect(nativeConversationDetails({...session,metadata:{...session.metadata!,flavor:'claude'},effort:'max'},all).find(field=>field.key==='reasoning')?.value).toBe('max')
    })
    it('loads stored choices, removes labels, expands mobile details and keeps them after remount',()=>{
        localStorage.setItem('hapi-session-header-metadata',JSON.stringify({...all,showLabels:false,model:false}))
        const element=<I18nProvider><NativeConversationDetails session={session}/></I18nProvider>
        const first=render(element)
        expect(screen.queryByText('native-model')).toBeNull()
        expect(screen.getByText('Fast')).toHaveClass('hidden')
        fireEvent.click(screen.getByRole('button',{name:'Details'}))
        expect(screen.getByText('Fast')).not.toHaveClass('hidden')
        expect(screen.queryByText(/Machine:/)).toBeNull()
        first.unmount();render(element)
        expect(screen.queryByText('native-model')).toBeNull()
    })
})
