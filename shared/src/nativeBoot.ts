export type StableNativeBootIdentity = {
    platform: 'darwin' | 'linux'
    uuid: string
}

/** Only canonical kernel boot UUIDs identify a boot. Legacy wall-clock boot
 * timestamps can drift without a reboot and must remain unknown evidence. */
export function parseStableNativeBootIdentity(value: unknown): StableNativeBootIdentity | null {
    if (typeof value !== 'string') return null
    const match = /^(darwin|linux):([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.exec(value)
    if (!match || match[0] !== value || match[2] === '00000000-0000-0000-0000-000000000000') return null
    return { platform: match[1] as StableNativeBootIdentity['platform'], uuid: match[2] }
}

/** A format migration or a platform change is not reboot evidence. */
export function hasStableNativeBootChange(previous: unknown, next: unknown): boolean {
    const before = parseStableNativeBootIdentity(previous)
    const after = parseStableNativeBootIdentity(next)
    return before !== null && after !== null
        && before.platform === after.platform && before.uuid !== after.uuid
}
