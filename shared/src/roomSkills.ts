import { z } from 'zod'

/** Legacy preference metadata retained for schema compatibility; no longer applied. */
export const RoomSkillNamesSchema = z.array(z.string().min(1).max(128).regex(/^[\p{L}\p{N}_.:-]+$/u)).max(50)
export const RoomSkillPreferencesSchema = z.object({ revision: z.number().int().nonnegative(), names: RoomSkillNamesSchema }).strict()
export type RoomSkillPreferences = z.infer<typeof RoomSkillPreferencesSchema>
