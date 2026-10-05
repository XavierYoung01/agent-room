import type { ReactNode } from 'react'
import { useComposerToolbarLayout } from '@/hooks/useComposerToolbarLayout'
import { OrderedToolbarItems, ToolbarItemSlot, getComposerToolbarJustifyContent } from '@/components/ChatInput/ComposerToolbarItems'

// Same order/overflow rules as native chat; only supported Room tools are rendered.
export function RoomComposerToolbar(props: { attachment: ReactNode; settings: ReactNode; voiceMic: ReactNode }) {
    const { layout } = useComposerToolbarLayout()
    return <div data-room-toolbar-mode={layout.mode} className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden" style={{ justifyContent: getComposerToolbarJustifyContent(layout.mode) }}>
        <OrderedToolbarItems layout={layout}>
            <ToolbarItemSlot item="attachment"><span data-room-tool="attachment">{props.attachment}</span></ToolbarItemSlot>
            <ToolbarItemSlot item="settings"><span data-room-tool="settings">{props.settings}</span></ToolbarItemSlot>
            <ToolbarItemSlot item="voiceMic"><span data-room-tool="voiceMic">{props.voiceMic}</span></ToolbarItemSlot>
        </OrderedToolbarItems>
    </div>
}
