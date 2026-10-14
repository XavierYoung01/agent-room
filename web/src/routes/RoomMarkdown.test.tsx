import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, render } from '@testing-library/react'
import { I18nProvider } from '@/lib/i18n-context'
import { MarkdownRenderer } from '@/components/MarkdownRenderer'
import { RoomMarkdown } from './RoomMarkdown'

const emphasis = '你看到的“后期增长不高”，前面其实已经放进了很大的增长。'
const reported = `**${emphasis}**10 月 8 日模型的基准路径。`

describe('Chinese Markdown emphasis across chat surfaces', () => {
    afterEach(cleanup)

    it.each(['room', 'agent', 'preview'] as const)('renders the reported punctuation and adjacent number (%s)', surface => {
        const { container } = render(<I18nProvider>{surface === 'room'
            ? <RoomMarkdown text={reported} />
            : <MarkdownRenderer content={reported} standalone={surface === 'preview'} />}</I18nProvider>)
        expect(container.querySelector('strong')?.textContent).toBe(emphasis)
        expect(container.textContent).toBe(`${emphasis}10 月 8 日模型的基准路径。`)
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
