import { useState, type ReactNode } from 'react'

export function RoomAgentSection({ title, count, action, children }: {
    title: string
    count: number
    action: ReactNode
    children: ReactNode
}) {
    const [expanded, setExpanded] = useState(true)
    return <section className="space-y-2">
        <div className="flex items-center gap-2">
            <button type="button" aria-expanded={expanded} onClick={() => setExpanded(value => !value)}
                className="ui-button ui-button-ghost ui-section-title min-w-0 flex-1 justify-start px-1">
                <svg aria-hidden="true" viewBox="0 0 16 16" fill="none"
                    className={`h-4 w-4 shrink-0 ${expanded ? 'rotate-90' : ''}`}>
                    <path d="m6 4 4 4-4 4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
                <span className="truncate">{title}</span>
                <span className="ml-auto text-xs font-normal tabular-nums">{count}</span>
            </button>
            {action}
        </div>
        {expanded ? <div className="space-y-2">{children}</div> : null}
    </section>
}
