import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { Store } from '../store'
import { RoomSkillNamesSchema, roomSkillPreferences } from '@hapi/protocol/roomSkills'
import { RoomConflictError, RoomNotFoundError } from './errors'

/** Optimistic per-session storage. The owner route checks Room and epoch before this synchronous write. */
export function saveRoomSkillPreferences(sessions: Store['sessions'], namespace: string, sessionId: string, expectedRevision: number, names: string[]) {
    const unique = [...new Set(RoomSkillNamesSchema.parse(names))].sort()
    const session = sessions.getSessionByNamespace(sessionId, namespace)
    if (!session || !session.metadata || typeof session.metadata !== 'object') throw new RoomNotFoundError('Native session not found')
    const metadata = session.metadata as Record<string, unknown>
    const current = roomSkillPreferences(metadata.roomSkillPreferences)
    if (current.revision !== expectedRevision) throw new RoomConflictError('Skill preferences changed; refresh Agent settings')
    if (JSON.stringify(current.names) === JSON.stringify(unique)) return current
    const preferences = { revision: current.revision + 1, names: unique }
    const result = sessions.updateSessionMetadata(sessionId, { ...metadata, roomSkillPreferences: preferences }, session.metadataVersion, namespace, { touchUpdatedAt: false })
    if (result.result !== 'success') throw new RoomConflictError('Agent settings changed; refresh before saving')
    return preferences
}

/** Data-preserving forward disable leaves preferences and all input/delivery audit rows intact. */
export function preferredRoomSkillsEnabled(): boolean {
    return process.env.ROOM_PREFERRED_SKILLS_DISABLED !== '1'
        && !(process.env.HAPI_HOME && existsSync(join(process.env.HAPI_HOME, 'room-preferred-skills.disabled')))
}
