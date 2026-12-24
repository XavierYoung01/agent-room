import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/lib/i18n-context'
import { VoiceInputErrorNotice } from './VoiceInputErrorNotice'
import { dictationErrorMessage } from '@/hooks/dictationError'
import { ApiError } from '@/api/client'

afterEach(() => { cleanup();vi.useRealTimers() })
it('dismisses without submitting or changing the draft',()=>{
 const submitted=vi.fn(),dismissed=vi.fn()
 render(<I18nProvider><form onSubmit={submitted}><VoiceInputErrorNotice error="Failure" onDismiss={dismissed}/><textarea defaultValue="Keep this draft" aria-label="Draft"/></form></I18nProvider>)
 fireEvent.click(screen.getByRole('button',{name:'Dismiss voice error'}))
 expect(screen.queryByRole('alert')).toBeNull()
 expect(screen.getByRole('textbox')).toHaveValue('Keep this draft')
 expect(submitted).not.toHaveBeenCalled();expect(dismissed).toHaveBeenCalledOnce()
})
it('expires even when the parent rerenders; shows a later failure again',()=>{
 vi.useFakeTimers();const dismiss=vi.fn()
 const view=(error:string|null)=> <I18nProvider><VoiceInputErrorNotice error={error} onDismiss={()=>dismiss()}/></I18nProvider>
 const {rerender}=render(view('Failure'))
 act(()=>vi.advanceTimersByTime(4000));rerender(view('Failure'))
 act(()=>vi.advanceTimersByTime(2000));expect(screen.queryByRole('alert')).toBeNull();expect(dismiss).toHaveBeenCalledOnce()
 rerender(view(null));rerender(view('Failure'));expect(screen.getByRole('alert')).toBeVisible()
})
it('identifies upstream credentials independently of website login',()=>{
 expect(dictationErrorMessage(new ApiError('upstream',502,'voice_provider_auth'),'failed')).toBe('The voice API key was rejected. Update it in Settings > Voice.')
 expect(dictationErrorMessage(new Error('microphone denied'),'failed')).toBe('microphone denied')
})
