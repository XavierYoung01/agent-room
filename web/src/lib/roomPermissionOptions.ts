import { getPermissionModeOptionsForFlavor } from '@hapi/protocol/modes'
import type { Session } from '@/types/api'

/** Values remain provider-native; labels never disguise Claude bypass as Codex Yolo. */
export function roomPermissionOptions(provider: string | null, session: Session | null) {
    return getPermissionModeOptionsForFlavor(provider)
        .filter(option => !session?.metadata?.capabilities?.concurrentClients || option.mode !== 'safe-yolo')
        .map(option => ({ value: option.mode, label: option.mode === 'default' ? 'Manual'
            : provider === 'claude' && option.mode === 'bypassPermissions' ? 'Bypass permissions'
            : option.mode === 'yolo' ? 'Yolo' : option.label }))
}
