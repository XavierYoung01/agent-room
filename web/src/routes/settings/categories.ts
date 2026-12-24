export const settingsCategories = [
    { id: 'room', path: '/settings/room', titleKey: 'settings.room.title' },
    { id: 'general', path: '/settings/general', titleKey: 'settings.general.title' },
    { id: 'display', path: '/settings/display', titleKey: 'settings.display.title' },
    { id: 'chat', path: '/settings/chat', titleKey: 'settings.chat.title' },
    { id: 'voice', path: '/settings/voice', titleKey: 'settings.voice.title' },
    { id: 'model-apis', path: '/settings/model-apis', titleKey: 'settings.modelApis.title' },
    { id: 'storage', path: '/settings/storage', titleKey: 'settings.storage.title' },
    { id: 'usage', path: '/settings/usage', titleKey: 'settings.usage.title' },
    { id: 'about', path: '/settings/about', titleKey: 'settings.about.title' },
] as const

export type SettingsCategory = typeof settingsCategories[number]

export function getSettingsCategory(pathname: string): SettingsCategory | undefined {
    return settingsCategories.find((category) => pathname === category.path || pathname.startsWith(`${category.path}/`))
}
