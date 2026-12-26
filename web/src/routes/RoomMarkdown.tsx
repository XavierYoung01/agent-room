import { useOpenExternalLinksInNewTab } from '@/hooks/useOpenExternalLinksInNewTab'
import { memo, useMemo } from 'react'
import ReactMarkdown, { defaultUrlTransform, type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import remarkCjkFriendly from 'remark-cjk-friendly'
import remarkStripCjkAutolink from '@/lib/remark-strip-cjk-autolink'
import { remarkFilePathLinks } from '@/lib/remark-file-path-links'
import { remarkRoomFileLinks, roomFilePathFromHref } from '@/lib/remark-room-file-links'
import { useRoomFilePreview } from '@/lib/roomFilePreview'

const components: Components = {
    h1: ({ children }) => <h1 className="mb-3 mt-1 text-xl font-bold leading-tight">{children}</h1>,
    h2: ({ children }) => <h2 className="mb-2 mt-3 text-lg font-semibold leading-tight">{children}</h2>,
    h3: ({ children }) => <h3 className="mb-2 mt-3 text-base font-semibold">{children}</h3>,
    p: ({ children }) => <p className="my-2 leading-[var(--app-chat-line-height)] first:mt-0 last:mb-0">{children}</p>,
    ul: ({ children }) => <ul className="my-2 list-disc space-y-1 pl-5">{children}</ul>,
    ol: ({ children, start }) => <ol start={start} className="my-2 list-decimal space-y-1 pl-[2.5em]">{children}</ol>,
    blockquote: ({ children }) => <blockquote className="my-2 border-l-2 border-[var(--app-link)]/40 pl-3 text-[var(--app-hint)]">{children}</blockquote>,
    pre: ({ children }) => <pre className="my-2 max-w-full overflow-x-auto rounded-lg bg-[var(--app-code-bg)] p-3 text-xs leading-5 text-[var(--app-fg)]">{children}</pre>,
    code: ({ children, className }) => <code className={`${className ?? ''} rounded bg-[var(--app-inline-code-bg)] px-1 py-0.5 font-mono text-[.9em]`}>{children}</code>,
    table: ({ children }) => <table className="my-2 w-max min-w-full border-collapse text-left text-xs">{children}</table>,
    th: ({ children }) => <th className="border border-[var(--app-border)] bg-[var(--app-subtle-bg)] px-2 py-1.5 font-semibold">{children}</th>,
    td: ({ children }) => <td className="border border-[var(--app-border)] px-2 py-1.5">{children}</td>,
    a: ({ href, children }) => href && /^(https?:\/\/|mailto:)/i.test(href)
        ? <a href={href} target="_blank" rel="noopener noreferrer" className="font-medium text-[var(--app-link)] underline underline-offset-2 hover:opacity-80">{children}</a>
        : <span>{children}</span>,
    img: ({ alt }) => <span className="text-[var(--app-hint)]">[Image: {alt || 'attachment'}]</span>
}

export const RoomMarkdown = memo(function RoomMarkdown({ text }: { text: string }) {
    const { openExternalLinksInNewTab } = useOpenExternalLinksInNewTab()
    const openFile = useRoomFilePreview()
    const configuredComponents = useMemo<Components>(() => ({ ...components,
        a: ({ href, children }) => {
            const path = href && openFile ? roomFilePathFromHref(href) : null
            if (path) return <button type="button" title={path} onClick={() => openFile!(path)} className="inline max-w-full cursor-pointer break-all border-0 bg-transparent p-0 text-left align-baseline font-medium text-[var(--app-link)] underline underline-offset-2 hover:opacity-80">{children}</button>
            return href && /^(https?:\/\/|mailto:)/i.test(href)
                ? <a href={href} target={openExternalLinksInNewTab ? '_blank' : undefined} rel="noopener noreferrer" className="font-medium text-[var(--app-link)] underline underline-offset-2 hover:opacity-80">{children}</a>
                : <span>{children}</span>
        }
    }), [openExternalLinksInNewTab, openFile])
    const plugins = useMemo(() => openFile
        ? [remarkGfm, remarkCjkFriendly, remarkStripCjkAutolink, remarkFilePathLinks, remarkRoomFileLinks]
        : [remarkGfm, remarkCjkFriendly, remarkStripCjkAutolink], [openFile])
    return <div className="max-w-full overflow-x-auto break-words"><ReactMarkdown remarkPlugins={plugins}
        urlTransform={href => openFile && href.startsWith('hapi-room-file:') && roomFilePathFromHref(href) ? href : defaultUrlTransform(href)}
        skipHtml components={configuredComponents}>{text}</ReactMarkdown></div>
})
