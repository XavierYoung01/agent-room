import type { CommandDefinition } from './types'

export const roomMcpCommand: CommandDefinition = {
    name: 'room-mcp',
    requiresRuntimeAssets: false,
    run: async () => {
        const { runRoomMcp } = await import('@/rooms/roomMcp')
        await runRoomMcp()
    }
}

