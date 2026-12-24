import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, render } from '@testing-library/react'
import { I18nProvider } from '@/lib/i18n-context'
import { MarkdownRenderer } from '@/components/MarkdownRenderer'
import { RoomMarkdown } from './RoomMarkdown'

const emphasis = '你看到的“后期增长不高”，前面其实已经放进了很大的增长。'
const reported = `**${emphasis}**10 月 8 日模型的基准路径。`
const reportUrl = 'https://demo.yjwspace.win/p/research-stage-2026-10-17/'

describe('Chinese Markdown emphasis across chat surfaces', () => {
    afterEach(cleanup)

    it.each(['room', 'agent', 'preview'] as const)('renders the reported punctuation and adjacent number (%s)', surface => {
        const { container } = render(<I18nProvider>{surface === 'room'
            ? <RoomMarkdown text={reported} />
            : <MarkdownRenderer content={reported} standalone={surface === 'preview'} />}</I18nProvider>)
        expect(container.querySelector('strong')?.textContent).toBe(emphasis)
        expect(container.textContent).toBe(`${emphasis}10 月 8 日模型的基准路径。`)
    })

    it.each(['room', 'agent', 'preview'] as const)('ends a bare report URL before Chinese prose (%s)', surface => {
        const tail = '（需登录）。你可以在22股×三路线×两种子的132个账户里查看股价。功能进度标100%，Git历史尚待保存。'
        const input = `@owner 网址：${reportUrl}${tail}`
        const { container } = render(<I18nProvider>{surface === 'room'
            ? <RoomMarkdown text={input} />
            : <MarkdownRenderer content={input} standalone={surface === 'preview'} />}</I18nProvider>)
        const links = container.querySelectorAll('a')
        expect(links).toHaveLength(1)
        expect(links[0].getAttribute('href')).toBe(reportUrl)
        expect(links[0].textContent).toBe(reportUrl)
        expect(container.textContent).toBe(input)
    })

    it.each(['room', 'agent', 'preview'] as const)('keeps explicit destinations, Chinese paths and code intact (%s)', surface => {
        const url = 'https://example.com/报告（2026）?分类=财务#结论'
        const encoded = 'https://example.com/%EF%BC%88report%EF%BC%89'
        const input = `[${url}](${url})\n\n<${url}>\n\n[报告](${url} "标题")\n\nhttps://example.com/路径/page?q=中文#结论\n\n${encoded}\n\n\`https://example.com/（代码）\``
        const { container } = render(<I18nProvider>{surface === 'room'
            ? <RoomMarkdown text={input} />
            : <MarkdownRenderer content={input} standalone={surface === 'preview'} />}</I18nProvider>)
        const links = Array.from(container.querySelectorAll('a'))
        expect(links.map(link => decodeURI(link.getAttribute('href')!))).toEqual([
            url, url, url, 'https://example.com/路径/page?q=中文#结论', decodeURI(encoded),
        ])
        expect(links[4].getAttribute('href')).toBe(encoded)
        expect(container.querySelector('code')?.textContent).toBe('https://example.com/（代码）')
    })

    it.each(['room', 'agent', 'preview'] as const)('separates multiple bare links and sentence punctuation (%s)', surface => {
        const input = 'https://example.com/a，查看。 www.example.org（详情）。 https://example.net/中文；下一句'
        const { container } = render(<I18nProvider>{surface === 'room'
            ? <RoomMarkdown text={input} />
            : <MarkdownRenderer content={input} standalone={surface === 'preview'} />}</I18nProvider>)
        expect(Array.from(container.querySelectorAll('a')).map(link => decodeURI(link.getAttribute('href')!)))
            .toEqual(['https://example.com/a', 'http://www.example.org', 'https://example.net/中文'])
        expect(container.textContent).toBe(input)
    })

    it('keeps literal examples, escapes, links, GFM and raw HTML safe', () => {
        const input = '`**保留。**10`\n\n```text\n**代码。**10\n```\n\n\\*\\*转义。\\*\\*10\n\n[**链接。**](https://example.com)后文\n\n|项目|数值|\n|---|---|\n|中文|**有效。**10|\n\n<img src=x onerror=alert(1)>\n\n[unsafe](javascript:alert(1))'
        const { container } = render(<RoomMarkdown text={input} />)
        expect(Array.from(container.querySelectorAll('code')).map(node => node.textContent?.trim())).toEqual(['**保留。**10', '**代码。**10'])
        expect(container.textContent).toContain('**转义。**10')
        expect(container.querySelector('a strong')?.textContent).toBe('链接。')
        expect(container.querySelector('td strong')?.textContent).toBe('有效。')
        expect(container.querySelector('img')).toBeNull()
        expect(container.querySelector('a[href^="javascript:"]')).toBeNull()
    })
})
