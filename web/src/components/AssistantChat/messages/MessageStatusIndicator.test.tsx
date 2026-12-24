import { afterEach, expect, it } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { I18nProvider } from '@/lib/i18n-context'
import { MessageStatusIndicator } from './MessageStatusIndicator'
afterEach(()=>{cleanup();localStorage.removeItem('hapi-lang')})
it('shows a localized queue label and removes it after confirmed invocation',()=>{
    localStorage.setItem('hapi-lang','zh-CN')
    const view=render(<I18nProvider><MessageStatusIndicator status="queued" /></I18nProvider>)
    expect(screen.getByRole('status',{name:'排队中'})).toBeInTheDocument()
    view.rerender(<I18nProvider><MessageStatusIndicator status="sent" /></I18nProvider>)
    expect(screen.queryByRole('status')).toBeNull()
})
it('shows proven Room reading without pretending the native queue was consumed',()=>{
    localStorage.setItem('hapi-lang','zh-CN')
    const view=render(<I18nProvider><MessageStatusIndicator status="queued" roomRead={{source:'mcp-result'}}/></I18nProvider>)
    expect(screen.getByRole('status',{name:'已读'})).toHaveAttribute('title','已通过房间工具读取；排队输入尚未被原生回合接收。')
    expect(screen.queryByText('排队中')).toBeNull()
    view.rerender(<I18nProvider><MessageStatusIndicator status="queued"/></I18nProvider>)
    expect(screen.getByRole('status',{name:'排队中'})).toBeInTheDocument()
    view.rerender(<I18nProvider><MessageStatusIndicator status="failed" roomRead={{source:'mcp-result'}}/></I18nProvider>)
    expect(screen.queryByText('已读')).toBeNull()
})
