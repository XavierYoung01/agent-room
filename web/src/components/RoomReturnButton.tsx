import { useRoomText } from '@/lib/room-ui'

export function RoomReturnButton({onClick,disabled=false}:{onClick:()=>void;disabled?:boolean}) {
    const rt=useRoomText()
    return <button type="button" onClick={onClick} disabled={disabled} aria-label={rt("Back to Room")} className="ui-button ui-button-ghost shrink-0 text-[var(--app-link)]">
        <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" className="h-4 w-4"><path d="m14 6-6 6 6 6" strokeLinecap="round" strokeLinejoin="round" /></svg>
        {rt("Rooms")}
    </button>
}
