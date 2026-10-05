import { createContext, useContext, type ReactNode } from 'react'

const RoomFilePreviewContext = createContext<((path: string) => void) | null>(null)

export function RoomFilePreviewProvider({ open, children }: { open: (path: string) => void; children: ReactNode }) {
    return <RoomFilePreviewContext.Provider value={open}>{children}</RoomFilePreviewContext.Provider>
}

export function useRoomFilePreview() {
    return useContext(RoomFilePreviewContext)
}
