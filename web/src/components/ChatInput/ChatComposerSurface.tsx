import type { ReactNode } from 'react'

/** Shared appearance only; each chat owns its draft, tools and delivery protocol. */
export function ChatComposerSurface({ children, expanded = false, error = false }: {
    children: ReactNode
    expanded?: boolean
    error?: boolean
}) {
    return <div className={`chat-composer-surface ${expanded ? 'flex min-h-0 flex-1 flex-col' : ''} ${error ? 'ring-1 ring-red-500' : ''}`}>
        {children}
    </div>
}

export const composerEditorClass = 'chat-composer-editor'
export const composerToolClass = 'chat-composer-tool'
export const composerSendClass = 'chat-composer-send'
