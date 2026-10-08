import { z } from 'zod'

/** A prompt preference, never a provider/tool allowlist or proof of use. */
export const RoomSkillNamesSchema = z.array(z.string().min(1).max(128).regex(/^[\p{L}\p{N}_.:-]+$/u)).max(50)
export const RoomSkillPreferencesSchema = z.object({ revision: z.number().int().nonnegative(), names: RoomSkillNamesSchema }).strict()
export type RoomSkillPreferences = z.infer<typeof RoomSkillPreferencesSchema>

export function roomSkillPreferences(value: unknown): RoomSkillPreferences {
    const parsed = RoomSkillPreferencesSchema.safeParse(value)
    return parsed.success ? parsed.data : { revision: 0, names: [] }
}

export function withPreferredRoomSkills(text: string, value: unknown): string {
    const { names } = roomSkillPreferences(value)
    // Slash commands are native control syntax; never turn one into a prompt.
    if (!names.length || /^\s*\//.test(text)) return text
    return text + '\n\n<room_skill_preferences>\nWhen relevant to this task, read and follow these preferred skills: '
        + names.map(name => '$' + name).join(', ')
        + '. Other applicable skills remain available. Do not claim a skill was used without reading it.\n</room_skill_preferences>'
}
