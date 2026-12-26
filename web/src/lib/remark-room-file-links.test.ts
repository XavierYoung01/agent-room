import { describe, expect, it } from 'vitest'
import { roomFilePathFromHref } from './remark-room-file-links'

describe('Room message file targets', () => {
    it.each([
        ['README.md', 'README.md'], ['./README.markdown', './README.markdown'], ['README', 'README'],
        ['docs/README', 'docs/README'], ['docs/guide.md#intro', 'docs/guide.md'],
        ['/workspace/README.md:12:4', '/workspace/README.md'], ['docs/My%20Guide.md?view=1', 'docs/My Guide.md'],
        ['paper.pdf', 'paper.pdf'], ['image.png', 'image.png'],
        ['hapi-file:' + encodeURIComponent('docs/guide.md'), 'docs/guide.md'],
        ['hapi-room-file:' + encodeURIComponent('/workspace/README.md'), '/workspace/README.md']
    ])('recognizes %s without changing its source path', (href, path) => {
        expect(roomFilePathFromHref(href)).toBe(path)
    })
    it.each([
        'https://example.test/README.md', 'mailto:README.md', 'javascript:README.md',
        '%6a%61vascript%3AREADME.md', 'data:text/plain,README.md', '//example.test/README.md',
        '#README.md', '/settings', 'README.unknown', 'docs/READ%0Ame.md',
        'hapi-room-file:' + encodeURIComponent('javascript:README.md')
    ])('keeps unsafe or non-file target %s inert', href => {
        expect(roomFilePathFromHref(href)).toBeNull()
    })
})
