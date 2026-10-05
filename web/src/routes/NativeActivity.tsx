import { useRoomText } from '@/lib/room-ui'
import type { RoomAgentInventoryItem } from '@hapi/protocol/rooms'
export function hasNativeTurn(agent:RoomAgentInventoryItem):boolean {
    return agent.activitySource==='native'&&agent.activity==='working'
}
export function NativeActivity({agent}:{agent:RoomAgentInventoryItem}) {
    const rt = useRoomText()
    const label=agent.activitySource!=='native'?'Native state unknown':(({working:'Native turn in progress',idle:'Waiting for input',waiting_user:'Needs your input',waiting_approval:'Needs approval',offline:'Connection unavailable'} as Record<string,string>)[agent.activity??'']??'Native state unknown')
    return <span className="text-xs text-[var(--app-hint)]">{rt(label)}</span>
}
