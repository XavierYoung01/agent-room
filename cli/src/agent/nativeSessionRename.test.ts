import { describe, it, expect, vi } from 'vitest';
import { mkdtemp, readFile, rm, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { renameSession, listSessions } from '@anthropic-ai/claude-agent-sdk';
import { registerNativeSessionRename } from './nativeSessionRename';
import { RPC_METHODS } from '@hapi/protocol/rpcMethods';
import type { ApiSessionClient } from '@/api/apiSession';
import type { Metadata } from '@/api/types';

function fixture(provider:'claude'|'codex', rename=vi.fn(async (_id:string,_title:string)=>{})) {
    let metadata:Metadata={path:'/tmp',host:'private',[provider+'SessionId']:'native',name:'Old'};
    const handlers=new Map<string,(raw:unknown)=>Promise<unknown>>();
    const client={getMetadata:()=>metadata,updateMetadata:(fn:(m:Metadata)=>Metadata)=>{metadata=fn(metadata)},flush:vi.fn(async()=>true),
        rpcHandlerManager:{registerHandler:(method:string,handler:(raw:unknown)=>Promise<unknown>)=>handlers.set(method,handler)}} as unknown as ApiSessionClient;
    registerNativeSessionRename(client,provider,rename);
    return {invoke:handlers.get(RPC_METHODS.RenameNativeSession)!,metadata:()=>metadata,client,rename};
}
for(const provider of ['claude','codex'] as const) describe(provider+' native naming',()=>{
    it('calls the provider exactly once, then acknowledges title and keeps native identity',async()=>{
        const f=fixture(provider);expect(f.metadata().nativeSessionRenameVersion).toBe(1);
        await expect(f.invoke({nativeSessionId:'native',title:'Room - Alex'})).resolves.toEqual({nativeSessionId:'native',title:'Room - Alex'});
        expect(f.rename).toHaveBeenCalledExactlyOnceWith('native','Room - Alex');expect(f.metadata()[provider==='claude'?'claudeSessionId':'codexSessionId']).toBe('native');
        expect(f.metadata()).toMatchObject({name:'Room - Alex',nativeSessionTitle:'Room - Alex'});
    });
    it('rejects wrong IDs, empty/control text and unsupported fields without writing',async()=>{
        const f=fixture(provider);
        for(const request of [{nativeSessionId:'neighbor',title:'x'},{nativeSessionId:'native',title:''},{nativeSessionId:'native',title:'bad\ntext'},{nativeSessionId:'native',title:'x',path:'/other'}])
            await expect(f.invoke(request)).rejects.toThrow();
        expect(f.rename).not.toHaveBeenCalled();expect(f.metadata().name).toBe('Old');
    });
    it('does not report success or change Hub title after native failure',async()=>{
        const f=fixture(provider,vi.fn(async()=>{throw Error('provider refused')}));
        await expect(f.invoke({nativeSessionId:'native',title:'new'})).rejects.toThrow('provider refused');expect(f.metadata().name).toBe('Old');
    });
});
it('Claude SDK appends a real title record only to the selected private transcript',async()=>{
    const directory=await mkdtemp(join(tmpdir(),'room-title-')),before=process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR=directory;
    try {
        const workspace='/private/native-title',project=join(directory,'projects',workspace.replace(/[^a-zA-Z0-9]/g,'-'));
        await mkdir(project,{recursive:true});const id=crypto.randomUUID(),neighbor=crypto.randomUUID();
        const original=JSON.stringify({type:'user',uuid:crypto.randomUUID(),sessionId:id,cwd:workspace,timestamp:new Date().toISOString(),message:{role:'user',content:'private fixture'}})+'\n';
        await writeFile(join(project,id+'.jsonl'),original);await writeFile(join(project,neighbor+'.jsonl'),original.replaceAll(id,neighbor));
        const untouched=await readFile(join(project,neighbor+'.jsonl'),'utf8');
        await renameSession(id,'Room - Alex',{dir:workspace});
        const renamed=await readFile(join(project,id+'.jsonl'),'utf8');expect(renamed.startsWith(original)).toBe(true);
        expect(renamed).toContain('Room - Alex');expect(await readFile(join(project,neighbor+'.jsonl'),'utf8')).toBe(untouched);
        expect((await listSessions({dir:workspace})).find(session=>session.sessionId===id)?.customTitle).toBe('Room - Alex');
    } finally {if(before===undefined)delete process.env.CLAUDE_CONFIG_DIR;else process.env.CLAUDE_CONFIG_DIR=before;await rm(directory,{recursive:true,force:true})}
});
