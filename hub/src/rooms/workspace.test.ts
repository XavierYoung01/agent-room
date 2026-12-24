import { describe, expect, test } from 'bun:test'
import { Hono } from 'hono'
import { canonicalRoomWorkspace, createWorkspaceVerifier, verifyRoomWorkspace } from './workspace'

describe('bounded asynchronous workspace validation', () => {
    test('canonicalizes a real folder and a proof cannot authorize another path', async () => {
        const proof = await verifyRoomWorkspace('/tmp')
        expect(proof.canonical).toBe('/private/tmp')
        expect(canonicalRoomWorkspace('/tmp', proof)).toBe(proof.canonical)
        expect(canonicalRoomWorkspace(proof.canonical, proof)).toBe(proof.canonical)
        expect(() => canonicalRoomWorkspace('/other', proof)).toThrow('does not match')
        expect(() => canonicalRoomWorkspace('/tmp', { requested:'/tmp',canonical:'/other' } as typeof proof)).toThrow('does not match')
    })
    test('files and permission denial fail without a fallback', async () => {
        for (const io of [
            { realpath: async () => '/file', stat: async () => ({ isDirectory: () => false }) },
            { realpath: async () => { throw Error('EACCES') }, stat: async () => ({ isDirectory: () => true }) },
        ]) await expect(createWorkspaceVerifier(io)('/denied')).rejects.toThrow('unavailable')
    })
    test('a stalled OS check does not block health or auth; timeout never starts a late launch', async () => {
        let resolve!: (path:string) => void
        let checks=0, launches=0
        const verify=createWorkspaceVerifier({ realpath: () => { checks++; return new Promise(r=>{resolve=r}) },
            stat: async () => ({ isDirectory: () => true }) })
        const app=new Hono()
        app.get('/health',c=>c.json({ok:true}))
        app.get('/api/auth/methods',c=>c.json({accountCenter:true}))
        app.post('/create',async c=>{
            try {await verify('/stalled',20);launches++;return c.json({ok:true})}
            catch {return c.json({error:'Folder check timed out'},409)}
        })
        const first=app.request('/create',{method:'POST'})
        const second=app.request('/create',{method:'POST'})
        expect((await app.request('/health')).status).toBe(200)
        expect(await (await app.request('/api/auth/methods')).json()).toEqual({accountCenter:true})
        expect((await first).status).toBe(409)
        expect((await second).status).toBe(409)
        expect(checks).toBe(1)
        resolve('/stalled');await new Promise(r=>setTimeout(r,0))
        expect(launches).toBe(0)
    })
    test('limits outstanding OS checks, including checks whose callers timed out', async () => {
        const verify=createWorkspaceVerifier({ realpath: () => new Promise(()=>{}), stat: async () => ({ isDirectory: () => true }) })
        const results=await Promise.allSettled(Array.from({length:8},(_,i)=>verify('/stall-'+i,1)))
        expect(results.every(r=>r.status==='rejected')).toBe(true)
        await expect(verify('/ninth',1)).rejects.toThrow('busy')
    })
})
