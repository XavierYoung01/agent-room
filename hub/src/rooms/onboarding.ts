import type { RoomMember, RoomSnapshot } from '@hapi/protocol/rooms'
import { isAbsolute, relative, resolve } from 'node:path'
import { roomMemberHandle } from './mentions'

function quoteShell(value: string): string {
    return `'${value.replaceAll("'", "'\\''")}'`
}

function roomAgentExecutable(): string {
    const root = process.env.AGENT_ROOM_STAGING_ROOT
    if (!root) return '"$HOME/Library/Application Support/AgentRoom/current/hapi"'
    const executable = process.env.AGENT_ROOM_HAPI_BIN
    const apiUrl = process.env.AGENT_ROOM_API_URL
    const tokenFile = process.env.AGENT_ROOM_INTEGRATION_TOKEN_FILE
    if (!isAbsolute(root) || !executable || !tokenFile || !apiUrl || !isAbsolute(executable) || !isAbsolute(tokenFile)) {
        throw new Error('Staging room-agent command needs absolute root, HAPI and token paths plus an API URL')
    }
    const withinRoot = (path: string) => {
        const child = relative(resolve(root), resolve(path))
        return child !== '' && child !== '..' && !child.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) && !isAbsolute(child)
    }
    if (!withinRoot(executable) || !withinRoot(tokenFile)) throw new Error('Staging room-agent files must stay inside the staging root')
    const url = new URL(apiUrl)
    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.port === '3006'
        || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
        throw new Error('Staging room-agent URL must use a non-production loopback port')
    }
    return `AGENT_ROOM_STAGING_ROOT=${quoteShell(root)} AGENT_ROOM_API_URL=${quoteShell(apiUrl)} AGENT_ROOM_INTEGRATION_TOKEN_FILE=${quoteShell(tokenFile)} ${quoteShell(executable)}`
}

export function buildRoomReplyCommand(roomId: string, memberId: string, eventId: string): string {
    return `${roomAgentExecutable()} room-agent post --room ${quoteShell(roomId)} --member ${quoteShell(memberId)} --reply-to ${quoteShell(eventId)} --text 'your reply'`
}

export function buildRoomOnboardingMessage(snapshot: RoomSnapshot, member: RoomMember): string {
    const executable = roomAgentExecutable()
    return `@${roomMemberHandle(member)} welcome to "${snapshot.room.name}".

Room handbook
- This durable chat is the public record. Never keep a work reply only in your terminal.
- A visible member handle delivers a message to that agent. Manager coordinates work using visible mentions.
- Read the current room before acting; do not invent members, status, or results.
- Read returns only new room events and marks them read. After a crash, use --all to recover earlier events, or --after SEQ to revisit a known point. Check members before addressing anyone; a likely misspelling or former member handle is rejected, while unrelated @ text returns a warning without delivery.
- For a reply, use post --reply-to EVENT_UUID (or --reply-to '#SEQ') for the exact source event. Quote #SEQ in a shell. The reply link comes from this argument, never from words like “回复 #N” in the text. Do not use the most recent delivery as a shortcut: another task may have arrived while you worked.
- Post your greeting, progress, blockers, and final result back to this chat.
- For an image event, use room-agent image-path with its image ID, check the returned MIME, size and SHA-256, then open the local file with your native image tool. A path in chat alone does not mean you saw the pixels; report if reading fails.
- Monitor reminders arrive here as visible @mentions. When one arrives, read the latest room events and reply publicly through the post command; never acknowledge only in your terminal.
- Being kicked removes only your room membership; it does not stop or delete your Web Terminal session.

Your room identity
- Room ID: ${snapshot.room.id}
- Member ID: ${member.id}

Commands
- Read: ${executable} room-agent read --room ${snapshot.room.id} --member ${member.id}
- Full history: ${executable} room-agent read --room ${snapshot.room.id} --member ${member.id} --all
- List members: ${executable} room-agent members --room ${snapshot.room.id} --member ${member.id}
- Post publicly: ${executable} room-agent post --room ${snapshot.room.id} --member ${member.id} --text "your message"
- Resolve an image: ${executable} room-agent image-path --room ${snapshot.room.id} --member ${member.id} --image IMAGE_ID

Required now: read the room, then post a short introduction to everyone using the post command.`
}
