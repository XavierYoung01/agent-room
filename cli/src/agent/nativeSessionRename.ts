import { z } from 'zod';
import type { ApiSessionClient } from '@/api/apiSession';
import { RPC_METHODS } from '@hapi/protocol/rpcMethods';

const Request = z.object({ nativeSessionId: z.string().min(1).max(512),
    title: z.string().trim().min(1).max(512).refine(value => !/[\r\n\x00-\x1f]/.test(value)) }).strict();

const SESSION_ID_FIELD = {
    claude: 'claudeSessionId',
    codex: 'codexSessionId',
    agy: 'agySessionId',
} as const;

/** A native title mutation never retargets a session or injects a model turn. */
export function registerNativeSessionRename(client: ApiSessionClient, provider: 'claude' | 'codex' | 'agy',
    rename: (nativeSessionId: string, title: string) => Promise<void>): void {
    const sessionField = SESSION_ID_FIELD[provider];
    client.rpcHandlerManager.registerHandler(RPC_METHODS.RenameNativeSession, async raw => {
        const { nativeSessionId, title } = Request.parse(raw);
        const metadata = client.getMetadata();
        if (!metadata || metadata[sessionField] !== nativeSessionId)
            throw new Error('Native session identity changed; refresh this Agent');
        await rename(nativeSessionId, title);
        if (client.getMetadata()?.[sessionField] !== nativeSessionId)
            throw new Error('Native session identity changed during rename');
        client.updateMetadata(value => ({ ...value, name: title, nativeSessionTitle: title }));
        if (!await client.flush()) throw new Error('Native title changed but Hub acknowledgement is unavailable; refresh before retrying');
        return { nativeSessionId, title };
    });
    client.updateMetadata(value => ({ ...value, nativeSessionRenameVersion: 1 }));
}
