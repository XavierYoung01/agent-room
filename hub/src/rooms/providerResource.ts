import type { RoomStore } from './store'

/** The provider-quota fence every Manager-started process passes (creation and resume use this one answer). */
export function providerResourceStatus(store: Pick<RoomStore, 'reachLimitStatuses'>, namespace: string, roomId: string,
    provider: string): 'available' | 'limited' | 'unknown' {
    const limits = store.reachLimitStatuses(namespace, roomId).filter(status => status.provider === provider)
    if (limits.some(status => status.phase === 'limited' || status.phase === 'recheck_due')) return 'limited'
    if (limits.some(status => status.phase === 'recovered')) return 'available'
    return 'unknown'
}
