import { describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'

import { I18nProvider } from '@/lib/i18n-context'

import { UserBubbleContent, extractLeadingDirectives, formatDirectiveLabel, getUserBubbleClassName } from '@/components/AssistantChat/messages/user-bubble'

describe('extractLeadingDirectives', () => {
    it('extracts leading skill and command directives', () => {
        expect(extractLeadingDirectives('$deep-interview /model keep going')).toEqual({
            directives: ['$deep-interview', '/model'],
            body: 'keep going'
        })
    })

    it('leaves ordinary text untouched', () => {
        expect(extractLeadingDirectives('plain message')).toEqual({
            directives: [],
            body: 'plain message'
        })
    })

    it('does not treat absolute paths as slash directives', () => {
        expect(extractLeadingDirectives('/Users/bytedance/project')).toEqual({
            directives: [],
            body: '/Users/bytedance/project'
        })
    })
})

describe('UserBubbleContent', () => {
    it('renders directive chips inline with the remaining single-line message body', () => {
        render(<I18nProvider><UserBubbleContent text="$ralplan polish the user bubble" /></I18nProvider>)

        expect(screen.getByText('ralplan')).toBeInTheDocument()
        expect(screen.getByText('polish the user bubble')).toBeInTheDocument()
        expect(screen.getByTitle('$ralplan')).toBeInTheDocument()
        expect(screen.getByTitle('$ralplan').parentElement).toContainElement(screen.getByText('polish the user bubble'))
    })

    it('preserves newlines and ordinary Markdown without keyword effects', () => {
        const { container } = render(<I18nProvider><UserBubbleContent text={'求你 **就改这里**\n大哥 `ultrathink`'} /></I18nProvider>)

        expect(container.textContent).toContain('求你')
        expect(container.querySelector('strong')).toHaveTextContent('就改这里')
        expect(container.querySelector('code')).toHaveTextContent('ultrathink')
        expect(container.querySelector('br')).toBeInTheDocument()
        expect(container.querySelector('.rainbow-letter, [style*="animation"]')).toBeNull()
    })

    it('preserves original directive casing in chip labels', () => {
        expect(formatDirectiveLabel('$DeEp-INTERVIEW')).toBe('DeEp INTERVIEW')
    })

    it('uses the shadowless queued bubble styling', () => {
        const className = getUserBubbleClassName('queued')
        expect(className).toContain('shadow-none')
        expect(className).toContain('opacity-60')
    })
})
