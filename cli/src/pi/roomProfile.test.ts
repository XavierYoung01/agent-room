import { afterEach, expect, it } from 'bun:test'
import { mkdtemp, readFile, stat, mkdir, writeFile, rm, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { preparePiRoomProfile, loadPiRoomProfile, piRoomDirectory, findPiRoomSession } from './roomProfile'
const roots:string[]=[]
afterEach(async()=>{for(const root of roots.splice(0))await rm(root,{recursive:true,force:true})})
const identity={namespace:'fixture',roomId:crypto.randomUUID(),memberId:crypto.randomUUID()}
const connection={baseUrl:'http://127.0.0.1:1111/v1',apiKey:'!this-is-a-literal-token',model:'qwen-fixture',contextWindow:131072,maxTokens:4096}
it('isolates members and namespaces, keeps secrets as private data and fingerprints a stable store',async()=>{
    const root=await mkdtemp('/tmp/pi-room-profile-');roots.push(root)
    const dir=await preparePiRoomProfile(identity,connection,root)
    expect((await stat(dir)).mode&0o077).toBe(0)
    expect((await stat(join(dir,'connection.json'))).mode&0o077).toBe(0)
    const models=await readFile(join(dir,'models.json'),'utf8')
    expect(models).not.toContain(connection.apiKey);expect(models).toContain('$AGENT_ROOM_PI_API_KEY')
    expect(piRoomDirectory({...identity,namespace:'other'},root)).not.toBe(dir)
    expect(piRoomDirectory({...identity,memberId:crypto.randomUUID()},root)).not.toBe(dir)
    const original=await loadPiRoomProfile(identity,root)
    await preparePiRoomProfile(identity,{...connection,model:'another-model',apiKey:'changed'},root)
    const updated=await loadPiRoomProfile(identity,root)
    expect(updated.fingerprint).toBe(original.fingerprint);expect(updated.connection.model).toBe('another-model')
})
it('resolves only an exact saved native session in its original workspace',async()=>{
    const root=await mkdtemp('/tmp/pi-room-saved-');roots.push(root)
    const dir=await preparePiRoomProfile(identity,connection,root),id=crypto.randomUUID(),cwd=await realpath(root)
    const file=join(dir,'sessions','native.jsonl')
    await writeFile(file,JSON.stringify({type:'session',id,cwd})+'\n')
    expect(await findPiRoomSession(identity,id,cwd,root)).toBe(file)
    await expect(findPiRoomSession(identity,crypto.randomUUID(),cwd,root)).rejects.toThrow('Exact saved')
    await mkdir(join(root,'other'))
    await expect(findPiRoomSession(identity,id,join(root,'other'),root)).rejects.toThrow('Exact saved')
})
