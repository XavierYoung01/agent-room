import { localRoomRunner } from '../../rooms/localRunner'
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { z } from 'zod'
import { isPermissionModeAllowedForFlavor } from '@hapi/protocol/modes'
import { MessagesQuerySchema } from '@hapi/protocol'
import { isObservedNativeTurnCurrent } from '@hapi/protocol/nativeTurn'
import { RoomPermanentAgentRequestSchema, RoomOwnerTaskAgentRequestSchema, RoomTaskDelegationPolicySchema,
    RoomContextPolicySchema, RoomNativeSavedQuerySchema } from '@hapi/protocol/roomAgentPolicy'
import type { Store } from '../../store'
import type { SyncEngine } from '../../sync/syncEngine'
import type { WebAppEnv } from '../middleware/auth'
import { sameOrigin } from './auth'
import { RoomAuthorizationError, RoomConflictError, RoomNotFoundError } from '../../rooms/errors'
import { launchReservedNativeTaskThroughRpc, inspectReservedNativeTaskThroughRpc,
    enrollReservedNativeTaskThroughRpc } from '../../rooms/nativeTaskLaunch'
import { realpathSync, statSync } from 'node:fs'

/** Owner-facing native lifecycle. No terminal/tab identifier is accepted. */
function nativeSessionInUse(engine: SyncEngine, machineId:string, provider:'claude'|'codex', nativeSessionId:string, fingerprint:string) {
    return engine.getSessions().some(session=>session.active && session.metadata?.machineId===machineId &&
        (provider==='claude'
            ? session.metadata.claudeSessionId===nativeSessionId && session.metadata.claudeStoreFingerprint===fingerprint
            : session.metadata.codexSessionId===nativeSessionId && session.metadata.codexStoreFingerprint===fingerprint))
}

export function createNativeRoomsRoutes(store: Store, getEngine: () => SyncEngine | null): Hono<WebAppEnv> {
    const app = new Hono<WebAppEnv>()
    const body = bodyLimit({ maxSize: 32*1024 })
    const requireOwner = (namespace: string, roomId: string, userId: number) => {
        const snapshot = store.rooms.getSnapshot(namespace, roomId)
        if (snapshot.room.ownerUserId !== userId) throw new RoomAuthorizationError('Room owner required')
        return snapshot
    }
    const requireLocalMachine = (engine: SyncEngine, namespace: string, machineId: string) => {
        const local = localRoomRunner(engine.getOnlineMachinesByNamespace(namespace))
        if (!local || local.id !== machineId) throw new RoomConflictError('The unique online local Agent service is required')
    }
    const existingDirectory = (path: string) => {
        try {
            const resolved = realpathSync(path)
            if (statSync(resolved).isDirectory()) return resolved
        } catch { /* Filesystem access is bounded by the local OS account. */ }
        throw new RoomConflictError('This folder is unavailable or cannot be accessed')
    }
    app.onError((error,c) => {
        if (error instanceof RoomNotFoundError) return c.json({ error:error.message },404)
        if (error instanceof RoomAuthorizationError) return c.json({ error:error.message },403)
        if (error instanceof RoomConflictError) return c.json({ error:error.message, current:error.current },409)
        if (error instanceof z.ZodError) return c.json({ error:'Invalid native Room request' },422)
        // Never silently retry a paid launch after transport uncertainty.
        return c.json({ error: error.message, inspectionRequired: true },503)
    })
    app.use('/rooms/:id/native/*', async(c,next) => {
        requireOwner(c.get('namespace'),c.req.param('id')!,c.get('userId'))
        if(process.env.AGENT_ROOM_NATIVE_FALLBACK==='1'&&c.req.method!=='GET')return c.json({error:'Native lifecycle is paused in data-preserving fallback mode'},503)
        if (c.req.method !== 'GET' && !sameOrigin(c)) return c.json({ error:'Cross-origin request denied' },403)
        return await next()
    })
    app.get('/rooms/:id/native/state', c => {
        const snapshot = requireOwner(c.get('namespace'),c.req.param('id'),c.get('userId'))
        return c.json({ fallback:process.env.AGENT_ROOM_NATIVE_FALLBACK==='1', historicalMembers:snapshot.historicalMembers, members: snapshot.members.map(member => ({ ...member,
            profile: store.rooms.native.getAgentProfile(c.get('namespace'),c.req.param('id'),member.id),
            session:member.executionBackend==='native-hapi'&&member.sessionId ? getEngine()?.getSessionByNamespace(member.sessionId,c.get('namespace')) ?? null : null })),
            launches: store.rooms.native.listReservations(c.get('namespace'),c.req.param('id')),
            operations: store.rooms.native.listMemberOperations(c.get('namespace'),c.req.param('id')),
            delegation: store.rooms.native.getDelegationPolicy(c.get('namespace'),c.req.param('id')) })
    })
    const readableSession = (namespace: string, roomId: string, userId: number, memberId: string) => {
        const snapshot = requireOwner(namespace, roomId, userId)
        const member = snapshot.members.find(item => item.id === memberId)
        if (member?.executionBackend !== 'native-hapi' || !member.sessionId || member.state === 'removed')
            throw new RoomNotFoundError('Native Room conversation not found')
        const engine = getEngine()
        const session = engine?.getSessionByNamespace(member.sessionId, namespace)
        if (!engine || !session || !store.rooms.nativeSessionBelongsToMember(namespace, roomId, memberId, member.sessionId))
            throw new RoomNotFoundError('Native Room conversation not found')
        return { engine, session, member }
    }
    app.get('/rooms/:id/native/agents/:memberId/session', c => {
        const { session } = readableSession(c.get('namespace'), c.req.param('id'), c.get('userId'), c.req.param('memberId'))
        return c.json({ session })
    })
    app.get('/rooms/:id/native/agents/:memberId/messages', c => {
        const { engine, session } = readableSession(c.get('namespace'), c.req.param('id'), c.get('userId'), c.req.param('memberId'))
        const parsed = MessagesQuerySchema.safeParse(c.req.query())
        if (!parsed.success) return c.json({ error:'Invalid query', issues:parsed.error.flatten() },400)
        const { limit=50, beforeAt, beforeSeq, afterAt, afterSeq, untilAt, untilSeq, epoch } = parsed.data
        return c.json(engine.getMessagesPage(session.id, {
            limit,
            before:beforeAt !== undefined && beforeSeq !== undefined ? {at:beforeAt,seq:beforeSeq} : null,
            after:afterAt !== undefined && afterSeq !== undefined ? {at:afterAt,seq:afterSeq} : null,
            until:untilAt !== undefined && untilSeq !== undefined ? {at:untilAt,seq:untilSeq} : null,
            epoch:epoch ?? null
        }))
    })
    app.get('/rooms/:id/native/agents/:memberId/file', async c => {
        const { engine, session } = readableSession(c.get('namespace'), c.req.param('id'), c.get('userId'), c.req.param('memberId'))
        const parsed = z.object({ path:z.string().min(1).max(4096) }).safeParse(c.req.query())
        if (!parsed.success) return c.json({ error:'Invalid file path' },400)
        if (!session.metadata?.path) return c.json({ success:false, error:'Session path not available' })
        try { return c.json(await engine.readSessionFile(session.id, parsed.data.path)) }
        catch(error) { return c.json({ success:false, error:error instanceof Error ? error.message : String(error) }) }
    })

    app.get('/rooms/:id/native/agents/:memberId/codex-models', async c => {
        const { engine, session } = readableSession(c.get('namespace'),c.req.param('id'),c.get('userId'),c.req.param('memberId'))
        if (!session.active) return c.json({ error:'Native session is disconnected' },409)
        if (session.metadata?.flavor !== 'codex') return c.json({ error:'Codex conversation required' },400)
        return c.json(await engine.listCodexModelsForSession(session.id))
    })
    app.get('/rooms/:id/native/agents/:memberId/skills', async c => {
        const namespace = c.get('namespace'), roomId = c.req.param('id'), memberId = c.req.param('memberId'), userId = c.get('userId')
        const { engine, session, member } = readableSession(namespace, roomId, userId, memberId)
        c.header('Cache-Control', 'no-store')
        if (member.provider !== 'codex') return c.json({ success: false, error: 'This provider does not expose a native skill catalog' })
        if (!session.active) return c.json({ success: false, error: 'Connect or resume this Agent to load its skills' })
        let catalog
        try { catalog = await engine.listSkills(session.id, member.provider) }
        catch { return c.json({ success: false, error: 'Skill catalog unavailable' }) }
        const current = readableSession(namespace, roomId, userId, memberId)
        if (current.session.id !== session.id || current.member.controlEpoch !== member.controlEpoch)
            return c.json({ success: false, error: 'Agent binding changed; refresh the skill catalog' },409)
        if (!catalog.success) return c.json({ success: false, error: 'Skill catalog unavailable' })
        if (catalog.source !== 'provider-api') return c.json({ success: false, error: 'Resume this same Agent to load its native skill catalog' })
        if ((catalog.skills?.length ?? 0) > 1000) return c.json({ success: false, error: 'Skill catalog exceeds the supported limit' })
        // Only provider-reported summaries; no paths, credentials, or legacy preferences.
        const skills = (catalog.skills ?? []).filter(skill => typeof skill.name === 'string' && skill.name.length > 0 && skill.name.length <= 128)
            .map(skill => ({ name: skill.name, description: skill.description?.slice(0, 2000) }))
        return c.json({ success: true, source: 'provider-api', skills })
    })
    app.get('/rooms/:id/native/agents/:memberId/generated-images/:imageId', async c => {
        const { engine, session } = readableSession(c.get('namespace'),c.req.param('id'),c.get('userId'),c.req.param('memberId'))
        const imageId = c.req.param('imageId')
        if (!imageId || imageId.length > 512 || /[\r\n"]/.test(imageId)) return c.json({ error:'Invalid generated media id' },400)
        const etag = `"${imageId}"`
        const cacheHeaders = { 'Cache-Control':'private, max-age=31536000, immutable', ETag:etag }
        // Ownership and exact member binding are checked even for a cache hit.
        const cached = c.req.header('if-none-match')?.split(',').some(value => {
            const candidate = value.trim().replace(/^W\//,'')
            return candidate === '*' || candidate === etag
        })
        if (cached) return c.body(null,304,cacheHeaders)
        const result = await engine.readGeneratedImage(session.id,imageId)
        if (!result.success || !result.content) return c.json({ error:result.error || 'Generated media not found' },404)
        const mime = result.mimeType || 'application/octet-stream'
        const disposition = /^(image|audio|video)\//.test(mime) ? 'inline' : 'attachment'
        return c.body(Uint8Array.from(Buffer.from(result.content,'base64')),200,{
            ...cacheHeaders, 'Content-Type':mime, 'X-Content-Type-Options':'nosniff',
            'Content-Disposition':`${disposition}; filename="${encodeURIComponent(result.fileName || 'generated-media')}"`
        })
    })
    app.get('/rooms/:id/native/directories', async c => {
        const room=requireOwner(c.get('namespace'),c.req.param('id'),c.get('userId')).room
        const machineId=c.req.query('machineId')
        const engine=getEngine(),machine=machineId?engine?.getMachine(machineId):null
        if(!engine||!machine?.active||machine.namespace!==c.get('namespace')||
            !machine.metadata?.capabilities?.includes('launch-native-room-task'))
            throw new RoomConflictError('Active native Runner required')
        const current=existingDirectory(c.req.query('path')||machine.metadata?.homeDir||room.directory)
        requireLocalMachine(engine,c.get('namespace'),machineId!)
        const listing=await engine.listMachineDirectory(machineId!,current,false)
        if(!listing.success)throw new RoomConflictError(listing.error||'Cannot browse Room workspace')
        return c.json({path:current,directories:(listing.entries??[]).filter(entry=>entry.type==='directory').map(entry=>entry.name)})
    })
    app.post('/rooms/:id/native/agents/:memberId/session-name', body, async c => {
        const input = z.object({ expectedControlEpoch: z.number().int().nonnegative(),
            title: z.string().trim().min(1).max(512).refine(value => !/[\r\n\x00-\x1f]/.test(value)) }).strict().parse(await c.req.json());
        const namespace = c.get('namespace'), roomId = c.req.param('id'), memberId = c.req.param('memberId'), userId = c.get('userId');
        const target = store.rooms.nativeOwnerSession(namespace, roomId, userId, memberId, input.expectedControlEpoch);
        const engine = getEngine(), r = target.reservation;
        const session = engine?.getSessionByNamespace(r.hapiSessionId!, namespace);
        if (!engine || !session?.active) throw new RoomConflictError('Connect or resume this Agent before renaming its session');
        await engine.inspectNativeRoomEnrollment({ binding: { namespace, roomId, commandId: r.commandId,
            memberId, launchNonce: r.launchNonce, provider: r.provider, workspace: r.workspace,
            machineId: r.machineId!, runnerGeneration: r.runnerGeneration!, ...(r.resume ? {resume:r.resume} : {}) },
            hapiSessionId:r.hapiSessionId!,nativeSessionKey:r.nativeSessionKey!,providerStoreFingerprint:r.providerStoreFingerprint!,credentialId:target.credentialId });
        store.rooms.nativeOwnerSession(namespace, roomId, userId, memberId, input.expectedControlEpoch);
        let result: {nativeSessionId:string;title:string};
        if (session.metadata?.nativeSessionRenameVersion === 1) {
            result = await engine.renameNativeSession(r.hapiSessionId!, r.nativeSessionKey!, input.title);
        } else {
            const machine = engine.getMachine(r.machineId!);
            if (!machine?.active || machine.namespace !== namespace ||
                !machine.metadata?.capabilities?.includes('rename-native-room-session'))
                throw new RoomConflictError('The local Runner needs an update before this Agent can rename its session');
            const named = await engine.renameNativeRoomSession({launch:{namespace,roomId,commandId:r.commandId,
                memberId,launchNonce:r.launchNonce,provider:r.provider,workspace:r.workspace,machineId:r.machineId!,
                ...(r.resume?{resume:r.resume}:{})},hapiSessionId:r.hapiSessionId!,nativeSessionKey:r.nativeSessionKey!,
                providerStoreFingerprint:r.providerStoreFingerprint!,title:input.title});
            result = {nativeSessionId:r.nativeSessionKey!,title:named.title};
            await engine.renameSession(r.hapiSessionId!, input.title);
        }
        store.rooms.nativeOwnerSession(namespace, roomId, userId, memberId, input.expectedControlEpoch);
        return c.json(result);
    });
    app.post('/rooms/:id/native/agents/:memberId/config',body,async c=> {
        const input=z.object({expectedControlEpoch:z.number().int().nonnegative(),
            permissionMode:z.enum(['default','acceptEdits','auto','bypassPermissions','plan','read-only','safe-yolo','yolo']).optional(),
            model:z.string().trim().min(1).max(256).nullable().optional(),
            modelReasoningEffort:z.string().max(64).nullable().optional(),
            effort:z.string().max(64).nullable().optional(),
            serviceTier:z.string().max(64).nullable().optional(),
            collaborationMode:z.enum(['default','plan']).optional()
        }).strict().refine(value=>Object.keys(value).length>1,'Choose a setting').parse(await c.req.json())
        const {expectedControlEpoch,...config}=input
        const target=store.rooms.nativeOwnerSession(c.get('namespace'),c.req.param('id'),c.get('userId'),c.req.param('memberId'),expectedControlEpoch)
        if(config.permissionMode&&!isPermissionModeAllowedForFlavor(config.permissionMode,target.member.provider))
            throw new RoomConflictError('This provider does not support that permission mode')
        const engine=getEngine(),r=target.reservation,session=engine?.getSessionByNamespace(r.hapiSessionId!,c.get('namespace'))
        if(!engine||!session?.active)throw new RoomConflictError('Connect or resume this Agent before changing settings')
        await engine.inspectNativeRoomEnrollment({binding:{namespace:c.get('namespace'),roomId:r.roomId,
            commandId:r.commandId,memberId:r.memberId,launchNonce:r.launchNonce,provider:r.provider,workspace:r.workspace,
            machineId:r.machineId!,runnerGeneration:r.runnerGeneration!,...(r.resume?{resume:r.resume}:{})},
            hapiSessionId:r.hapiSessionId!,nativeSessionKey:r.nativeSessionKey!,providerStoreFingerprint:r.providerStoreFingerprint!,credentialId:target.credentialId})
        store.rooms.nativeOwnerSession(c.get('namespace'),r.roomId,c.get('userId'),r.memberId,expectedControlEpoch)
        if (target.member.provider === 'codex' && session.metadata?.capabilities?.concurrentClients && config.permissionMode === 'safe-yolo')
            throw new RoomConflictError('This native Codex session supports Manual, Read only, or Auto')
        if (target.member.provider === 'codex' && config.model === null) {
            // App Server has no null reset operation. Resolve its own reported
            // default instead of inventing a model or claiming a false reset.
            const catalog = await engine.listCodexModelsForSession(r.hapiSessionId!)
            const defaults = catalog.success ? catalog.models?.filter(model => model.isDefault) : undefined
            if (defaults?.length !== 1) throw new RoomConflictError('Codex did not report one default model; choose a model explicitly')
            config.model = defaults[0]!.id
        }
        store.rooms.nativeOwnerSession(c.get('namespace'),r.roomId,c.get('userId'),r.memberId,expectedControlEpoch)
        await engine.applySessionConfig(r.hapiSessionId!,config)
        return c.json({applied:true,sessionId:r.hapiSessionId})
    })
    app.post('/rooms/:id/native/agents/:memberId/control',body,async c=> {
        const input=z.object({expectedControlEpoch:z.number().int().nonnegative(),held:z.boolean()}).strict().parse(await c.req.json())
        return c.json(store.rooms.setNativeOwnerControl(c.get('namespace'),c.req.param('id'),c.get('userId'),c.req.param('memberId'),input.expectedControlEpoch,input.held))
    })
    app.post('/rooms/:id/native/agents/:memberId/input',body,async c=> {
        const input=z.object({commandId:z.string().uuid(),expectedControlEpoch:z.number().int().nonnegative(),text:z.string().min(1).max(20000)}).strict().parse(await c.req.json())
        const target=store.rooms.nativeOwnerSession(c.get('namespace'),c.req.param('id'),c.get('userId'),c.req.param('memberId'),input.expectedControlEpoch)
        if(!target.member.automationHeld)throw new RoomConflictError('Take control before direct input')
        if(/^\s*\/(clear|fork|new|resume|exit|quit)(\s|$)/i.test(input.text))throw new RoomConflictError('Use the member lifecycle controls; conversation identity cannot change from this input')
        const engine=getEngine(),r=target.reservation
        if(!engine?.getSession(r.hapiSessionId!)?.active)throw new RoomConflictError('Native session is disconnected')
        await engine.inspectNativeRoomEnrollment({binding:{namespace:c.get('namespace'),roomId:r.roomId,commandId:r.commandId,memberId:r.memberId,launchNonce:r.launchNonce,provider:r.provider,workspace:r.workspace,machineId:r.machineId!,runnerGeneration:r.runnerGeneration!,...(r.resume?{resume:r.resume}:{})},hapiSessionId:r.hapiSessionId!,nativeSessionKey:r.nativeSessionKey!,providerStoreFingerprint:r.providerStoreFingerprint!,credentialId:target.credentialId})
        const fresh=store.rooms.nativeOwnerSession(c.get('namespace'),r.roomId,c.get('userId'),r.memberId,input.expectedControlEpoch)
        if(!fresh.member.automationHeld)throw new RoomConflictError('Control was released')
        const reserved=store.rooms.native.reserveOwnerInput(r.roomId,input.commandId,r.memberId,input.expectedControlEpoch,input.text)
        if(!reserved.inserted)return c.json(reserved)
        await engine.sendMessage(r.hapiSessionId!,{text:input.text,localId:input.commandId,sentFrom:'webapp',deliveryMode:'queue',nativeRoomCredentialId:target.credentialId})
        store.rooms.native.acceptOwnerInput(r.roomId,input.commandId)
        return c.json({state:'accepted',meaning:'Queued to the exact native session, not proof of task completion'})
    })
    app.post('/rooms/:id/native/saved-sessions', body, async c => {
        const request = RoomNativeSavedQuerySchema.parse({ ...await c.req.json(), namespace:c.get('namespace') })
        const room = requireOwner(request.namespace,c.req.param('id'),c.get('userId')).room
        const workspace = existingDirectory(request.workspace)
        const engine = getEngine()
        const machine = engine?.getMachine(request.machineId)
        if (!engine || !machine?.active || machine.namespace !== request.namespace || !machine.metadata?.capabilities?.includes('launch-native-room-task'))
            throw new RoomConflictError('Active same-namespace Runner required')
        requireLocalMachine(engine,request.namespace,request.machineId)
        const result = await engine.listNativeRoomSessions({ ...request, workspace })
        return c.json({...result,sessions:result.sessions.map(session=>({...session,
            unavailable:store.rooms.native.savedSessionUnavailable(request.machineId,request.provider,
                session.nativeSessionId,session.providerStoreFingerprint) || nativeSessionInUse(engine,request.machineId,request.provider,session.nativeSessionId,session.providerStoreFingerprint)
        }))})
    })
    app.post('/rooms/:id/native/agents', body, async c => {
        const raw=await c.req.json()
        if(raw.resume&&raw.confirmPreviousProcessEnded!==true)throw new RoomConflictError('Explicit confirmation that the previous process has ended is required to adopt a saved session')
        const {confirmPreviousProcessEnded,...payload}=raw
        const request = RoomPermanentAgentRequestSchema.parse(payload)
        if(request.role==='manager')throw new RoomConflictError('The Manager is created with the Room; use exact resume for an existing Manager')
        const room=requireOwner(c.get('namespace'),c.req.param('id'),c.get('userId')).room
        const workspace=existingDirectory(request.workspace)
        const engine = getEngine()
        const machine = engine?.getMachine(request.machineId)
        if (!engine || !machine?.active || machine.namespace !== c.get('namespace') || !machine.metadata?.capabilities?.includes('launch-native-room-task'))
            throw new RoomConflictError('Active same-namespace Runner required')
        requireLocalMachine(engine,c.get('namespace'),request.machineId)
        if(request.resume&&!store.rooms.native.getReservation(c.get('namespace'),room.id,request.commandId)&&
            nativeSessionInUse(engine,request.machineId,request.provider,request.resume.nativeSessionId,request.resume.providerStoreFingerprint))
            throw new RoomConflictError('This conversation is already running; open its existing Agent instead')
        const { reservation, inserted } = store.rooms.native.reservePermanentAgent(c.get('namespace'),c.req.param('id'),c.get('userId'),request)
        if (!inserted) return c.json({ reservation, inspectionRequired:reservation.state !== 'active' })
        await launchReservedNativeTaskThroughRpc(store.rooms.native,c.get('namespace'),c.req.param('id'),request.commandId,request.machineId,engine)
        const member = await enrollReservedNativeTaskThroughRpc(store.rooms,c.get('namespace'),c.req.param('id'),request.commandId,engine)
        return c.json({ member },201)
    })
    app.post('/rooms/:id/native/task-agents', body, async c => {
        const raw=await c.req.json()
        if(raw.resume&&raw.confirmPreviousProcessEnded!==true)throw new RoomConflictError('Explicit confirmation that the previous process has ended is required to adopt a saved session')
        const {confirmPreviousProcessEnded,...payload}=raw
        const request=RoomOwnerTaskAgentRequestSchema.parse(payload)
        const engine=getEngine(),machine=engine?.getMachine(request.machineId)
        if(!engine||!machine?.active||machine.namespace!==c.get('namespace')||
            !machine.metadata?.capabilities?.includes('launch-native-room-task'))
            throw new RoomConflictError('Active same-namespace native Runner required')
        const room=requireOwner(c.get('namespace'),c.req.param('id'),c.get('userId')).room
        const workspace=existingDirectory(request.workspace)
        requireLocalMachine(engine,c.get('namespace'),request.machineId)
        if(request.resume&&!store.rooms.native.getReservation(c.get('namespace'),room.id,request.commandId)&&
            nativeSessionInUse(engine,request.machineId,request.provider,request.resume.nativeSessionId,request.resume.providerStoreFingerprint))
            throw new RoomConflictError('This conversation is already running; open its existing Agent instead')
        const {reservation,inserted}=store.rooms.native.reserveOwnerTaskAgent(c.get('namespace'),room.id,c.get('userId'),request)
        if(!inserted)return c.json({reservation,inspectionRequired:reservation.state!=='active'})
        await launchReservedNativeTaskThroughRpc(store.rooms.native,c.get('namespace'),room.id,request.commandId,machine.id,engine)
        return c.json({member:await enrollReservedNativeTaskThroughRpc(store.rooms,c.get('namespace'),room.id,request.commandId,engine)},201)
    })
    app.post('/rooms/:id/native/agents/:memberId/turn/abort',body,async c=>{
        const input=z.object({expectedControlEpoch:z.number().int().nonnegative(),expectedThinkingAt:z.number().nonnegative()}).strict().parse(await c.req.json())
        const target=store.rooms.nativeOwnerSession(c.get('namespace'),c.req.param('id'),c.get('userId'),c.req.param('memberId'),input.expectedControlEpoch)
        if(!target.member.automationHeld)throw new RoomConflictError('Take control before interrupting a turn')
        const engine=getEngine(),session=engine?.getSessionByNamespace(target.reservation.hapiSessionId!,c.get('namespace'))
        if(!engine||!session||session.id!==target.reservation.hapiSessionId||!isObservedNativeTurnCurrent(session,input.expectedThinkingAt))
            throw new RoomConflictError('The native turn changed; inspect the current conversation')
        const observedTurnStartedAt=session.activeTurnStartedAt
        await engine.inspectNativeRoomEnrollment({binding:{namespace:c.get('namespace'),roomId:target.reservation.roomId,
            commandId:target.reservation.commandId,memberId:target.reservation.memberId,launchNonce:target.reservation.launchNonce,
            provider:target.reservation.provider,workspace:target.reservation.workspace,machineId:target.reservation.machineId!,
            runnerGeneration:target.reservation.runnerGeneration!,...(target.reservation.resume?{resume:target.reservation.resume}:{})},
            hapiSessionId:target.reservation.hapiSessionId!,nativeSessionKey:target.reservation.nativeSessionKey!,
            providerStoreFingerprint:target.reservation.providerStoreFingerprint!,credentialId:target.credentialId})
        const fresh=store.rooms.nativeOwnerSession(c.get('namespace'),c.req.param('id'),c.get('userId'),c.req.param('memberId'),input.expectedControlEpoch)
        const current=engine.getSessionByNamespace(target.reservation.hapiSessionId!,c.get('namespace'))
        if(!fresh.member.automationHeld||!current||current.id!==session.id||
            current.activeTurnStartedAt!==observedTurnStartedAt||!isObservedNativeTurnCurrent(current,input.expectedThinkingAt))
            throw new RoomConflictError('The native turn or control changed; inspect the current conversation')
        try { await engine.abortSession(session.id) }
        catch { throw new RoomConflictError('Native interrupt was not confirmed; inspect the current turn before retrying') }
        return c.json({state:'requested',meaning:'The exact native turn was asked to stop; wait for provider confirmation'})
    })
    app.post('/rooms/:id/native/agents/:memberId/requests/:requestId/answer',body,async c=>{
        const input=z.object({expectedControlEpoch:z.number().int().nonnegative(),decision:z.enum(['approved','denied','abort']),
            answers:z.union([z.record(z.string(),z.array(z.string())),
                z.record(z.string(),z.object({answers:z.array(z.string())}))]).optional()}).strict().parse(await c.req.json())
        const target=store.rooms.nativeOwnerSession(c.get('namespace'),c.req.param('id'),c.get('userId'),c.req.param('memberId'),input.expectedControlEpoch)
        if(!target.member.automationHeld)throw new RoomConflictError('Take control before answering a request')
        const engine=getEngine(),session=engine?.getSessionByNamespace(target.reservation.hapiSessionId!,c.get('namespace'))
        if(!engine||!session?.active||!session.agentState?.requests?.[c.req.param('requestId')])
            throw new RoomConflictError('The exact native request is no longer pending')
        const r=target.reservation
        await engine.inspectNativeRoomEnrollment({binding:{namespace:c.get('namespace'),roomId:r.roomId,
            commandId:r.commandId,memberId:r.memberId,launchNonce:r.launchNonce,provider:r.provider,
            workspace:r.workspace,machineId:r.machineId!,runnerGeneration:r.runnerGeneration!,
            ...(r.resume?{resume:r.resume}:{})},hapiSessionId:r.hapiSessionId!,
            nativeSessionKey:r.nativeSessionKey!,providerStoreFingerprint:r.providerStoreFingerprint!,
            credentialId:target.credentialId})
        const fresh=store.rooms.nativeOwnerSession(c.get('namespace'),c.req.param('id'),c.get('userId'),c.req.param('memberId'),input.expectedControlEpoch)
        if(!fresh.member.automationHeld)throw new RoomConflictError('Control changed')
        if(input.decision==='approved')await engine.approvePermission(session.id,c.req.param('requestId'),undefined,undefined,'approved',input.answers)
        else await engine.denyPermission(session.id,c.req.param('requestId'),input.decision)
        return c.json({state:'submitted',meaning:'Request answer sent to the exact native session'})
    })
    app.post('/rooms/:id/native/launches/:commandId/inspect', body, async c => {
        const engine = getEngine()
        if (!engine) throw new RoomConflictError('Runner transport unavailable')
        const reservation = await inspectReservedNativeTaskThroughRpc(store.rooms.native,c.get('namespace'),c.req.param('id'),c.req.param('commandId'),engine)
        // Inspect alone never sends input or issues a replacement launch.
        return c.json({ reservation })
    })
    app.post('/rooms/:id/native/launches/:commandId/enroll', body, async c => {
        const engine = getEngine()
        if (!engine) throw new RoomConflictError('Runner transport unavailable')
        return c.json({ member:await enrollReservedNativeTaskThroughRpc(store.rooms,c.get('namespace'),c.req.param('id'),c.req.param('commandId'),engine) })
    })
    app.post('/rooms/:id/native/agents/:memberId/resume', body, async c => {
        const input=z.object({commandId:z.string().uuid(),expectedControlEpoch:z.number().int().nonnegative()}).strict().parse(await c.req.json())
        const engine=getEngine()
        if(!engine)throw new RoomConflictError('Native Runner unavailable')
        const created=store.rooms.native.reservePermanentResume(c.get('namespace'),c.req.param('id'),c.get('userId'),c.req.param('memberId'),input.commandId,input.expectedControlEpoch)
        if(!created.inserted)return c.json(created)
        await launchReservedNativeTaskThroughRpc(store.rooms.native,c.get('namespace'),c.req.param('id'),input.commandId,created.reservation.dispatchMachineId!,engine)
        return c.json({member:await enrollReservedNativeTaskThroughRpc(store.rooms,c.get('namespace'),c.req.param('id'),input.commandId,engine)})
    })
    app.post('/rooms/:id/native/agents/:memberId/stop/inspect', body, async c => {
        const input = z.object({ commandId: z.string().uuid(), expectedControlEpoch: z.number().int().nonnegative() }).strict().parse(await c.req.json())
        const op = store.rooms.native.inspectMemberStop(c.get('namespace'), c.req.param('id'), c.get('userId'),
            c.req.param('memberId'), input.commandId, input.expectedControlEpoch)
        if (op.state === 'stopped' || op.state === 'waiting') return c.json({ state: op.state })
        const engine = getEngine()
        if (!engine) return c.json({ state: op.state, reason: 'Runner is unavailable. Stop has not been confirmed.' }, 202)
        try {
            // Original command and attested process only. Inspection never sends another Stop.
            const result = await engine.stopNativeRoomSession({ ...op.request, inspectOnly: true })
            if (result.operationId !== input.commandId || result.hapiSessionId !== op.request.hapiSessionId)
                throw new Error('Native stop receipt identity changed')
            store.rooms.native.finishMemberStop(c.req.param('id'), input.commandId, result.state)
            return c.json({ ...result, reason: result.state === 'unknown' ? 'The original process has no verified exit yet. Resume stays blocked.' : undefined })
        } catch {
            return c.json({ state: op.state, reason: 'Could not confirm the original process has exited. Check again when the Runner is available.' }, 202)
        }
    })
    app.post('/rooms/:id/native/agents/:memberId/stop', body, async c => {
        const input=z.object({commandId:z.string().uuid(),expectedControlEpoch:z.number().int().nonnegative(),action:z.enum(['stop','remove','archive'])}).strict().parse(await c.req.json())
        const op=store.rooms.native.reserveMemberStop(c.get('namespace'),c.req.param('id'),c.get('userId'),c.req.param('memberId'),input)
        const commandId=op.request.operationId
        const summary={operationId:commandId,action:op.action}
        if(op.state==='stopped')return c.json({state:'stopped',...summary})
        const inspect=op.state==='unknown'||op.state==='stopping'
        const engine=getEngine()
        if(!engine)return c.json({state:op.state,...summary,reason:'Runner is unavailable. The existing stop remains pending.'},202)
        if(!inspect&&!store.rooms.native.beginMemberStop(c.req.param('id'),commandId))return c.json({state:'waiting',...summary,reason:'A message is still being delivered. Stop will continue when it settles.'},202)
        try {
            const result=await engine.stopNativeRoomSession({...op.request,...(inspect?{inspectOnly:true as const}:{})})
            if(result.operationId!==commandId||result.hapiSessionId!==op.request.hapiSessionId)throw new Error('Native stop receipt identity changed')
            store.rooms.native.finishMemberStop(c.req.param('id'),commandId,result.state)
            return c.json({...result,...summary,reason:result.state==='unknown'?'The original stop is not confirmed yet. No second stop was sent.':undefined},result.state==='unknown'?202:200)
        } catch(error) {
            store.rooms.native.finishMemberStop(c.req.param('id'),commandId,'unknown')
            return c.json({state:'unknown',...summary,reason:'Could not confirm the original stop. Check again when the Runner is available.'},202)
        }
    })
    app.post('/rooms/:id/native/agents/:memberId/restore', body, async c => {
        const input=z.object({commandId:z.string().uuid(),expectedControlEpoch:z.number().int().nonnegative(),expectedArchivedAt:z.number().int().positive()}).strict().parse(await c.req.json())
        return c.json(store.rooms.native.restoreArchivedAgent(c.get('namespace'),c.req.param('id'),c.get('userId'),c.req.param('memberId'),input.commandId,input.expectedControlEpoch,input.expectedArchivedAt))
    })
    app.post('/rooms/:id/native/agents/:memberId/archive', body, async c => {
        const input=z.object({commandId:z.string().uuid(),expectedControlEpoch:z.number().int().nonnegative()}).strict().parse(await c.req.json())
        return c.json(store.rooms.native.archiveTaskAgent(c.get('namespace'),c.req.param('id'),c.get('userId'),c.req.param('memberId'),input.commandId,input.expectedControlEpoch))
    })
    app.post('/rooms/:id/native/agents/:memberId/archive-stopped', body, async c => {
        const input=z.object({commandId:z.string().uuid(),expectedControlEpoch:z.number().int().nonnegative()}).strict().parse(await c.req.json())
        return c.json(store.rooms.native.archiveStoppedAgent(c.get('namespace'),c.req.param('id'),c.get('userId'),c.req.param('memberId'),input.commandId,input.expectedControlEpoch))
    })
    app.post('/rooms/:id/native/agents/:memberId/remove-stopped', body, async c => {
        const input=z.object({commandId:z.string().uuid(),expectedControlEpoch:z.number().int().nonnegative()}).strict().parse(await c.req.json())
        return c.json(store.rooms.native.removeStoppedAgent(c.get('namespace'),c.req.param('id'),c.get('userId'),c.req.param('memberId'),input.commandId,input.expectedControlEpoch))
    })
    app.put('/rooms/:id/native/delegation', body, async c => {
        const input = z.object({ revision:z.number().int().nonnegative(), policy:RoomTaskDelegationPolicySchema }).strict().parse(await c.req.json())
        return c.json(store.rooms.native.setDelegationPolicy(c.get('namespace'),c.req.param('id'),c.get('userId'),input.revision,input.policy))
    })
    app.put('/rooms/:id/native/agents/:memberId/context', body, async c => {
        const input = z.object({ revision:z.number().int().positive(), policy:RoomContextPolicySchema }).strict().parse(await c.req.json())
        return c.json(store.rooms.native.setPermanentContextPolicy(c.get('namespace'),c.req.param('id'),c.get('userId'),c.req.param('memberId'),input.revision,input.policy))
    })
    return app
}
