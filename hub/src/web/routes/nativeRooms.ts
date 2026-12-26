import { stopNativeMember, deleteInitialAgentSetup } from '../../rooms/nativeMemberAction'
import { RPC_METHODS } from '@hapi/protocol/rpcMethods'
import { PiConnectionSchema, PiConnectionPublicSchema } from '@hapi/protocol/piConnection'
import { localRoomRunner } from '../../rooms/localRunner'
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { isAbsolute } from 'node:path'
import { z } from 'zod'
import { isPermissionModeAllowedForFlavor } from '@hapi/protocol/modes'
import { MessagesQuerySchema, QueuedStateRequestSchema } from '@hapi/protocol'
import { isCompactionCommandContent } from '@hapi/protocol/messages'
import { isObservedNativeTurnCurrent } from '@hapi/protocol/nativeTurn'
import { RoomPermanentAgentRequestSchema, RoomOwnerTaskAgentRequestSchema, RoomTaskDelegationPolicySchema,
    RoomContextPolicySchema, RoomNativeSavedQuerySchema } from '@hapi/protocol/roomAgentPolicy'
import type { Store } from '../../store'
import type { SyncEngine } from '../../sync/syncEngine'
import type { WebAppEnv } from '../middleware/auth'
import { sameOrigin } from './auth'
import { resolvePiConnection } from './modelApis'
import { RoomAuthorizationError, RoomConflictError, RoomNotFoundError, RoomValidationError } from '../../rooms/errors'
import { launchReservedNativeTaskThroughRpc, inspectReservedNativeTaskThroughRpc, settleMemberAttempts,
    enrollReservedNativeTaskThroughRpc } from '../../rooms/nativeTaskLaunch'
import { resumeNativeAgent } from '../../rooms/nativeResume'
import { verifyRoomWorkspace } from '../../rooms/workspace'
import { nativeSessionInUse, assertNativeSessionUnused } from '../../rooms/nativeSessionUse'
import { readNativeFileAlias } from '../../rooms/nativeFileAliases'
import { readRoomWorkspaceFile, roomFileLocalOptions } from '../../rooms/roomWorkspaceFiles'
import { MAX_NATIVE_ATTACHMENT_BYTES, nativeAttachmentId, nativeAttachments } from '../../rooms/nativeAttachments'
import { continuationInput } from '../../rooms/nativeContextScheduler'
import { hasLocalRunnerRegistration } from '../../rooms/claudeInputReceipts'
import { getConfiguration } from '../../configuration'

/** Owner-facing native lifecycle. No terminal/tab identifier is accepted. */
export function createNativeRoomsRoutes(store: Store, getEngine: () => SyncEngine | null, wakeDeliveries?: () => void,
    getDataDir = () => getConfiguration().dataDir, getLocalFileOptions = roomFileLocalOptions): Hono<WebAppEnv> {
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
    const requirePiRuntime = async(engine:SyncEngine,machineId:string) => {
        if(!engine.getMachine(machineId)?.metadata?.capabilities?.includes('custom-pi-room-agent-v1'))
            throw new RoomConflictError('Update the local Agent service before creating a Pi Agent')
        const availability=await engine.getAgentAvailability(machineId)
        if(!availability.agents.some(agent=>agent.agent==='pi'&&agent.available))
            throw new RoomConflictError('Install the Pi runtime on the local Agent service first')
    }
    app.onError((error,c) => {
        if (error instanceof RoomNotFoundError) return c.json({ error:error.message },404)
        if (error instanceof RoomAuthorizationError) return c.json({ error:error.message },403)
        if (error instanceof RoomConflictError) return c.json({ error:error.message, current:error.current },409)
        if (error instanceof RoomValidationError) return c.json({ error:error.message },422)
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
        return c.json({ managerMemberId:snapshot.room.managerMemberId,rosterVersion:snapshot.room.rosterVersion,fallback:process.env.AGENT_ROOM_NATIVE_FALLBACK==='1', historicalMembers:snapshot.historicalMembers, members: snapshot.members.map(member => ({ ...member,
            profile: store.rooms.native.getAgentProfile(c.get('namespace'),c.req.param('id'),member.id),
            identityHealth: member.state==='offline' ? store.rooms.native.getIdentityHealth(member.id) : null,
            session:member.executionBackend==='native-hapi'&&member.sessionId ? getEngine()?.getSessionByNamespace(member.sessionId,c.get('namespace')) ?? null : null })),
            launches: (reasons => store.rooms.native.listReservations(c.get('namespace'),c.req.param('id')).filter(r=>store.rooms.native.setupVisible(r.roomId,r.commandId))
                .map(r => ({ ...r, failure: r.state==='failed' ? reasons.get(r.commandId) ?? null : null })))(store.rooms.native.startFailureReasons(c.req.param('id'))),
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
        const { limit=50, beforeAt, beforeSeq, afterAt, afterSeq, untilAt, untilSeq, epoch, order } = parsed.data
        // Legacy clients sort/page by invocation time. Never apply their cursor
        // to a creation-ordered range and silently skip intervening history.
        if ((beforeAt !== undefined || afterAt !== undefined) && order !== 'created-v1') {
            return c.json({ error: 'Conversation ordering changed. Refresh the page to reload history.', code: 'message_order_changed' }, 409)
        }
        const response = engine.getMessagesPage(session.id, {
            limit,
            before:beforeAt !== undefined && beforeSeq !== undefined ? {at:beforeAt,seq:beforeSeq} : null,
            after:afterAt !== undefined && afterSeq !== undefined ? {at:afterAt,seq:afterSeq} : null,
            until:untilAt !== undefined && untilSeq !== undefined ? {at:untilAt,seq:untilSeq} : null,
            epoch:epoch ?? null
        })
        // Refresh out-of-page queued evidence during incremental polling too;
        // neither these rows nor their read proofs change the page cursor or invocation timestamps.
        const pending = beforeAt === undefined ? store.messages.getUninvokedLocalMessages(session.id)
            .filter(message => !isCompactionCommandContent(message.content)) : []
        const messages = new Map(response.messages.map(message => [message.id, message]))
        for (const {sessionId: _sessionId, ...message} of pending) messages.set(message.id, messages.get(message.id) ?? message)
        const reads = store.rooms.nativeMessageReads(c.get('namespace'), c.req.param('id'), c.req.param('memberId'), session.id,
            [...messages.values()].flatMap(message => message.localId ? [message.localId] : []))
        return c.json({...response, messages:[...messages.values()].map(message => {
            const content = message.content as {role?:string;meta?:Record<string,unknown>} | null
            if (content?.role !== 'user') return message
            const {nativeRoomRead: _untrusted, ...meta} = content.meta ?? {}
            const read = message.localId ? reads.get(message.localId) : undefined
            return {...message, content:{...content, meta:{...meta, ...(read ? {nativeRoomRead:read} : {})}}}
        })})
    })
    // Read-only repair channel for rows the client still shows as queued. Pages are keyed by
    // created_at and the pending set lists only rows that are STILL uninvoked, so a row that
    // leaves the queue is never revisited by polling; the live `messages-consumed` event is the
    // only other signal and can be lost (SSE gap past the replay buffer) or arrive before the
    // page that delivers the row. The answer is the Hub's recorded receipt, never a new write.
    app.post('/rooms/:id/native/agents/:memberId/messages/queued-state', bodyLimit({ maxSize: 64*1024 }), async c => {
        const { engine, session } = readableSession(c.get('namespace'), c.req.param('id'), c.get('userId'), c.req.param('memberId'))
        const parsed = QueuedStateRequestSchema.safeParse(await c.req.json().catch(() => null))
        if (!parsed.success) return c.json({ error:'Invalid body', issues:parsed.error.flatten() },400)
        const localIds = [...new Set(parsed.data.localIds)]
        if (localIds.length === 0) return c.json({ queuedLocalIds:[], indeterminateLocalIds:[], invokedLocalMessages:[] })
        c.header('Cache-Control', 'no-store')
        return c.json(engine.getQueuedState(session.id, localIds))
    })
    const uploads = '/rooms/:id/native/agents/:memberId/attachments'
    app.post(uploads, bodyLimit({ maxSize: Math.ceil(MAX_NATIVE_ATTACHMENT_BYTES / 3) * 4 + 4096 }), async c => {
        const input = z.object({
            expectedControlEpoch: z.number().int().nonnegative(),
            filename: z.string().min(1).max(200), mimeType: z.string().max(128), content: z.string()
        }).strict().parse(await c.req.json())
        const namespace = c.get('namespace'), roomId = c.req.param('id')
        const target = store.rooms.nativeOwnerSession(namespace, roomId, c.get('userId'), c.req.param('memberId'), input.expectedControlEpoch)
        const engine = getEngine()
        const session = engine?.getSessionByNamespace(target.member.sessionId!, namespace)
        if (!session?.active || !engine || !target.reservation.machineId)
            throw new RoomConflictError('Connect this Agent before attaching files')
        requireLocalMachine(engine, namespace, target.reservation.machineId)
        const bytes = Buffer.from(input.content, 'base64')
        if (bytes.toString('base64') !== input.content) throw new RoomValidationError('Invalid attachment encoding')
        const id = nativeAttachments(roomId, session.id).upload(input.filename, input.mimeType, bytes)
        return c.json({ success: true, path: id })
    })
    app.post(uploads + '/:uploadId/remove', body, async c => {
        const {expectedControlEpoch} = z.object({expectedControlEpoch:z.number().int().nonnegative()}).strict().parse(await c.req.json())
        const roomId = c.req.param('id')!
        const target = store.rooms.nativeOwnerSession(c.get('namespace'), roomId, c.get('userId'), c.req.param('memberId')!, expectedControlEpoch)
        nativeAttachments(roomId, target.member.sessionId!).removeDraft(c.req.param('uploadId')!)
        return c.json({ success: true })
    })
    app.get('/rooms/:id/native/agents/:memberId/file', async c => {
        const namespace = c.get('namespace'), userId = c.get('userId')
        const roomId = c.req.param('id'), memberId = c.req.param('memberId')
        const { engine, session, member } = readableSession(namespace, roomId, userId, memberId)
        const parsed = z.object({ path:z.string().min(1).max(4096) }).safeParse(c.req.query())
        if (!parsed.success) return c.json({ error:'Invalid file path' },400)
        c.header('Cache-Control', 'private, no-store')
        if (parsed.data.path.startsWith('attachment:'))
            return c.json(nativeAttachments(roomId, session.id).read(parsed.data.path.slice('attachment:'.length)))
        const workspace = session.metadata?.path
        if (!workspace) return c.json({ success:false, error:'Session path not available' })
        const path = parsed.data.path
        const checkConversation = () => {
            const current = readableSession(namespace, roomId, userId, memberId)
            if (current.session.id !== session.id || current.member.controlEpoch !== member.controlEpoch
                || current.session.metadata?.path !== workspace) throw new RoomConflictError('Agent binding changed; reopen this file')
        }
        const binding = () => {
            checkConversation()
            return store.rooms.nativeOwnerSession(namespace, roomId, userId, memberId, member.controlEpoch)
        }
        const options = getLocalFileOptions()
        try {
            return c.json(await readRoomWorkspaceFile(binding, engine, namespace, path, options))
        } catch (error) {
            if (!(error instanceof RoomNotFoundError) || isAbsolute(path)) throw error
        }
        const original = binding()
        const linked = await readNativeFileAlias(getDataDir(), { roomId, memberId, workspace }, path)
        const machineId = original.reservation.machineId!
        if (linked && !await hasLocalRunnerRegistration(machineId, options))
            throw new RoomConflictError('The registered local workspace is unavailable')
        const current = binding()
        if (current.credentialId !== original.credentialId ||
            current.reservation.nativeSessionKey !== original.reservation.nativeSessionKey ||
            !engine.getMachine(machineId)?.active || engine.getMachine(machineId)?.namespace !== namespace)
            throw new RoomConflictError('Agent binding changed; reopen this file')
        if (linked) return c.json(linked)
        return c.json({ success: false, error: 'The linked file was not found in this conversation’s workspace. Ask the Agent for its verified absolute path.' })
    })

    app.get('/rooms/:id/native/agents/:memberId/codex-models', async c => {
        const { engine, session, member } = readableSession(c.get('namespace'),c.req.param('id'),c.get('userId'),c.req.param('memberId'))
        if (!session.active) return c.json({ error:'Native session is disconnected' },409)
        if (session.metadata?.flavor !== 'codex') return c.json({ error:'Codex conversation required' },400)
        c.header('Cache-Control', 'no-store')
        const result = await engine.listCodexModelsForSession(session.id)
        const current = readableSession(c.get('namespace'),c.req.param('id'),c.get('userId'),c.req.param('memberId'))
        if (current.session.id !== session.id || current.member.controlEpoch !== member.controlEpoch) throw new RoomConflictError('Agent binding changed; refresh settings')
        return c.json(result)
    })
    app.get('/rooms/:id/native/agents/:memberId/pi-models', async c => {
        const namespace=c.get('namespace'),roomId=c.req.param('id'),memberId=c.req.param('memberId'),userId=c.get('userId')
        const {engine,session,member}=readableSession(namespace,roomId,userId,memberId)
        c.header('Cache-Control','no-store')
        if(member.provider!=='pi'||!session.active)throw new RoomConflictError('Connect this Pi Agent to load its models')
        const result=await engine.callPiRpc(session.id,RPC_METHODS.ListPiModels,{})
        const current=readableSession(namespace,roomId,userId,memberId)
        if(current.session.id!==session.id||current.member.controlEpoch!==member.controlEpoch)
            throw new RoomConflictError('Agent binding changed; refresh settings')
        return c.json(result)
    })
    app.get('/rooms/:id/native/agents/:memberId/claude-models', async c => {
        const { engine, session, member } = readableSession(c.get('namespace'),c.req.param('id'),c.get('userId'),c.req.param('memberId'))
        c.header('Cache-Control', 'no-store')
        if (session.metadata?.flavor !== 'claude' || !session.active) return c.json({success:false,error:'Model catalog unavailable for this running Agent.'})
        let result
        try { result = await engine.listClaudeModelsForSession(session.id) }
        catch { return c.json({success:false,error:'Model catalog unavailable for this running Agent.'}) }
        const current = readableSession(c.get('namespace'),c.req.param('id'),c.get('userId'),c.req.param('memberId'))
        if (current.session.id !== session.id || current.member.controlEpoch !== member.controlEpoch)
            throw new RoomConflictError('Agent binding changed; refresh settings')
        return c.json(result)
    })
    app.get('/rooms/:id/native/agents/:memberId/skills', async c => {
        const namespace = c.get('namespace'), roomId = c.req.param('id'), memberId = c.req.param('memberId'), userId = c.get('userId')
        const { engine, session, member } = readableSession(namespace, roomId, userId, memberId)
        c.header('Cache-Control', 'no-store')
        if (member.provider !== 'codex' && !(member.provider === 'system' && session.metadata?.flavor === 'codex')) return c.json({ success: false, error: 'This provider does not expose a native skill catalog' })
        if (!session.active) return c.json({ success: false, error: 'Connect or resume this Agent to load its skills' })
        let catalog
        try { catalog = await engine.listSkills(session.id, 'codex') }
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
        const current=(await verifyRoomWorkspace(c.req.query('path')||machine.metadata?.homeDir||room.directory)).canonical
        requireLocalMachine(engine,c.get('namespace'),machineId!)
        const listing=await engine.listMachineDirectory(machineId!,current,false)
        if(!listing.success)throw new RoomConflictError(listing.error||'Cannot browse Room workspace')
        return c.json({path:current,directories:(listing.entries??[]).filter(entry=>entry.type==='directory').map(entry=>entry.name)})
    })
    app.get('/rooms/:id/native/agents/:memberId/pi-connection', c => {
        requireOwner(c.get('namespace'),c.req.param('id'),c.get('userId'))
        c.header('Cache-Control','no-store')
        const connection=store.rooms.native.piConnectionStatus(c.get('namespace'),c.req.param('id'),c.req.param('memberId'))
        if(!connection)throw new RoomNotFoundError('Pi Agent not found')
        return c.json(connection)
    })
    app.post('/rooms/:id/native/agents/:memberId/pi-connection',body,async c=>{
        const namespace=c.get('namespace'),roomId=c.req.param('id'),memberId=c.req.param('memberId'),userId=c.get('userId')
        const {expectedControlEpoch,...request}=PiConnectionPublicSchema.extend({apiKey:z.string().max(8192).optional(),expectedControlEpoch:z.number().int().nonnegative()}).strict().parse(await c.req.json())
        const snapshot=requireOwner(namespace,roomId,userId)
        const member=snapshot.members.find(m=>m.id===memberId&&m.provider==='pi'&&m.state!=='removed')
        if(!member||member.state!=='offline'||member.controlEpoch!==expectedControlEpoch||
            store.rooms.native.listReservations(namespace,roomId).some(r=>r.memberId===memberId&&['reserved','starting','unknown_attempt'].includes(r.state)))
            throw new RoomConflictError('Stop this Agent before changing its connection')
        const previous=store.rooms.native.getPiConnection(namespace,roomId,memberId)
        if(!previous)throw new RoomNotFoundError('Pi connection not found')
        store.rooms.native.savePiConnection(namespace,roomId,userId,memberId,{...request,apiKey:request.apiKey??previous.apiKey})
        return c.json(store.rooms.native.piConnectionStatus(namespace,roomId,memberId))
    })
    app.get('/rooms/:id/native/agents/:memberId/session-name', async c => {
        const namespace=c.get('namespace'), roomId=c.req.param('id'), memberId=c.req.param('memberId'), userId=c.get('userId')
        const {engine,session,member}=readableSession(namespace,roomId,userId,memberId)
        c.header('Cache-Control','no-store')
        if(member.provider==='pi')return c.json({title:session.metadata?.name??null,source:'provider-session-metadata',nativeSessionId:session.metadata?.piSessionId})
        const r=store.rooms.native.listReservations(namespace,roomId).find(r=>r.memberId===memberId&&r.hapiSessionId===session.id)
        if(!r?.nativeSessionKey||!r.providerStoreFingerprint||!r.machineId) throw new RoomConflictError('Native session identity unavailable')
        const machine=engine.getMachine(r.machineId)
        if(!machine?.active||machine.namespace!==namespace) throw new RoomConflictError('Local Agent service is disconnected')
        requireLocalMachine(engine,namespace,r.machineId)
        const result=await engine.listNativeRoomSessions({namespace,machineId:r.machineId,provider:r.provider as 'claude'|'codex'|'agy',
            workspace:r.workspace,nativeSessionId:r.nativeSessionKey,offset:0})
        const named=result.sessions.find(s=>s.nativeSessionId===r.nativeSessionKey&&s.provider===r.provider&&
            s.providerStoreFingerprint===r.providerStoreFingerprint&&s.workspace===r.workspace)
        if(!named) throw new RoomConflictError('Exact native session name is unavailable')
        const current=readableSession(namespace,roomId,userId,memberId)
        const reservation=store.rooms.native.listReservations(namespace,roomId).find(s=>s.memberId===memberId&&s.hapiSessionId===session.id)
        if(current.session.id!==session.id||current.member.controlEpoch!==member.controlEpoch||
            reservation?.nativeSessionKey!==r.nativeSessionKey||reservation.providerStoreFingerprint!==r.providerStoreFingerprint)
            throw new RoomConflictError('Agent binding changed; refresh settings')
        return c.json({title:named.title===r.nativeSessionKey?null:named.title,source:'provider-session-metadata',nativeSessionId:r.nativeSessionKey})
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
            permissionMode:z.enum(['default','acceptEdits','auto','bypassPermissions','plan','read-only','safe-yolo','yolo','request-review','always-proceed']).optional(),
            model:z.string().trim().min(1).max(256).nullable().optional(),
            modelReasoningEffort:z.string().max(64).nullable().optional(),
            effort:z.string().max(64).nullable().optional(),
            serviceTier:z.string().max(64).nullable().optional(),
            collaborationMode:z.enum(['default','plan']).optional()
        }).strict().refine(value=>Object.keys(value).length>1,'Choose a setting').parse(await c.req.json())
        const {expectedControlEpoch,...config}=input
        const target=store.rooms.nativeOwnerSession(c.get('namespace'),c.req.param('id'),c.get('userId'),c.req.param('memberId'),expectedControlEpoch)
        if(config.permissionMode&&!isPermissionModeAllowedForFlavor(config.permissionMode,target.reservation.provider))
            throw new RoomConflictError('This provider does not support that permission mode')
        const engine=getEngine(),r=target.reservation,session=engine?.getSessionByNamespace(r.hapiSessionId!,c.get('namespace'))
        if(!engine||!session?.active)throw new RoomConflictError('Connect or resume this Agent before changing settings')
        await engine.inspectNativeRoomEnrollment({binding:{namespace:c.get('namespace'),roomId:r.roomId,
            commandId:r.commandId,memberId:r.memberId,launchNonce:r.launchNonce,provider:r.provider,workspace:r.workspace,
            machineId:r.machineId!,runnerGeneration:r.runnerGeneration!,...(r.resume?{resume:r.resume}:{})},
            hapiSessionId:r.hapiSessionId!,nativeSessionKey:r.nativeSessionKey!,providerStoreFingerprint:r.providerStoreFingerprint!,credentialId:target.credentialId})
        store.rooms.nativeOwnerSession(c.get('namespace'),r.roomId,c.get('userId'),r.memberId,expectedControlEpoch)
        if (target.reservation.provider === 'codex' && session.metadata?.capabilities?.concurrentClients && config.permissionMode === 'safe-yolo')
            throw new RoomConflictError('This native Codex session supports Manual, Read only, or Auto')
        if (target.reservation.provider === 'codex' && config.model === null) {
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
        const input=z.object({expectedControlEpoch:z.number().int().nonnegative(),held:z.boolean(),expectedControlUpdatedAt:z.number().int().positive().optional()}).strict().parse(await c.req.json())
        const result=store.rooms.setNativeOwnerControl(c.get('namespace'),c.req.param('id'),c.get('userId'),c.req.param('memberId'),input.expectedControlEpoch,input.held,input.expectedControlUpdatedAt)
        // A held-only queue has no eligible timer. Release must wake pending
        // delivery explicitly; the pump still fences accepted/uncertain rows.
        if(!result.held&&!result.stale)wakeDeliveries?.()
        return c.json(result)
    })
    app.post('/rooms/:id/native/agents/:memberId/input',body,async c=> {
        const input = z.object({
            commandId: z.string().uuid(), expectedControlEpoch: z.number().int().nonnegative(),
            text: z.string().max(20000).refine(text => !text.includes('\0')), attachmentIds: z.array(nativeAttachmentId).max(10).default([])
        }).strict().parse(await c.req.json())
        if (!input.text.trim() && input.attachmentIds.length === 0) throw new RoomValidationError('Enter a message or attach a file')
        if (new Set(input.attachmentIds).size !== input.attachmentIds.length) throw new RoomValidationError('Duplicate attachment')
        if (input.attachmentIds.length && /^\s*\//.test(input.text)) throw new RoomValidationError('Send files separately from slash commands')
        const target=store.rooms.nativeOwnerSession(c.get('namespace'),c.req.param('id'),c.get('userId'),c.req.param('memberId'),input.expectedControlEpoch)
        if(/^\s*\/(clear|fork|new|resume|exit|quit)(\s|$)/i.test(input.text))throw new RoomConflictError('Use the member lifecycle controls; conversation identity cannot change from this input')
        const engine=getEngine(),r=target.reservation
        const session=engine?.getSessionByNamespace(r.hapiSessionId!,c.get('namespace'))
        if(!engine||!session?.active)throw new RoomConflictError('Native session is disconnected')
        const workingBeforeSend=session.thinking
        const ack=await engine.inspectNativeRoomEnrollment({binding:{namespace:c.get('namespace'),roomId:r.roomId,commandId:r.commandId,memberId:r.memberId,launchNonce:r.launchNonce,provider:r.provider,workspace:r.workspace,machineId:r.machineId!,runnerGeneration:r.runnerGeneration!,...(r.resume?{resume:r.resume}:{})},hapiSessionId:r.hapiSessionId!,nativeSessionKey:r.nativeSessionKey!,providerStoreFingerprint:r.providerStoreFingerprint!,credentialId:target.credentialId})
        if(ack.hapiSessionId!==r.hapiSessionId||ack.credentialId!==target.credentialId||ack.runnerGeneration!==r.runnerGeneration)
            throw new RoomConflictError('Native session identity changed; inspect before retrying')
        const fresh=store.rooms.nativeOwnerSession(c.get('namespace'),r.roomId,c.get('userId'),r.memberId,input.expectedControlEpoch)
        if(fresh.member.automationHeld!==target.member.automationHeld||fresh.credentialId!==target.credentialId)throw new RoomConflictError('Room input setting changed; inspect before retrying')
        if (input.attachmentIds.length) {
            if (!r.machineId) throw new RoomConflictError('Agent Runner is unavailable')
            requireLocalMachine(engine, c.get('namespace'), r.machineId)
        }
        const attachments = input.attachmentIds.length
            ? nativeAttachments(r.roomId, r.hapiSessionId!).admit(input.attachmentIds)
                .map(attachment => ({ ...attachment, nativeRoomAttachment: true as const }))
            : undefined
        const identity = attachments ? '\0' + JSON.stringify([input.text, input.attachmentIds]) : input.text
        const reserved=store.rooms.native.reserveOwnerInput(r.roomId,input.commandId,r.memberId,input.expectedControlEpoch,identity)
        if(!reserved.inserted)return c.json(reserved)
        const compact = input.text.trim() === '/compact'
        const work = compact ? continuationInput(session) : null
        await engine.sendMessage(r.hapiSessionId!,{text:input.text,attachments,localId:input.commandId,sentFrom:'webapp',deliveryMode:'queue',nativeRoomCredentialId:target.credentialId,
            ...(compact ? {nativeRoomMaintenance:'manual-compact' as const, ...(work ? {resumeTodoVersion:work.version} : {})} : {})})
        store.rooms.native.acceptOwnerInput(r.roomId,input.commandId)
        // Persist once, then steer only this new ordinary private input. An
        // uncertain steer must never turn an accepted write into a resend.
        if(r.provider==='codex'&&workingBeforeSend&&!/^\s*\//.test(input.text)) {
            try {
                const owner=store.rooms.nativeOwnerSession(c.get('namespace'),r.roomId,c.get('userId'),r.memberId,input.expectedControlEpoch)
                const current=engine.getSessionByNamespace(r.hapiSessionId!,c.get('namespace'))
                if(owner.credentialId===target.credentialId&&owner.member.automationHeld===fresh.member.automationHeld&&
                    current?.active&&current.thinking&&current.metadata?.nativeRoomCompaction?.state!=='running'&&!Object.keys(current.agentState?.requests??{}).length&&
                    !engine.hasUninvokedMessages?.(r.hapiSessionId!,true))
                    await engine.steerQueuedMessage(r.hapiSessionId!,input.commandId)
            } catch { /* Native queue owns fallback/uncertainty, not a second body write. */ }
        }
        return c.json({state:'accepted',meaning:'Queued to the exact native session, not proof of task completion'})
    })
    app.post('/rooms/:id/native/saved-sessions', body, async c => {
        const request = RoomNativeSavedQuerySchema.parse({ ...await c.req.json(), namespace:c.get('namespace') })
        const room = requireOwner(request.namespace,c.req.param('id'),c.get('userId')).room
        const workspace = (await verifyRoomWorkspace(request.workspace)).canonical
        const engine = getEngine()
        const machine = engine?.getMachine(request.machineId)
        if (!engine || !machine?.active || machine.namespace !== request.namespace || !machine.metadata?.capabilities?.includes('launch-native-room-task'))
            throw new RoomConflictError('Active same-namespace Runner required')
        requireLocalMachine(engine,request.namespace,request.machineId)
        const result = await engine.listNativeRoomSessions({ ...request, workspace })
        return c.json({...result,sessions:result.sessions.map(session=>({...session,
            unavailable:session.usage==='in_use'||store.rooms.native.savedSessionUnavailable(request.machineId,request.provider,
                session.nativeSessionId,session.providerStoreFingerprint) || nativeSessionInUse(engine,request.machineId,request.provider,session.nativeSessionId,session.providerStoreFingerprint)
        }))})
    })
    app.post('/rooms/:id/native/agents', body, async c => {
        const raw=await c.req.json()
        if(raw.resume&&raw.confirmPreviousProcessEnded!==true)throw new RoomConflictError('Explicit confirmation that the previous process has ended is required to adopt a saved session')
        const {confirmPreviousProcessEnded,piConnection:piRaw,modelApiId,...payload}=raw
        const piConnection=payload.provider==='pi'?resolvePiConnection(store,c.get('namespace'),c.get('userId'),piRaw,modelApiId):null
        if(payload.provider==='pi'&&payload.resume)throw new RoomConflictError('Create a new Pi conversation; external Pi adoption is not supported')
        const request = RoomPermanentAgentRequestSchema.parse(payload)
        if(request.role==='manager')throw new RoomConflictError('The Manager is created with the Room; use exact resume for an existing Manager')
        const room=requireOwner(c.get('namespace'),c.req.param('id'),c.get('userId')).room
        const verifiedWorkspace=await verifyRoomWorkspace(request.workspace)
        const workspace=verifiedWorkspace.canonical
        const engine = getEngine()
        const machine = engine?.getMachine(request.machineId)
        if (!engine || !machine?.active || machine.namespace !== c.get('namespace') || !machine.metadata?.capabilities?.includes('launch-native-room-task'))
            throw new RoomConflictError('Active same-namespace Runner required')
        requireLocalMachine(engine,c.get('namespace'),request.machineId)
        if(request.provider==='pi')await requirePiRuntime(engine,request.machineId)
        if(request.resume&&!store.rooms.native.getReservation(c.get('namespace'),room.id,request.commandId)&&
            nativeSessionInUse(engine,request.machineId,request.provider,request.resume.nativeSessionId,request.resume.providerStoreFingerprint))
            throw new RoomConflictError('This conversation is already running; open its existing Agent instead')
        if(request.resume&&!store.rooms.native.getReservation(c.get('namespace'),room.id,request.commandId))
            await assertNativeSessionUnused(engine,c.get('namespace'),request.machineId,request.provider,workspace,request.resume)
        const { reservation, inserted } = store.rooms.native.reservePermanentAgent(c.get('namespace'),c.req.param('id'),c.get('userId'),request,verifiedWorkspace)
        if (!inserted) return c.json({ reservation, inspectionRequired:reservation.state !== 'active' })
        if(piConnection)store.rooms.native.savePiConnection(c.get('namespace'),room.id,c.get('userId'),reservation.memberId,piConnection)
        await launchReservedNativeTaskThroughRpc(store.rooms.native,c.get('namespace'),c.req.param('id'),request.commandId,request.machineId,engine)
        const member = await enrollReservedNativeTaskThroughRpc(store.rooms,c.get('namespace'),c.req.param('id'),request.commandId,engine)
        return c.json({ member },201)
    })
    app.post('/rooms/:id/native/task-agents', body, async c => {
        const raw=await c.req.json()
        if(raw.resume&&raw.confirmPreviousProcessEnded!==true)throw new RoomConflictError('Explicit confirmation that the previous process has ended is required to adopt a saved session')
        const {confirmPreviousProcessEnded,piConnection:piRaw,modelApiId,...payload}=raw
        const piConnection=payload.provider==='pi'?resolvePiConnection(store,c.get('namespace'),c.get('userId'),piRaw,modelApiId):null
        if(payload.provider==='pi'&&payload.resume)throw new RoomConflictError('Create a new Pi conversation; external Pi adoption is not supported')
        const request=RoomOwnerTaskAgentRequestSchema.parse(payload)
        const engine=getEngine(),machine=engine?.getMachine(request.machineId)
        if(!engine||!machine?.active||machine.namespace!==c.get('namespace')||
            !machine.metadata?.capabilities?.includes('launch-native-room-task'))
            throw new RoomConflictError('Active same-namespace native Runner required')
        const room=requireOwner(c.get('namespace'),c.req.param('id'),c.get('userId')).room
        const verifiedWorkspace=await verifyRoomWorkspace(request.workspace)
        const workspace=verifiedWorkspace.canonical
        requireLocalMachine(engine,c.get('namespace'),request.machineId)
        if(request.provider==='pi')await requirePiRuntime(engine,request.machineId)
        if(request.resume&&!store.rooms.native.getReservation(c.get('namespace'),room.id,request.commandId)&&
            nativeSessionInUse(engine,request.machineId,request.provider,request.resume.nativeSessionId,request.resume.providerStoreFingerprint))
            throw new RoomConflictError('This conversation is already running; open its existing Agent instead')
        if(request.resume&&!store.rooms.native.getReservation(c.get('namespace'),room.id,request.commandId))
            await assertNativeSessionUnused(engine,c.get('namespace'),request.machineId,request.provider,workspace,request.resume)
        const {reservation,inserted}=store.rooms.native.reserveOwnerTaskAgent(c.get('namespace'),room.id,c.get('userId'),request,verifiedWorkspace)
        if(!inserted)return c.json({reservation,inspectionRequired:reservation.state!=='active'})
        if(piConnection)store.rooms.native.savePiConnection(c.get('namespace'),room.id,c.get('userId'),reservation.memberId,piConnection)
        await launchReservedNativeTaskThroughRpc(store.rooms.native,c.get('namespace'),room.id,request.commandId,machine.id,engine)
        return c.json({member:await enrollReservedNativeTaskThroughRpc(store.rooms,c.get('namespace'),room.id,request.commandId,engine)},201)
    })
    app.post('/rooms/:id/native/agents/:memberId/turn/abort',body,async c=>{
        const boundary=z.object({expectedControlEpoch:z.number().int().nonnegative(),expectedThinkingAt:z.number().nonnegative()})
        const input=z.union([boundary.strict(),boundary.extend({
            recoverQueuedLocalIds:z.array(z.string().uuid()).min(1).max(20)
        }).strict()]).parse(await c.req.json())
        const target=store.rooms.nativeOwnerSession(c.get('namespace'),c.req.param('id'),c.get('userId'),c.req.param('memberId'),input.expectedControlEpoch)
        const engine=getEngine(),session=engine?.getSessionByNamespace(target.reservation.hapiSessionId!,c.get('namespace'))
        const recovery='recoverQueuedLocalIds' in input
        const matchesBoundary=(s:NonNullable<typeof session>)=>recovery
            ? target.reservation.provider==='claude' && s.metadata?.nativeRoomStreamingInputVersion===1 &&
                s.active && s.thinking===false && s.activeTurnStartedAt===null && input.expectedThinkingAt>0 &&
                s.thinkingAt>=input.expectedThinkingAt && !(s.backgroundTaskCount ?? 0) && !Object.keys(s.agentState?.requests ?? {}).length
            : isObservedNativeTurnCurrent(s,input.expectedThinkingAt)
        if(!engine||!session||session.id!==target.reservation.hapiSessionId||!matchesBoundary(session))
            throw new RoomConflictError('The native turn changed; inspect the current conversation')
        const observedTurnStartedAt=session.activeTurnStartedAt
        const ack=await engine.inspectNativeRoomEnrollment({binding:{namespace:c.get('namespace'),roomId:target.reservation.roomId,
            commandId:target.reservation.commandId,memberId:target.reservation.memberId,launchNonce:target.reservation.launchNonce,
            provider:target.reservation.provider,workspace:target.reservation.workspace,machineId:target.reservation.machineId!,
            runnerGeneration:target.reservation.runnerGeneration!,...(target.reservation.resume?{resume:target.reservation.resume}:{})},
            hapiSessionId:target.reservation.hapiSessionId!,nativeSessionKey:target.reservation.nativeSessionKey!,
            providerStoreFingerprint:target.reservation.providerStoreFingerprint!,credentialId:target.credentialId})
        const fresh=store.rooms.nativeOwnerSession(c.get('namespace'),c.req.param('id'),c.get('userId'),c.req.param('memberId'),input.expectedControlEpoch)
        const current=engine.getSessionByNamespace(target.reservation.hapiSessionId!,c.get('namespace'))
        if(fresh.member.automationHeld!==target.member.automationHeld||!current||current.id!==session.id||
            current.activeTurnStartedAt!==observedTurnStartedAt||!matchesBoundary(current))
            throw new RoomConflictError('The native turn or control changed; inspect the current conversation')
        if(recovery) {
            if(ack.hapiSessionId!==session.id || ack.credentialId!==fresh.credentialId ||
                ack.runnerGeneration!==target.reservation.runnerGeneration || fresh.member.automationHeld)
                throw new RoomConflictError('The native queue binding changed')
            const rows=store.messages.getUninvokedLocalMessages(session.id)
            const queued=new Set(rows.filter(row=>row.scheduledAt===null && !row.deliveryState &&
                row.content && typeof row.content==='object' && 'meta' in row.content &&
                (row.content.meta as {nativeRoomCredentialId?:string}|undefined)?.nativeRoomCredentialId===fresh.credentialId
            ).map(row=>row.localId))
            if(rows.some(row=>row.deliveryState==='indeterminate') || !input.recoverQueuedLocalIds.every(id=>queued.has(id)))
                throw new RoomConflictError('Queued inputs changed or Claude is accepting another input')
        }
        const continuation = recovery ? null : continuationInput(current)
        if (continuation) store.rooms.native.reserveOwnerInput(target.reservation.roomId, continuation.id,
            target.member.id, target.member.controlEpoch, continuation.text)
        try { await engine.abortSession(session.id) }
        catch { throw new RoomConflictError('Native interrupt was not confirmed; inspect the current turn before retrying') }
        if(recovery) return c.json({state:'requested',meaning:'Claude input transport was asked to reopen in the existing Agent process'})
        return c.json({state:'requested',meaning:'The exact native turn was asked to stop; wait for provider confirmation'})
    })
    app.post('/rooms/:id/native/agents/:memberId/requests/:requestId/answer',body,async c=>{
        const input=z.object({expectedControlEpoch:z.number().int().nonnegative(),decision:z.enum(['approved','denied','abort']),
            answers:z.union([z.record(z.string(),z.array(z.string())),
                z.record(z.string(),z.object({answers:z.array(z.string())}))]).optional()}).strict().parse(await c.req.json())
        const target=store.rooms.nativeOwnerSession(c.get('namespace'),c.req.param('id'),c.get('userId'),c.req.param('memberId'),input.expectedControlEpoch)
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
        if(fresh.member.automationHeld!==target.member.automationHeld)throw new RoomConflictError('Room input setting changed; inspect before answering')
        if(!engine.getSessionByNamespace(session.id,c.get('namespace'))?.agentState?.requests?.[c.req.param('requestId')])
            throw new RoomConflictError('The exact native request is no longer pending')
        if(input.decision==='approved')await engine.approvePermission(session.id,c.req.param('requestId'),undefined,undefined,'approved',input.answers)
        else await engine.denyPermission(session.id,c.req.param('requestId'),input.decision)
        return c.json({state:'submitted',meaning:'Request answer sent to the exact native session'})
    })
    app.post('/rooms/:id/native/launches/:commandId/inspect', body, async c => {
        const engine = getEngine()
        if (!engine) throw new RoomConflictError('Runner transport unavailable')
        const reservation = await inspectReservedNativeTaskThroughRpc(store.rooms.native,c.get('namespace'),c.req.param('id'),c.req.param('commandId'),engine)
        // Inspect alone never sends input or issues a replacement launch.
        return c.json({ reservation, result:reservation.state==='failed'?'failed':reservation.state==='active'?'connected':'unconfirmed' })
    })
    app.get('/rooms/:id/native/launches/:commandId/setup', c => {
        const r=store.rooms.native.initialSetup(c.get('namespace'),c.req.param('id'),c.get('userId'),c.req.param('commandId'))
        if(!store.rooms.native.setupVisible(r.roomId,r.commandId))throw new RoomNotFoundError('Agent setup not found')
        return c.json({reservation:r,piConnection:r.provider==='pi'?store.rooms.native.piConnectionStatus(c.get('namespace'),r.roomId,r.memberId):null})
    })
    const cleanInitialSetup=async(namespace:string,roomId:string,commandId:string,engine:SyncEngine)=>{
        const r=store.rooms.native.getReservation(namespace,roomId,commandId)
        if(!r?.dispatchMachineId||r.resume||r.nativeSessionKey||r.hapiSessionId)throw new RoomConflictError('Only an unconnected Agent setup can be changed')
        const result=await engine.inspectNativeRoomTask({namespace,roomId,commandId,memberId:r.memberId,launchNonce:r.launchNonce,
            provider:r.provider,workspace:r.workspace,machineId:r.dispatchMachineId,discardSetup:true})
        if(result.state!=='initial_failed')throw new RoomConflictError('The previous startup has not been confirmed stopped')
        return store.rooms.native.settleInitialFailure(namespace,result.proof)
    }
    app.post('/rooms/:id/native/launches/:commandId/delete',body,async c=>{
        const namespace=c.get('namespace'),roomId=c.req.param('id'),commandId=c.req.param('commandId'),owner=c.get('userId')
        return c.json(await deleteInitialAgentSetup(store.rooms.native,getEngine(),namespace,roomId,owner,commandId))
    })
    app.post('/rooms/:id/native/launches/:commandId/retry',body,async c=>{
        const namespace=c.get('namespace'),roomId=c.req.param('id'),commandId=c.req.param('commandId'),owner=c.get('userId')
        const previous=store.rooms.native.initialSetup(namespace,roomId,owner,commandId)
        const existing=store.rooms.native.setupRetry(namespace,roomId,commandId)
        if(existing){
            const member=existing.state==='active'?store.rooms.getSnapshot(namespace,roomId).members.find(m=>m.id===existing.memberId):undefined
            return c.json(member?{member}:{reservation:existing,inspectionRequired:true})
        }
        if(!store.rooms.native.setupVisible(roomId,commandId))throw new RoomNotFoundError('Agent setup not found')
        const {piConnection:piRaw,modelApiId,...payload}=await c.req.json()
        const request=RoomPermanentAgentRequestSchema.parse(payload)
        if(request.resume||request.provider!==previous.provider||request.role!==previous.agentRole)throw new RoomConflictError('Agent setup provider changed')
        let connection=null
        if(request.provider==='pi'){
            const old=store.rooms.native.getPiConnection(namespace,roomId,previous.memberId)
            const raw=z.record(z.string(),z.unknown()).parse(piRaw)
            connection=resolvePiConnection(store,namespace,owner,modelApiId?raw:{...raw,apiKey:raw.apiKey??(old&&raw.baseUrl===old.baseUrl?old.apiKey:'')},modelApiId)
        }
        const engine=getEngine();if(!engine)throw new RoomConflictError('Local Agent service is disconnected')
        requireLocalMachine(engine,namespace,request.machineId)
        if(request.provider==='pi')await requirePiRuntime(engine,request.machineId)
        const verified=await verifyRoomWorkspace(request.workspace)
        await cleanInitialSetup(namespace,roomId,commandId,engine)
        const result=store.rooms.native.retryInitialSetup(namespace,roomId,owner,commandId,request,connection,verified)
        if(!result.inserted)return c.json({reservation:result.reservation,inspectionRequired:true})
        await launchReservedNativeTaskThroughRpc(store.rooms.native,namespace,roomId,request.commandId,request.machineId,engine)
        return c.json({member:await enrollReservedNativeTaskThroughRpc(store.rooms,namespace,roomId,request.commandId,engine)},201)
    })
    app.post('/rooms/:id/native/launches/:commandId/enroll', body, async c => {
        const engine = getEngine()
        if (!engine) throw new RoomConflictError('Runner transport unavailable')
        return c.json({ member:await enrollReservedNativeTaskThroughRpc(store.rooms,c.get('namespace'),c.req.param('id'),c.req.param('commandId'),engine,{recoverMissingCredential:true}) })
    })
    app.post('/rooms/:id/native/agents/:memberId/resume', body, async c => {
        const input=z.object({commandId:z.string().uuid(),expectedControlEpoch:z.number().int().nonnegative()}).strict().parse(await c.req.json())
        const engine=getEngine()
        if(!engine)throw new RoomConflictError('Native Runner unavailable')
        const member=requireOwner(c.get('namespace'),c.req.param('id'),c.get('userId')).members.find(m=>m.id===c.req.param('memberId'))
        if(member?.provider==='pi')await requirePiRuntime(engine,member.machineId!)
        // The same coordinator the Manager's room_agent resume uses (T-190): an earlier unknown attempt is inspected first.
        const outcome=await resumeNativeAgent(store.rooms,engine,{namespace:c.get('namespace'),roomId:c.req.param('id'),ownerUserId:c.get('userId'),
            memberId:c.req.param('memberId'),commandId:input.commandId,expectedControlEpoch:input.expectedControlEpoch})
        return c.json({member:outcome.member})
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
        const input = z.object({commandId:z.string().uuid(),expectedControlEpoch:z.number().int().nonnegative(),
            action:z.enum(['stop','remove','archive']),requireDisconnected:z.literal(true).optional()}).strict().parse(await c.req.json())
        const engine = getEngine()
        const namespace = c.get('namespace'), roomId = c.req.param('id'), userId = c.get('userId'), memberId = c.req.param('memberId')
        const requireDisconnected = () => {
            if (!input.requireDisconnected) return
            const member = requireOwner(namespace, roomId, userId).members.find(m => m.id === memberId)
            if (input.action !== 'stop' || !member?.sessionId || !engine)
                throw new RoomConflictError('Agent recovery is unavailable')
            if (engine.getSessionByNamespace(member.sessionId, namespace)?.active)
                throw new RoomConflictError('The Agent reconnected. Its session is already online.')
        }
        const result = await stopNativeMember(store.rooms.native, engine, namespace, roomId, userId, memberId, input, requireDisconnected)
        return c.json(result,result.state==='stopped'?200:202)
    })
    app.post('/rooms/:id/native/agents/:memberId/restore', body, async c => {
        const input=z.object({commandId:z.string().uuid(),expectedControlEpoch:z.number().int().nonnegative(),expectedArchivedAt:z.number().int().positive()}).strict().parse(await c.req.json())
        return c.json(store.rooms.native.restoreArchivedAgent(c.get('namespace'),c.req.param('id'),c.get('userId'),c.req.param('memberId'),input.commandId,input.expectedControlEpoch,input.expectedArchivedAt))
    })
    app.post('/rooms/:id/native/agents/:memberId/archive', body, async c => {
        const input=z.object({commandId:z.string().uuid(),expectedControlEpoch:z.number().int().nonnegative()}).strict().parse(await c.req.json())
        const namespace=c.get('namespace'),roomId=c.req.param('id'),owner=c.get('userId'),memberId=c.req.param('memberId')
        const member=store.rooms.getSnapshot(namespace,roomId).members.find(m=>m.id===memberId)
        if(member?.state==='offline'&&!store.rooms.native.memberOperation(namespace,roomId,input.commandId)){
            await settleMemberAttempts(store.rooms.native,namespace,roomId,memberId,getEngine())
            return c.json(store.rooms.native.archiveStoppedAgent(namespace,roomId,owner,memberId,input.commandId,input.expectedControlEpoch))
        }
        const result=await stopNativeMember(store.rooms.native,getEngine(),namespace,roomId,owner,memberId,{...input,action:'archive'})
        return c.json(result,result.state==='stopped'?200:202)
    })
    app.post('/rooms/:id/native/agents/:memberId/archive-stopped', body, async c => {
        const input=z.object({commandId:z.string().uuid(),expectedControlEpoch:z.number().int().nonnegative()}).strict().parse(await c.req.json())
        await settleMemberAttempts(store.rooms.native,c.get('namespace'),c.req.param('id'),c.req.param('memberId'),getEngine())
        return c.json(store.rooms.native.archiveStoppedAgent(c.get('namespace'),c.req.param('id'),c.get('userId'),c.req.param('memberId'),input.commandId,input.expectedControlEpoch))
    })
    app.post('/rooms/:id/native/agents/:memberId/remove-stopped', body, async c => {
        const input=z.object({commandId:z.string().uuid(),expectedControlEpoch:z.number().int().nonnegative()}).strict().parse(await c.req.json())
        await settleMemberAttempts(store.rooms.native,c.get('namespace'),c.req.param('id'),c.req.param('memberId'),getEngine())
        return c.json(store.rooms.native.removeStoppedAgent(c.get('namespace'),c.req.param('id'),c.get('userId'),c.req.param('memberId'),input.commandId,input.expectedControlEpoch))
    })
    app.put('/rooms/:id/native/delegation', body, async c => {
        const input = z.object({ revision:z.number().int().nonnegative(), policy:RoomTaskDelegationPolicySchema }).strict().parse(await c.req.json())
        return c.json(store.rooms.native.setDelegationPolicy(c.get('namespace'),c.req.param('id'),c.get('userId'),input.revision,input.policy))
    })
    app.put('/rooms/:id/native/agents/:memberId/lifecycle', body, async c => {
        const input = z.object({
            lifecycle: z.enum(['permanent', 'task']),
            expectedControlEpoch: z.number().int().nonnegative(),
            expectedRosterVersion: z.number().int().nonnegative()
        }).strict().parse(await c.req.json())
        return c.json(store.rooms.native.setAgentLifecycle(c.get('namespace'), c.req.param('id'),
            c.get('userId'), c.req.param('memberId'), input))
    })
    app.put('/rooms/:id/native/agents/:memberId/context', body, async c => {
        const input = z.object({ revision:z.number().int().positive(), policy:RoomContextPolicySchema }).strict().parse(await c.req.json())
        return c.json(store.rooms.native.setAgentContextPolicy(c.get('namespace'),c.req.param('id'),c.get('userId'),c.req.param('memberId'),input.revision,input.policy))
    })
    return app
}
