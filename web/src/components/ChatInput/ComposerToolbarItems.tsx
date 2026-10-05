import { Children, isValidElement, type ReactElement, type ReactNode } from 'react'
import type { ComposerToolbarItemId, ComposerToolbarLayout } from '@/hooks/useComposerToolbarLayout'

export function ToolbarItemSlot(props: { item: ComposerToolbarItemId; children: ReactNode }) {
    return <>{props.children}</>
}

export function OrderedToolbarItems(props: { layout: ComposerToolbarLayout; children: ReactNode }) {
    const slots = Children.toArray(props.children).filter(
        (child): child is ReactElement<{ item: ComposerToolbarItemId; children: ReactNode }> => isValidElement(child),
    )
    const slotsByItem = new Map(slots.map((slot) => [slot.props.item, slot]))
    const renderItems = (items: ComposerToolbarItemId[]) => items.map((item) => {
        const slot = slotsByItem.get(item)
        if (!slot || slot.props.children == null) return null
        return <div key={item} className="shrink-0">{slot}</div>
    })

    if (props.layout.mode === 'split') {
        return <>{renderItems(props.layout.left)}<span className="flex-1" aria-hidden="true" />{renderItems(props.layout.right)}</>
    }
    return <>{renderItems([...props.layout.left, ...props.layout.right])}</>
}

export function getComposerToolbarJustifyContent(
    mode: ComposerToolbarLayout['mode'],
): 'safe center' | 'safe end' | 'flex-start' {
    return mode === 'center'
        ? 'safe center'
        : mode === 'right'
            ? 'safe end'
            : 'flex-start'
}

