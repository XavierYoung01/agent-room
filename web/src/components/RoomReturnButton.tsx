import { useRoomText } from '@/lib/room-ui'
import { CloseIcon } from '@/components/icons'

export function RoomReturnButton({onClick,disabled=false,label}:{onClick:()=>void;disabled?:boolean;label?:string}) {
    const rt=useRoomText()
    const name=label??rt('Close')
    return <button type="button" onClick={onClick} disabled={disabled} aria-label={name} title={name} className="ui-icon-button shrink-0">
        <CloseIcon className="h-4 w-4"/>
    </button>
}
