import { expect, test } from 'bun:test'
import { Hono } from 'hono'
import { SignJWT } from 'jose'
import { Store } from '../../store'
import { createRoomsRoutes } from './rooms'
import { createAuthMiddleware, type WebAppEnv } from '../middleware/auth'

test('owner can cancel exact supervision idempotently; cross-room and non-owner are rejected', async()=>{
    const secret=new TextEncoder().encode('private-supervision-test')
    const headers=async(user=1,ns='default')=>({authorization:'Bearer '+await new SignJWT({uid:user,ns}).setProtectedHeader({alg:'HS256'}).setExpirationTime('1h').sign(secret),'content-type':'application/json'})
    const store=new Store(':memory:')
    try {
        const app=new Hono<WebAppEnv>();app.use('/api/*',createAuthMiddleware(secret));app.route('/api',createRoomsRoutes(store,()=>null))
        const room=store.rooms.createRoom('default',1,{commandId:crypto.randomUUID(),name:'Private',directory:'',arrangement:''}).snapshot.room
        const other=store.rooms.createRoom('default',1,{commandId:crypto.randomUUID(),name:'Other',directory:'',arrangement:''}).snapshot.room
        store.rooms.postHumanMessage('default',room.id,1,{commandId:crypto.randomUUID(),text:'Check',recipientIds:[]})
        const supervision=store.rooms.latestManagerSupervision('default',room.id,1)!
        const path=`/api/rooms/${room.id}/manager-supervision/${supervision.id}/cancel`,body=JSON.stringify({commandId:crypto.randomUUID()})
        expect((await app.request(path,{method:'POST',headers:await headers(2),body})).status).toBe(403)
        expect((await app.request(path,{method:'POST',headers:await headers(1,'other'),body})).status).toBe(404)
        expect((await app.request(`/api/rooms/${other.id}/manager-supervision/${supervision.id}/cancel`,{method:'POST',headers:await headers(),body})).status).toBe(409)
        expect(store.rooms.latestManagerSupervision('default',room.id,1)?.state).toBe('active')
        expect((await app.request(path,{method:'POST',headers:await headers(),body})).status).toBe(201)
        const after=store.rooms.latestManagerSupervision('default',room.id,1)!
        expect(after.state).toBe('cancelled');expect(after.nextWakeAt).toBeNull()
        expect((await app.request(path,{method:'POST',headers:await headers(),body})).status).toBe(200)
        expect(store.rooms.claimDueSupervisionWakes(Date.now()+7200000)).toHaveLength(0)
    } finally {store.close()}
})
