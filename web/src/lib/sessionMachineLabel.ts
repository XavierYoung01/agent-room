import type { Session } from '@/types/api'

/** Prefer a user-facing machine label, then host, then a short machine ID. */
export function resolveSessionMachineLabel(
    session: Session,
    labelsById: Record<string, string>
): string | null {
    const machineId = session.metadata?.machineId?.trim() || null
    if (machineId && labelsById[machineId]) return labelsById[machineId]
    const host = session.metadata?.host?.trim()
    if (host) return host
    return machineId ? machineId.slice(0, 8) : null
}
