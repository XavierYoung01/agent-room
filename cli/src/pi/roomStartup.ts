import type { Metadata } from '@/api/types';

/** get_state queues metadata writes; getMetadata only reflects acknowledged writes. */
export async function confirmPiRoomStartup(
    client: { flushMetadata(): Promise<boolean>; getMetadata(): Readonly<Metadata> | null },
    session: { currentProvider?: string | null; currentModel?: string | null },
    profile: { fingerprint: string; connection: { model: string } },
): Promise<Readonly<Metadata> & { piSessionId: string }> {
    if (!await client.flushMetadata()) throw new Error('Pi native identity was not acknowledged by Hub');
    const metadata = client.getMetadata();
    if (!metadata?.piSessionId || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(metadata.piSessionId) ||
        metadata.piStoreFingerprint !== profile.fingerprint ||
        session.currentProvider !== 'agent-room' || session.currentModel !== profile.connection.model)
        throw new Error('Pi did not confirm the configured Room conversation and model');
    return metadata as Readonly<Metadata> & { piSessionId: string };
}
