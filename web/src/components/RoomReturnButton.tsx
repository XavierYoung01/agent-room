import { useRoomText } from '@/lib/room-ui'

export function RoomReturnButton({onClick,disabled=false,label}:{onClick:()=>void;disabled?:boolean;label?:string}) {
    const rt=useRoomText()
    return <button type="button" onClick={onClick} disabled={disabled} aria-label={label??rt("Back to Room")} className="ui-button shrink-0">
        <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" className="h-4 w-4"><path d="m14 6-6 6 6 6" strokeLinecap="round" strokeLinejoin="round" /></svg>
        {label??rt("Back to Room")}
    </button>
}
