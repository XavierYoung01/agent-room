import type { RoomMember } from '@hapi/protocol/rooms'

export function RoomSupervisionAvatar() {
    return <span role="img" aria-label="Supervision" className="room-supervision-avatar inline-flex h-[26px] w-[26px] shrink-0 items-center justify-center rounded-md">
        <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M3 12s3-6 9-6 9 6 9 6-3 6-9 6-9-6-9-6Z"/><circle cx="12" cy="12" r="2.5"/></svg>
    </span>
}

type AvatarIdentity = Pick<RoomMember, 'id' | 'kind' | 'provider' | 'displayName' | 'createdAt'>

type PixelKind = 'manager' | 'codex' | 'claude' | 'human' | 'generic'

const artwork: Record<PixelKind, string[]> = {
    // Dark coat, close-cut hair and sunglasses: a tiny Neo portrait.
    manager: [
        '............', '..hhhhhhhh..', '.hhhhhhhhhh.', '.hhsssssshh.', '.hssssssssh.',
        '.hgggssgggh.', '..ssssssss..', '...ssssss...', '..cccccccc..', '.cccccccccc.',
        '.cccccccccc.', 'cccccccccccc'
    ],
    // Pixelated six-lobed Codex knot.
    codex: [
        '...gg..gg...', '..gggggggg..', '.gg..gg..gg.', '.gg.gggg.gg.', 'gg.gg..gg.gg',
        'gggg....gggg', 'gggg....gggg', 'gg.gg..gg.gg', '.gg.gggg.gg.', '.gg..gg..gg.',
        '..gggggggg..', '...gg..gg...'
    ],
    // Claude's radiating asterisk mark.
    claude: [
        '.....oo.....', '..o..oo..o..', '...o.oo.o...', '....oooo....', '.oo.oooo.oo.',
        'oooooooooooo', '..oooooooo..', '.oo.oooo.oo.', '....oooo....', '...o.oo.o...',
        '..o..oo..o..', '.....oo.....'
    ],
    // Einstein-inspired wild white hair, moustache and dark jacket.
    human: [
        '..wwwwwwww..', '.wwwwwwwwww.', 'wwwffffffwww', 'wwffffffffww',
        '.wffbffbffw.', '.wffffffffw.', '..fffmmfff..', '..ffmmmmff..',
        '...ffffff...', '..jjffffffjj', '.jjjjjjjjjj.', 'jjjjjjjjjjjj'
    ],
    generic: [
        '............', '.....bb.....', '....bbbb....', '...bb..bb...', '..bb....bb..',
        '.bb......bb', '.bb......bb', '..bb....bb..', '...bb..bb...', '....bbbb....',
        '.....bb.....', '............'
    ]
}

const palettes: Record<PixelKind, { background: string; pixels: Record<string, string> }> = {
    manager: { background: '#d8f1e4', pixels: { h: '#142820', s: '#d5a780', g: '#10251d', c: '#152b23' } },
    codex: { background: '#e5eee8', pixels: { g: '#174b38' } },
    claude: { background: '#fbebdd', pixels: { o: '#c66132' } },
    human: { background: '#dce8f2', pixels: { w: '#f9fafb', f: '#d5a47f', b: '#253749', m: '#f0f1ee', j: '#394b5b' } },
    generic: { background: '#e9e8f4', pixels: { b: '#514e82' } }
}

export function roomAvatarNumber(member: AvatarIdentity, members: AvatarIdentity[]): number | null {
    if (member.kind === 'manager') return null
    const sameProvider = members.filter(item => item.kind === 'worker' && item.provider === member.provider)
        .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
    return sameProvider.length > 1 ? sameProvider.findIndex(item => item.id === member.id) + 1 : null
}

function PixelArt({ kind, size }: { kind: PixelKind; size: number }) {
    const palette = palettes[kind]
    return <svg width={size} height={size} viewBox="0 0 12 12" shapeRendering="crispEdges" className="rounded-md" aria-hidden="true">
        <rect width="12" height="12" fill={palette.background} />
        {artwork[kind].flatMap((row, y) => [...row].map((pixel, x) => pixel === '.' ? null
            : <rect key={`${x}-${y}`} x={x} y={y} width="1" height="1" fill={palette.pixels[pixel]} />))}
    </svg>
}

export function RoomHumanAvatar({ name = 'You', size = 26 }: { name?: string; size?: number }) {
    return <span className="inline-flex shrink-0" role="img" aria-label={`${name} Einstein-style pixel avatar`}>
        <PixelArt kind="human" size={size} />
    </span>
}

export function RoomAvatar({ member, members, size = 32 }: { member: AvatarIdentity; members: AvatarIdentity[]; size?: number }) {
    const kind: PixelKind = member.kind === 'manager' ? 'manager' : member.provider === 'claude' ? 'claude' : member.provider === 'codex' ? 'codex' : 'generic'
    const number = roomAvatarNumber(member, members)
    return <span className="relative inline-flex shrink-0" role="img" aria-label={`${member.displayName} ${kind} avatar${number ? ` ${number}` : ''}`}>
        <PixelArt kind={kind} size={size} />
        {number ? <span className="absolute -right-1.5 -top-1.5 flex h-4 min-w-4 items-center justify-center rounded-full border border-[var(--app-bg)] bg-[var(--app-fg)] px-0.5 text-[9px] font-bold leading-none text-[var(--app-bg)]" aria-hidden="true">{number}</span> : null}
    </span>
}
