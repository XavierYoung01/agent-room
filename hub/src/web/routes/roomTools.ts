import { managerAgentAction } from '../../rooms/managerAgentAction'
import { providerResourceStatus } from '../../rooms/providerResource'
import { verifyRoomWorkspace } from '../../rooms/workspace'
import { AgentLifecycleActionSchema, parseAgentLifecycleCommand } from '../../rooms/agentLifecycle'
import { roomMentionHandles, roomMemberHandle, roomMemberHandles } from '../../rooms/mentions'
import type { SyncEngine } from '../../sync/syncEngine'
import { RoomTaskAgentRequestSchema } from '@hapi/protocol/roomAgentPolicy'
import { launchReservedNativeTaskThroughRpc, enrollReservedNativeTaskThroughRpc } from '../../rooms/nativeTaskLaunch'
import {
    appliedConfigOf, configReport, latestCodexSol, loadClaudeCatalog, loadCodexCatalog, resolveRequestedAgentConfig,
    ROOM_CREATION_DEFAULTS_DESCRIPTION, type RequestedAgentConfig, type RoomCatalogSources, type RoomCreatableProvider
} from '../../rooms/roomModelCatalog'
import { Hono } from 'hono'
import { z } from 'zod'
import { RoomEventPageQuerySchema, RoomReminderEventSchema, RoomWorkerPostSchema, type RoomAgentInventoryItem } from '@hapi/protocol/rooms'
import type { Store } from '../../store'
import { RoomAuthorizationError, RoomConflictError, RoomNotFoundError, RoomValidationError } from '../../store'
import type { SSEManager } from '../../sse/sseManager'
import type { WebAppEnv } from '../middleware/auth'
import { requireVisibleRecipientMentions, roomMentionedMembers } from '../../rooms/mentions'
import { roomMemberStatuses, nativeRoomMemberStatuses } from '../../rooms/status'
import type { CodexNativeRoomChannel } from '../../rooms/codexNative'
import { readVerifiedRoomImage } from '../../rooms/roomImages'
import { parseProcessingCommand } from '../../rooms/processingCommand'
import { parseSupervisionCommand } from '../../rooms/supervisionCommand'
import { createHash } from 'node:crypto'
import { roomToolDefinitions, roomToolRequest, type RemoteRoomToolName } from '@hapi/protocol/roomToolCatalog'

function token(header: string | undefined): string | null {
    return header?.startsWith('Bearer room_') ? header.slice('Bearer '.length) : null
}

export function createRoomToolRoutes(store: Store, getSseManager: () => SSEManager | null, artifactRoot: string, wakeManager?: (namespace: string, roomId: string) => void, wakeDeliveries?: () => void, getInventory: () => Promise<RoomAgentInventoryItem[]> = async () => [], codexNative?: CodexNativeRoomChannel | null, getEngine?: () => SyncEngine | null): Hono<WebAppEnv> {
    const app = new Hono<WebAppEnv>()
    for (const path of ['/room-tools/task','/room-tools/task-close','/room-tools/task-agent','/room-tools/create-agent','/room-tools/agent']) app.use(path,async(c,next)=>{
        if(process.env.AGENT_ROOM_NATIVE_FALLBACK==='1')return c.json({error:'Native delegation and lifecycle are paused in data-preserving fallback mode'},503)
        return next()
    })
    const run = async <T>(c: Parameters<Parameters<Hono<WebAppEnv>['onError']>[0]>[1], fn: (credential: string) => T | Promise<T>): Promise<Response> => {
        const credential = token(c.req.header('authorization'))
        if (!credential) return c.json({ error: 'Missing room worker credential' }, 401)
        try { const result = await fn(credential); return result instanceof Response ? result : c.json(result) }
        catch (error) {
            if (error instanceof RoomAuthorizationError) return c.json({ error: error.message }, 401)
            if (error instanceof RoomNotFoundError) return c.json({ error: error.message }, 404)
            if (error instanceof RoomValidationError) return c.json({ error: error.message }, 422)
            if (error instanceof RoomConflictError) return c.json({ error: error.message }, 409)
            throw error
        }
    }
    const broadcast = <T extends { namespace: string; event: { roomId: string; id: string; seq: number }; inserted: boolean }>(result: T, wake = false): T => {
        if (!result.inserted) return result
        getSseManager()?.broadcast({ type: 'room-event', namespace: result.namespace, roomId: result.event.roomId, eventId: result.event.id, seq: result.event.seq })
        if (wake) wakeManager?.(result.namespace, result.event.roomId)
        return result
    }
    app.get('/room-tools/catalog', c => run(c, credential => {
        c.header('Cache-Control','private, no-store')
        const tools = roomToolDefinitions(store.rooms.roomToolCapabilities(credential).roomImage)
        return {protocol:1,revision:createHash('sha256').update(JSON.stringify(tools)).digest('hex'),tools}
    }))
    app.post('/room-tools/invoke', c => run(c, async credential => {
        // Authenticate every invocation, including requests from an old catalog.
        store.rooms.readForWorker(credential, Number.MAX_SAFE_INTEGER, 1)
        const input = z.object({name:z.string(),arguments:z.record(z.string(),z.unknown())}).strict()
            .safeParse(await c.req.json().catch(() => null))
        if (!input.success) throw new RoomValidationError('Invalid Room tool request')
        let request: ReturnType<typeof roomToolRequest>
        try { request = roomToolRequest(input.data.name as RemoteRoomToolName,input.data.arguments) }
        catch (error) {
            // Name the offending argument (for example a misspelled model option) instead of a generic refusal.
            throw new RoomValidationError(error instanceof z.ZodError
                ? `Invalid arguments for ${input.data.name}: ${error.issues.slice(0,5).map(issue => `${issue.path.join('.') || 'arguments'} ${issue.message}`).join('; ')}`
                : 'Unknown Room tool or invalid arguments; refresh its definition')
        }
        const response = await app.request('http://room-tools.local'+request.path, {
            method:request.method,headers:{authorization:'Bearer '+credential,'content-type':'application/json'},
            ...('body' in request ? {body:JSON.stringify(request.body)} : {})
        })
        const proof = response.headers.get('x-room-read-proof')
        if (proof) c.header('X-Room-Read-Proof',proof)
        if (input.data.name === 'room_image' && response.ok) {
            const bytes = Buffer.from(await response.arrayBuffer())
            const mimeType = response.headers.get('content-type')
            if (!['image/png','image/jpeg'].includes(mimeType ?? '') ||
                createHash('sha256').update(bytes).digest('hex') !== response.headers.get('x-room-image-sha256'))
                throw new RoomValidationError('Room image integrity check failed')
            return c.json({content:[{type:'image',mimeType,data:bytes.toString('base64')}]})
        }
        const text = await response.text()
        return new Response(JSON.stringify({content:[{type:'text',text:response.ok ? text : `Room API ${response.status}: ${text}`}],
            ...(!response.ok ? {isError:true} : {})}), {status:response.status,headers:{'content-type':'application/json','cache-control':'private, no-store',...(proof?{'X-Room-Read-Proof':proof}:{})}})
    }))
    for (const path of ['task', 'task-close', 'complete', 'artifacts']) app.post('/room-tools/' + path, c =>
        run(c, credential => {
            store.rooms.readForWorker(credential, Number.MAX_SAFE_INTEGER, 1)
            return c.json({ error: 'This task workflow is retired. Use project documents and a visible room_post with file paths; use room_create_agent to create and room_agent to archive a task Agent.' }, 410)
        }))
    app.post('/room-tools/agent', async c => {
        if(process.env.AGENT_ROOM_NATIVE_FALLBACK==='1')return c.json({error:'Agent lifecycle is paused in data-preserving fallback mode'},503)
        const input = AgentLifecycleActionSchema.extend({commandId:z.string().uuid()}).strict().safeParse(await c.req.json().catch(()=>null))
        if (!input.success) return c.json({error:'Invalid Agent action'},422)
        return run(c, async credential => {
            const result=await managerAgentAction(store.rooms,getEngine?.(),credential,input.data)
            if(result.event&&result.inserted)broadcast({...result,event:result.event})
            return result
        })
    })
    // Native catalogs only (T-189): a Codex list through the Runner, or a running Claude Agent's own model list.
    const catalogSources = (engine: SyncEngine): RoomCatalogSources => ({
        listCodexModelsForMachine: machineId => engine.listCodexModelsForMachine(machineId),
        listCodexModelsForSession: sessionId => engine.listCodexModelsForSession(sessionId),
        listClaudeModelsForSession: sessionId => engine.listClaudeModelsForSession(sessionId)
    })
    /** Running Claude Agents that can report the provider's model list, most relevant first: the Manager, this Room, then this machine. */
    const claudeCatalogDonors = (engine: SyncEngine, context: { namespace: string; memberId: string; machineId: string }, members: Array<{ id: string; provider: string; sessionId: string | null; state: string; archivedAt?: number | null }>): string[] => {
        const running = (sessionId: string | null | undefined) => sessionId && engine.getSessionByNamespace(sessionId, context.namespace)?.active ? sessionId : null
        const manager = members.find(member => member.id === context.memberId)
        const room = members.filter(member => member.provider === 'claude' && member.id !== context.memberId && member.state !== 'removed' && !member.archivedAt).map(member => member.sessionId)
        const machine = engine.getSessionsByNamespace(context.namespace)
            .filter(session => session.active && session.metadata?.flavor === 'claude' && session.metadata?.machineId === context.machineId).map(session => session.id)
        return [manager?.provider === 'claude' ? manager.sessionId : null, ...room, ...machine].map(running).filter((id): id is string => Boolean(id))
    }
    app.get('/room-tools/models', c => run(c, async credential => {
        const query = z.object({ provider: z.enum(['claude', 'codex']).optional(), agent: z.string().min(1).max(120).optional() }).strict().safeParse(c.req.query())
        if (!query.success) throw new RoomValidationError('Invalid model query: use provider (claude or codex) and/or agent (a handle from room_members)')
        const context = store.rooms.nativeManagerContext(credential), engine = getEngine?.()
        if (!engine) throw new RoomConflictError('Native Runner unavailable')
        const members = store.rooms.readForWorker(credential, Number.MAX_SAFE_INTEGER, 1).snapshot.members
        const sources = catalogSources(engine)
        if (query.data.agent) {
            const handle = query.data.agent.replace(/^@/, '').toLocaleLowerCase()
            const matches = members.filter(member => member.state !== 'removed' && roomMemberHandles(member).includes(handle))
            if (matches.length !== 1) throw new RoomValidationError('Unknown or ambiguous Agent handle; use one from room_members')
            const member = matches[0]!
            if (member.provider !== 'claude' && member.provider !== 'codex') throw new RoomValidationError('Model choices are only available for Claude and Codex Agents')
            if (query.data.provider && query.data.provider !== member.provider) throw new RoomValidationError(`${roomMemberHandle(member)} is a ${member.provider} Agent, not ${query.data.provider}`)
            const session = member.sessionId ? engine.getSessionByNamespace(member.sessionId, context.namespace) : undefined
            const running = Boolean(member.sessionId && session?.active)
            const catalog = running
                ? member.provider === 'codex' ? await loadCodexCatalog(sources, { sessionId: member.sessionId! }) : await loadClaudeCatalog(sources, [member.sessionId!])
                : { provider: member.provider, available: false as const, reason: 'This Agent is not running, so it cannot report its own model list. Ask without agent for the provider list.' }
            return { agent: { handle: roomMemberHandle(member), provider: member.provider, state: member.state, running,
                current: appliedConfigOf(member.provider, session), catalog } }
        }
        const providers: RoomCreatableProvider[] = query.data.provider ? [query.data.provider] : ['codex', 'claude']
        const catalogs = await Promise.all(providers.map(provider => provider === 'codex'
            ? loadCodexCatalog(sources, { machineId: context.machineId })
            : loadClaudeCatalog(sources, claudeCatalogDonors(engine, context, members))))
        const codexCatalog = catalogs.find(catalog => catalog.provider === 'codex')
        const sol = codexCatalog && latestCodexSol(codexCatalog)
        return { catalogs, whenOmitted: { ...ROOM_CREATION_DEFAULTS_DESCRIPTION,
            ...(sol ? { codex: { ...ROOM_CREATION_DEFAULTS_DESCRIPTION.codex, model: sol.id,
                effort: sol.supportedEfforts.includes('medium') ? 'medium' : sol.defaultEffort } } : {}) },
            usage: 'Pass model and effort to room_create_agent using these exact ids; effort must be one of that model\'s supportedEfforts.' }
    }))
    app.post('/room-tools/:creating{task-agent|create-agent}', async c => {
        const input=RoomTaskAgentRequestSchema.safeParse(await c.req.json().catch(()=>null))
        if (!input.success) return c.json({error:'Invalid task-agent request: '+input.error.issues.slice(0,3).map(issue=>`${issue.path.join('.')||'request'} ${issue.message}`).join('; ')},422)
        return run(c,async credential=> {
            const context=store.rooms.nativeManagerContext(credential), engine=getEngine?.()
            if (!engine) throw new RoomConflictError('Native Runner unavailable')
            const resource=providerResourceStatus(store.rooms,context.namespace,context.roomId,input.data.provider)
            const verifiedWorkspace = await verifyRoomWorkspace(input.data.workspace)
            // A chosen model/effort is checked against the native catalog BEFORE anything is reserved or launched; a replay of an
            // existing command skips this and returns its recorded outcome.
            let requestedConfig: RequestedAgentConfig | undefined
            if ((input.data.model !== undefined || input.data.effort !== undefined) &&
                !store.rooms.native.getReservation(context.namespace,context.roomId,input.data.commandId)) {
                const sources = catalogSources(engine)
                const catalog = input.data.provider === 'codex'
                    ? await loadCodexCatalog(sources, { machineId: context.machineId })
                    : await loadClaudeCatalog(sources, claudeCatalogDonors(engine, context, store.rooms.readForWorker(credential, Number.MAX_SAFE_INTEGER, 1).snapshot.members))
                requestedConfig = resolveRequestedAgentConfig(input.data.provider, catalog, { model: input.data.model, effort: input.data.effort })
            }
            const created=store.rooms.native.reserveTaskAgent(context.namespace,context.roomId,context.credentialId,input.data,resource,verifiedWorkspace)
            if (!created.inserted) {const handoff=store.rooms.taskHandoffStatus(credential,input.data.commandId);return c.req.path.endsWith('/create-agent')?{inserted:false,creationState:created.reservation.state,handoff}:{reservation:created.reservation,inserted:false,taskInput:handoff}}
            await launchReservedNativeTaskThroughRpc(store.rooms.native,context.namespace,context.roomId,input.data.commandId,context.machineId,engine)
            const member=await enrollReservedNativeTaskThroughRpc(store.rooms,context.namespace,context.roomId,input.data.commandId,engine,requestedConfig?{requestedConfig}:{})
            const handoff=store.rooms.taskHandoffStatus(credential,input.data.commandId)
            if (!c.req.path.endsWith('/create-agent')) return {member,inserted:true,taskInput:handoff}
            // Read back what the native session confirmed, so the Manager never has to assume its choice took effect.
            const config=configReport(input.data.provider,{model:input.data.model,effort:input.data.effort},appliedConfigOf(input.data.provider,member.sessionId?engine.getSessionByNamespace(member.sessionId,context.namespace):undefined))
            return {member,inserted:true,handoff,config}
        })
    })
    app.post('/room-tools/read-confirmation', async c => {
        const input = z.object({ nativeSessionKey:z.string().min(1).max(200),proof:z.string().max(32000).optional(),
            responseHash:z.string().regex(/^[a-f0-9]{64}$/).optional(),deliveryIds:z.array(z.string().min(1).max(512)).min(1).max(200).optional() }).strict().safeParse(await c.req.json().catch(()=>null))
        if (!input.success || Boolean(input.data.proof) === Boolean(input.data.deliveryIds)) return c.json({error:'Invalid reader evidence'},422)
        return run(c, credential => {
            const result = store.rooms.confirmMessageRead(credential,input.data)
            return result
        })
    })
    const readResponse = <T extends { events?: import('@hapi/protocol/rooms').RoomEvent[]; event?: import('@hapi/protocol/rooms').RoomEvent }>(c: Parameters<typeof run>[0], credential: string, body: T) => {
        const text = JSON.stringify(body)
        const proof = store.rooms.createMessageReadProof(credential, body.events ?? (body.event ? [body.event] : []), text)
        if (proof) c.header('X-Room-Read-Proof', proof)
        return body
    }
    app.get('/room-tools/read' , (c) => {
        const parsed = RoomEventPageQuerySchema.safeParse(c.req.query())
        if (!parsed.success) return c.json({ error: 'Invalid query' }, 400)
        return run(c, credential => {
            const page = store.rooms.readForWorker(credential, parsed.data.afterSeq, parsed.data.limit, true)
            return readResponse(c, credential, { ...page, events: page.events.map(event => {
                const imageIds = Array.isArray(event.payload.imageIds) ? event.payload.imageIds : []
                if (!imageIds.length) return event
                const { images: _images, ...payload } = event.payload
                return { ...event, payload: { ...payload, hasImages: true, imageCount: imageIds.length } }
            }) })
        })
    })
    app.get('/room-tools/message/:eventId', c=>run(c,credential=> {
        const context=store.rooms.readForWorker(credential,Number.MAX_SAFE_INTEGER,1)
        return readResponse(c,credential,{event:store.rooms.getRoomEvent(context.snapshot.room.namespace,context.snapshot.room.id,c.req.param('eventId'))})
    }))
    app.post('/room-tools/forward', async c=> {
        const input=z.object({commandId:z.string().uuid(),eventId:z.union([z.string().uuid(),z.number().int().positive()]).optional(),eventIds:z.array(z.union([z.string().uuid(),z.number().int().positive()])).min(1).max(20).optional(),reason:z.string().min(1).max(2000),to:z.union([z.string().min(1),z.array(z.string().min(1)).min(1).max(32)]).optional(),recipientIds:z.array(z.string().uuid()).min(1).max(32).optional(),intent:z.enum(['action','notice']),assignmentId:z.string().uuid().optional()}).strict().safeParse(await c.req.json().catch(()=>null))
        if(!input.success || (input.data.eventId === undefined) === (input.data.eventIds === undefined))return c.json({error:'Provide eventId or up to 20 eventIds'},422)
        return run(c,credential=> {
            if(input.data.to&&input.data.recipientIds)throw new RoomValidationError('Use to or recipientIds, not both')
            const context=store.rooms.readForWorker(credential,Number.MAX_SAFE_INTEGER,1),snapshot=context.snapshot
            const events=[...new Map((input.data.eventIds ?? [input.data.eventId!]).map(id=>{const event=store.rooms.getRoomEvent(snapshot.room.namespace,snapshot.room.id,String(id));return [event.id,event] as const})).values()]
            const members=input.data.to ? (Array.isArray(input.data.to)?input.data.to:[input.data.to]).map(handle=>{
                const matches=snapshot.members.filter(m=>m.state!=='removed'&&roomMemberHandles(m).includes(handle.replace(/^@/,'').toLocaleLowerCase()))
                if(matches.length!==1)throw new RoomValidationError('Unknown or ambiguous forward recipient')
                return matches[0]
            }) : (input.data.recipientIds??[]).map(id=>snapshot.members.find(m=>m.id===id))
            if(!members.length)throw new RoomValidationError('Forward requires explicit recipients')
            if(members.some(m=>!m))throw new RoomValidationError('Forward recipient is not in this Room')
            const handles=members.map(m=>'@'+roomMemberHandle(m!)).join(' ')
            const result=store.rooms.postWorkerMessage(credential,{commandId:input.data.commandId,recipientIds:members.map(m=>m!.id),referenceEventIds:events.map(event=>event.id),assignmentId:input.data.assignmentId,
                text:`${handles} Forward ${events.map(event=>`#${event.seq}`).join(", ")}: ${input.data.reason} [${input.data.intent==='notice'?'仅通知':'需处理'}]`})
            broadcast(result);if(result.deliveries.length)wakeDeliveries?.()
            return result
        })
    })
    app.get('/room-tools/capabilities', c => run(c, credential => store.rooms.roomToolCapabilities(credential)))
    app.get('/room-tools/image', c => {
        const credential = token(c.req.header('authorization'))
        if (!credential) return c.json({ error: 'Missing room worker credential' }, 401)
        const parsed = z.object({ roomId: z.string().uuid().optional(), imageId: z.string().uuid() }).safeParse(c.req.query())
        if (!parsed.success) return c.json({ error: 'Invalid image identity' }, 400)
        try {
            const image = store.rooms.managerRoomImage(credential, parsed.data.roomId ?? store.rooms.readForWorker(credential,Number.MAX_SAFE_INTEGER,1).snapshot.room.id, parsed.data.imageId)
            const bytes = readVerifiedRoomImage(image)
            return new Response(bytes, { headers: {
                'Content-Type': image.mimeType, 'Content-Length': String(bytes.length),
                'X-Room-Image-Sha256': image.sha256, 'X-Room-Image-Width': String(image.width),
                'X-Room-Image-Height': String(image.height), 'Cache-Control': 'private, no-store',
                'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': 'sandbox'
            } })
        } catch (error) {
            if (error instanceof RoomAuthorizationError) return c.json({ error: 'Room image unavailable' }, 403)
            return c.json({ error: 'Room image unavailable' }, 404)
        }
    })
    app.get('/room-tools/members', (c) => run(c, credential => {
        const page = store.rooms.readForWorker(credential, Number.MAX_SAFE_INTEGER, 1)
        return { members: page.snapshot.members, ...(page.taskDelegation ? { taskDelegation: page.taskDelegation } : {}), ...(page.agentLifecycle ? {agentLifecycle:page.agentLifecycle} : {}) }
    }))
    app.get('/room-tools/status', (c) => run(c, async credential => {
        const snapshot = store.rooms.readForWorker(credential, Number.MAX_SAFE_INTEGER, 1).snapshot
        const engine=getEngine?.()
        if(engine)return nativeRoomMemberStatuses(snapshot, id=>engine.getSessionByNamespace(id,snapshot.room.namespace),store.rooms.reachLimitStatuses(snapshot.room.namespace,snapshot.room.id))
        return roomMemberStatuses(snapshot, await getInventory(), new Map([
            ...store.rooms.claudeNativeStates(snapshot.room.id), ...store.rooms.codexNativeStates(snapshot.room.id)
        ]), store.rooms.reachLimitStatuses(snapshot.room.namespace, snapshot.room.id))
    }))
    app.post('/room-tools/:posting{post|post-short}', async (c) => {
        const body = await c.req.json().catch(() => null)
        return run(c, async credential => {
            let normalized: unknown = body
            if (c.req.path.endsWith('/post-short')) {
                const short = z.object({commandId:z.string().uuid(),text:z.string().trim().min(1).max(100000),
                    to:z.union([z.string().min(1),z.array(z.string().min(1)).min(1).max(32)]),
                    replyTo:z.number().int().positive().optional(),assignmentId:z.string().uuid().optional()}).strict().safeParse(body)
                if (!short.success) throw new RoomValidationError('Invalid short Room message')
                const context=store.rooms.readForWorker(credential,Number.MAX_SAFE_INTEGER,1)
                const handles=(Array.isArray(short.data.to)?short.data.to:[short.data.to]).map(h=>h.replace(/^@/,'').toLocaleLowerCase())
                if(new Set(handles).size!==handles.length)throw new RoomValidationError('Duplicate Room recipient')
                const ids: string[]=[]
                for(const handle of handles) {
                    if(handle==='owner'||handle==='房主')continue
                    const matches=context.snapshot.members.filter(m=>m.state!=='removed'&&roomMemberHandles(m).includes(handle))
                    if(matches.length!==1)throw new RoomValidationError('Unknown or ambiguous Room recipient: '+handle)
                    ids.push(matches[0]!.id)
                }
                const visible = new Set(roomMentionHandles(short.data.text,
                    [...handles, 'owner', '房主', ...context.snapshot.members.map(roomMemberHandle)]))
                const missing = handles.filter(handle => !visible.has(handle) &&
                    !(['owner', '房主'].includes(handle) && (visible.has('owner') || visible.has('房主'))))
                const text = [...missing.map(handle => '@' + handle), short.data.text].join(' ')
                if(roomMentionedMembers(text,context.snapshot.members).some(m=>!ids.includes(m.id)))
                    throw new RoomValidationError('Visible Agent mentions must match to; add each intended recipient explicitly')
                normalized={commandId:short.data.commandId,text,recipientIds:ids,
                    replyToEventId:short.data.replyTo?.toString(),assignmentId:short.data.assignmentId}
            }
            const parsed = RoomWorkerPostSchema.safeParse(normalized)
            if (!parsed.success) throw new RoomValidationError('Invalid Room message')
            const agentAction = parseAgentLifecycleCommand(parsed.data.text)
            if (agentAction) {
                if (process.env.AGENT_ROOM_NATIVE_FALLBACK === '1') return c.json({error:'Agent lifecycle is paused in data-preserving fallback mode'},503)
                if (parsed.data.recipientIds.length || parsed.data.assignmentId || parsed.data.externalEventId || parsed.data.replyToEventId || parsed.data.referenceEventIds?.length)
                    throw new RoomValidationError('ROOM_AGENT_V1 cannot have recipients or message metadata')
                const input = {...agentAction, commandId:parsed.data.commandId}
                const result = await managerAgentAction(store.rooms,getEngine?.(),credential,input)
                if(result.event&&result.inserted)broadcast({...result,event:result.event})
                return {...result, deliveries:[], warnings:[]}
            }
            const supervision = parseSupervisionCommand(parsed.data.text)
            if (supervision) {
                if (parsed.data.recipientIds.length || parsed.data.assignmentId || parsed.data.externalEventId || parsed.data.replyToEventId) {
                    throw new RoomValidationError('ROOM_SUPERVISION_V1 cannot have recipients or message metadata')
                }
                const result = store.rooms.cancelSupervisionFromWorker(credential, { commandId: parsed.data.commandId, supervisionId: supervision.supervisionId })
                if (result.inserted) getSseManager()?.broadcast({ type: 'room-event', namespace: result.namespace, roomId: result.event.roomId, eventId: result.event.id, seq: result.event.seq })
                return { ...result, deliveries: [], warnings: [] }
            }
            const processing = parseProcessingCommand(parsed.data.text)
            if (processing) {
                if (parsed.data.recipientIds.length || parsed.data.assignmentId || parsed.data.externalEventId || parsed.data.replyToEventId) {
                    throw new RoomValidationError('ROOM_STATUS_V1 cannot have recipients or message metadata')
                }
                const result = store.rooms.updateProcessingFromWorker(credential, { commandId: parsed.data.commandId, ...processing })
                broadcast(result)
                return { ...result, deliveries: [], warnings: [] }
            }
            const context = store.rooms.readForWorker(credential, Number.MAX_SAFE_INTEGER, 1)
            requireVisibleRecipientMentions(parsed.data.text, context.snapshot.members, parsed.data.recipientIds)
            const answer = parsed.data.text.match(/^@\S+ \/answer-question ([0-9a-f-]{36}) ([^\r\n]+)$/i)
            if (parsed.data.text.includes('/answer-question') && !answer) throw new RoomValidationError('Malformed native question answer; no terminal message was sent')
            if (answer) {
                if (parsed.data.recipientIds.length !== 1) throw new RoomValidationError('Native question answer needs exactly one visible recipient')
                if (store.rooms.hasCodexQuestion(answer[1]!)) {
                    if (!codexNative) throw new RoomConflictError('Codex native control is unavailable')
                    const claim = store.rooms.claimCodexAnswer(credential, {
                        commandId: parsed.data.commandId, requestId: answer[1]!, answer: answer[2]!, expectedMemberId: parsed.data.recipientIds[0]
                    })
                    let state = 'submitting'
                    try { codexNative.submitAnswer(claim) }
                    catch { store.rooms.markCodexAnswerUncertain(answer[1]!); state = 'unknown' }
                    getSseManager()?.broadcast({ type: 'room-event', namespace: claim.namespace, roomId: claim.event.roomId, eventId: claim.event.id, seq: claim.event.seq })
                    return { ...claim, state, deliveries: [], inserted: true, warnings: [] }
                }
                const result = store.rooms.answerClaudeQuestion(credential, {
                    commandId: parsed.data.commandId, requestId: answer[1]!, answer: answer[2]!, expectedMemberId: parsed.data.recipientIds[0]
                })
                getSseManager()?.broadcast({ type: 'room-event', namespace: result.namespace, roomId: result.event.roomId, eventId: result.event.id, seq: result.event.seq })
                return { ...result, deliveries: [], inserted: true, warnings: [] }
            }
            const result = store.rooms.postWorkerMessage(credential, parsed.data)
            const snapshot = store.rooms.getSnapshot(result.namespace, result.event.roomId)
            const managerDelivered = result.deliveries.some(delivery => delivery.memberId === snapshot.room.managerMemberId)
            broadcast(result, context.snapshot.members.find(m=>m.id===result.event.actor.id)?.executionBackend !== 'native-hapi' && !/\[仅通知\]\s*$/.test(parsed.data.text) && result.event.actor.kind !== 'manager' && !managerDelivered)
            if (result.inserted && result.deliveries.length > 0) wakeDeliveries?.()
            return result
        })
    })
    app.post('/room-tools/answer-question', async c => {
        const parsed = z.object({ commandId: z.string().uuid(), requestId: z.string().uuid(), answer: z.string().min(1).max(500) }).safeParse(await c.req.json().catch(() => null))
        if (!parsed.success) return c.json({ error: 'Invalid body', issues: parsed.error.flatten() }, 400)
        return run(c, credential => {
            if (store.rooms.hasCodexQuestion(parsed.data.requestId)) {
                if (!codexNative) throw new RoomConflictError('Codex native control is unavailable')
                const claim = store.rooms.claimCodexAnswer(credential, parsed.data)
                let state = 'submitting'
                try { codexNative.submitAnswer(claim) }
                catch { store.rooms.markCodexAnswerUncertain(parsed.data.requestId); state = 'unknown' }
                getSseManager()?.broadcast({ type: 'room-event', namespace: claim.namespace, roomId: claim.event.roomId, eventId: claim.event.id, seq: claim.event.seq })
                return { ...claim, state }
            }
            const result = store.rooms.answerClaudeQuestion(credential, parsed.data)
            getSseManager()?.broadcast({ type: 'room-event', namespace: result.namespace, roomId: result.event.roomId, eventId: result.event.id, seq: result.event.seq })
            return result
        })
    })
    app.post('/room-reminders/events', async (c) => {
        const authorization = c.req.header('authorization')
        const reminderToken = authorization?.startsWith('Bearer reminder_') ? authorization.slice('Bearer '.length) : null
        if (!reminderToken) return c.json({ error: 'Missing reminder credential' }, 401)
        const parsed = RoomReminderEventSchema.safeParse(await c.req.json().catch(() => null))
        if (!parsed.success) return c.json({ error: 'Invalid body', issues: parsed.error.flatten() }, 400)
        try {
            const result = store.rooms.receiveReminder(reminderToken, parsed.data)
            if (result.inserted) {
                getSseManager()?.broadcast({ type: 'room-event', namespace: result.namespace, roomId: result.event.roomId, eventId: result.event.id, seq: result.event.seq })
                wakeManager?.(result.namespace, result.event.roomId)
            }
            return c.json({ event: result.event, inserted: result.inserted }, result.inserted ? 201 : 200)
        } catch (error) {
            if (error instanceof RoomAuthorizationError) return c.json({ error: error.message }, 401)
            if (error instanceof RoomConflictError) return c.json({ error: error.message }, 409)
            throw error
        }
    })
    return app
}
