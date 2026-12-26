import { afterEach, expect, it } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { I18nProvider } from '@/lib/i18n-context'
import { MessageStatusIndicator, MessageDeliveryDetail } from './MessageStatusIndicator'
afterEach(()=>{cleanup();localStorage.removeItem('hapi-lang')})
it('shows a localized queue label and removes it after confirmed invocation',()=>{
    localStorage.setItem('hapi-lang','zh-CN')
    const view=render(<I18nProvider><MessageStatusIndicator status="queued" /></I18nProvider>)
    expect(screen.getByRole('status',{name:'排队等待接收'})).toBeInTheDocument()
    view.rerender(<I18nProvider><MessageStatusIndicator status="sent" /></I18nProvider>)
    expect(screen.queryByRole('status')).toBeNull()
})
it('shows proven Room reading without pretending the native queue was consumed',()=>{
    localStorage.setItem('hapi-lang','zh-CN')
    const view=render(<I18nProvider><MessageStatusIndicator status="queued" roomRead={{source:'mcp-result'}}/></I18nProvider>)
    expect(screen.getByRole('status',{name:'已读'})).toHaveAttribute('title','Agent 已通过 Room 工具读取这条消息；排队输入仍未确认进入会话。')
    expect(screen.queryByText('排队等待接收')).toBeNull()
    view.rerender(<I18nProvider><MessageStatusIndicator status="queued"/></I18nProvider>)
    expect(screen.getByRole('status',{name:'排队等待接收'})).toBeInTheDocument()
    view.rerender(<I18nProvider><MessageStatusIndicator status="failed" roomRead={{source:'mcp-result'}}/></I18nProvider>)
    expect(screen.queryByText('已读')).toBeNull()
})
it('labels an interrupted native delivery without offering an automatic replay',()=>{
    localStorage.setItem('hapi-lang','zh-CN')
    render(<I18nProvider><MessageStatusIndicator status="uncertain" /></I18nProvider>)
    expect(screen.getByRole('status',{name:'会话接收未确认'})).toHaveAttribute('title','已尝试投递，但未收到会话接收的确认。可能已收到或已处理，也可能投递中断；不会自动重发。')
    expect(screen.queryByRole('button')).toBeNull()
})

it('explains the queue visibly and removes the explanation once receipt is confirmed',()=>{
    localStorage.setItem('hapi-lang','zh-CN')
    const view=render(<I18nProvider><MessageDeliveryDetail status="queued" /></I18nProvider>)
    expect(screen.getByText('已保存在 Room，等待投递给这个会话。进入队列不代表 Agent 已读取或开始处理。')).toBeVisible()
    view.rerender(<I18nProvider><MessageDeliveryDetail status="sent" /></I18nProvider>)
    expect(view.container).toBeEmptyDOMElement()
})
it('explains uncertainty visibly without calling it queued or offering a resend',()=>{
    localStorage.setItem('hapi-lang','zh-CN')
    render(<I18nProvider><MessageDeliveryDetail status="uncertain" /></I18nProvider>)
    expect(screen.getByText('已尝试投递，但未收到会话接收的确认。可能已收到或已处理，也可能投递中断；不会自动重发。')).toBeVisible()
    expect(screen.queryByText('排队等待接收')).toBeNull()
    expect(screen.queryByRole('button')).toBeNull()
})
