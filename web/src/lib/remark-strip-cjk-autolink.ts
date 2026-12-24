/**
 * Keep Chinese annotations/prose outside literal auto-linked URLs.
 *
 * `remark-gfm` auto-links bare URLs but its boundary detection only
 * handles ASCII punctuation.  When a URL is followed by CJK punctuation
 * (e.g. `，`、`。`) without whitespace, the punctuation is swallowed
 * into the link, including the entire sentence after it. Move everything
 * from that boundary into plain text. Explicit Markdown/angle links can
 * still name URLs containing these characters without guessing intent.
 */

// Chinese paths, queries, fragments and closing brackets remain valid. A
// sentence delimiter or opening annotation starts prose in a *bare* URL;
// explicitly linked and percent-encoded punctuation is left alone.
const CJK_BOUNDARY = /[，。、；：！？\u3000\uFF0E（【「『《〈]/

interface MdastNode {
    type: string
    url?: string
    value?: string
    children?: MdastNode[]
    position?: { start: { offset?: number } }
}

function visitLinks(node: MdastNode, source?: string): void {
    if (!node.children) return

    for (let i = 0; i < node.children.length; i++) {
        const child = node.children[i]

        if (child.type === 'link' && typeof child.url === 'string') {
            // GFM adds http:// for www links. Check source too: an explicit
            // [url](url) or <url> may have identical label and destination.
            const textChild = child.children?.[0]
            const offset = child.position?.start.offset
            const explicit = offset !== undefined && source !== undefined
                && (source[offset] === '[' || source[offset] === '<')
            const isAutolink = child.children?.length === 1
                && textChild?.type === 'text'
                && typeof textChild.value === 'string'
                && (textChild.value === child.url || `http://${textChild.value}` === child.url)
                && !explicit

            if (isAutolink) {
                const match = textChild!.value!.match(CJK_BOUNDARY)
                if (match) {
                    const suffix = textChild!.value!.slice(match.index)

                    child.url = child.url.slice(0, -suffix.length)

                    textChild!.value = textChild!.value!.slice(0, -suffix.length)

                    node.children.splice(i + 1, 0, { type: 'text', value: suffix })
                    // Skip the newly inserted node
                    i++
                }
            }
        }

        // Recurse into children
        visitLinks(child, source)
    }
}

export default function remarkStripCjkAutolink() {
    return (tree: MdastNode, file?: { value?: unknown }) => {
        visitLinks(tree, typeof file?.value === 'string' ? file.value : undefined)
    }
}
