import { describe, expect, it } from 'vitest';
import { MetadataSchema } from './schemas';

describe('MetadataSchema cursorSessionProtocol', () => {
    const base = {
        path: '/tmp',
        host: 'test'
    };

    it('accepts acp and stream-json protocol values', () => {
        expect(MetadataSchema.safeParse({ ...base, cursorSessionProtocol: 'acp' }).success).toBe(true);
        expect(MetadataSchema.safeParse({ ...base, cursorSessionProtocol: 'stream-json' }).success).toBe(true);
    });

    it('rejects unknown protocol values', () => {
        expect(MetadataSchema.safeParse({ ...base, cursorSessionProtocol: 'websocket' }).success).toBe(false);
    });

    it('persists Pi native history entry ids', () => {
        const result = MetadataSchema.safeParse({
            ...base,
            conversationHistoryEntryIds: { 'local-user-id': 'pi-entry-id' },
        });
        expect(result.success).toBe(true);
        expect(result.data?.conversationHistoryEntryIds).toEqual({ 'local-user-id': 'pi-entry-id' });
    });
});

it('accepts current and older bound Room instruction versions, rejecting an unknown carrier',()=>{
    for(const version of [2,3,4,5,6])expect(MetadataSchema.parse({path:'/tmp',host:'private',nativeRoomProtocolVersion:version}).nativeRoomProtocolVersion).toBe(version)
    expect(MetadataSchema.safeParse({path:'/tmp',host:'private',nativeRoomProtocolVersion:7}).success).toBe(false)
})

it('preserves the versioned native streaming-input capability without guessing old wrapper support',()=>{
 expect(MetadataSchema.parse({path:'/tmp',host:'private'}).nativeRoomStreamingInputVersion).toBeUndefined()
 expect(MetadataSchema.parse({path:'/tmp',host:'private',nativeRoomStreamingInputVersion:1}).nativeRoomStreamingInputVersion).toBe(1)
 expect(MetadataSchema.safeParse({path:'/tmp',host:'private',nativeRoomStreamingInputVersion:2}).success).toBe(false)
})
