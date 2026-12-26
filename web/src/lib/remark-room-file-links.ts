import { decodeFilePathCandidateHref, decodeFilePathHref } from './remark-file-path-links'
import { hasKnownFileExtension, isKnownSpaHref, splitHrefMeta } from './markdown-href-policy'

const PREFIX = 'hapi-room-file:'
type Node = { type?: string; value?: string; url?: string; children?: Node[] }

/** An explicit Markdown link can name any absolute POSIX file, including an
 * extensionless one. Keep its exact destination for the Runner's access check. */
export function roomAbsoluteFilePathFromHref(href: string): string | null {
    if (!href.startsWith('/') || href.startsWith('//') || isKnownSpaHref(href)) return null
    try {
        const path = decodeURIComponent(splitHrefMeta(href).path)
        return path.length > 1 && !path.startsWith('//') && !/[\u0000-\u001f\u007f]/.test(path) ? path : null
    } catch { return null }
}

/** Recognize file targets only; the event-scoped API owns author identity and
 * filesystem containment. No URL, shell command, or remote host is fetched. */
export function roomFilePathFromHref(href: string): string | null {
    let path: string
    try {
        const internal = decodeFilePathHref(href) ?? decodeFilePathCandidateHref(href)
        path = href.startsWith(PREFIX) ? decodeURIComponent(href.slice(PREFIX.length))
            : internal ?? decodeURIComponent(splitHrefMeta(href).path)
    } catch { return null }
    if (href.startsWith(PREFIX) && path.startsWith('/') && !path.startsWith('//') && !/[\u0000-\u001f\u007f]/.test(path))
        return path
    path = path.trim().replace(/:\d+(?::\d+)?$/, '')
    if (!path || /[\u0000-\u001f\u007f]/.test(path) || path.startsWith('//') || path.startsWith('\\\\')) return null
    if (/^[A-Za-z][A-Za-z\d+.-]*:/.test(path) && !/^[A-Za-z]:[\\/]/.test(path)) return null
    const filename = path.split(/[/\\]/).pop() ?? ''
    return hasKnownFileExtension(path) || /\.markdown$/i.test(path) || /^readme$/i.test(filename) ? path : null
}

/** Complements the existing path plugin: preserve its relative-path parsing,
 * and add event-scoped absolute links and extensionless README code paths. */
export function remarkRoomFileLinks() {
    const visit = (node: Node) => {
        if (!node.children || node.type === 'link' || node.type === 'linkReference') return
        node.children = node.children.map(child => {
            if (child.type === 'link' && child.url) {
                const path = roomAbsoluteFilePathFromHref(child.url) ?? roomFilePathFromHref(child.url)
                return path ? { ...child, url: PREFIX + encodeURIComponent(path) } : child
            }
            if (child.type === 'inlineCode') {
                const value = child.value?.trim() ?? ''
                // A command such as `cat README.md` is code, not a filename.
                const unambiguous = !/\s/.test(value) || /^(?:\/|~\/|[A-Za-z]:[\\/])/.test(value)
                const path = unambiguous ? roomFilePathFromHref(value) : null
                if (path) return { type: 'link', url: PREFIX + encodeURIComponent(path), children: [child] }
            }
            visit(child)
            return child
        })
    }
    return (tree: Node) => visit(tree)
}
