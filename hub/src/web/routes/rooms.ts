import { verifyRoomWorkspace } from '../../rooms/workspace'
import { archiveRoomWithPausedAgents } from '../../rooms/archiveRoom'
import { localRoomRunner } from '../../rooms/localRunner'
import { createNativeRoomsRoutes } from './nativeRooms'
import { createRoomEventFileRoutes } from './roomEventFiles'
import { Hono } from 'hono'
import { RoomManagerTransferSchema } from '@hapi/protocol/rooms'
import { bodyLimit } from 'hono/body-limit'
import {
    RoomArrangementPatchSchema,
    RoomCreateRequestSchema,
    RoomClearRestartRequestSchema,
    RoomDeleteRequestSchema,
    RoomDeliveryAttentionRequestSchema,
    RoomTerminateRequestSchema,
    RoomRestoreRequestSchema,
    RoomRenameRequestSchema,
    RoomEventHistoryQuerySchema,
    RoomEventPageQuerySchema,
    RoomMessageSearchQuerySchema,
    RoomMessageSpeakersQuerySchema,
    RoomMemberControlSchema,
    RoomMemberCreateSchema,
    RoomOwnerMentionReadsSchema,
    RoomSupervisionCancelSchema,
    RoomSettingsUpdateSchema,
    RoomRecipientsUpdateSchema,
    RoomReplyDismissalSchema,
    RoomMemberRemoveSchema,
    RoomMemberRenameSchema,
    RoomOwnedWorkerCreateSchema,
    RoomOwnedWorkerRestartSchema,
    RoomMessageRequestSchema,
    RoomProcessingUpdateRequestSchema
} from '@hapi/protocol/rooms'
import type { Store } from '../../store'
import { RoomAuthorizationError, RoomConflictError, RoomNotFoundError, RoomValidationError } from '../../store'
import type { SSEManager } from '../../sse/sseManager'
import type { WebAppEnv } from '../middleware/auth'
import { resolve, sep, relative, isAbsolute } from 'node:path'
import { readFileSync } from 'node:fs'
import { RoomNativeSavedQuerySchema } from '@hapi/protocol/roomAgentPolicy'
import { nativeSessionInUse, assertNativeSessionUnused } from '../../rooms/nativeSessionUse'
import { z } from 'zod'
import { launchReservedNativeTaskThroughRpc, enrollReservedNativeTaskThroughRpc } from '../../rooms/nativeTaskLaunch'
import type { SyncEngine } from '../../sync/syncEngine'
import { managedSessionInventory } from '../../rooms/inventory'
import { withNativeTurnState } from '../../rooms/status'
import { requireVisibleRecipientMentions } from '../../rooms/mentions'
import { buildRoomOnboardingMessage } from '../../rooms/onboarding'
import type { WebTerminalOwnedWorkers } from '../../rooms/ownedWorkers'
import type { TerminalControlLease } from '../../rooms/terminalControlLease'
import type { CodexNativeRoomChannel } from '../../rooms/codexNative'
import type { AccountCenterAuth } from '../../auth/accountCenterAuth'
import { installRoomImage, normalizeRoomImage, removeRoomImageFile, verifiedRoomImagePath, ROOM_IMAGE_INPUT_MAX } from '../../rooms/roomImages'
import { sameOrigin } from './auth'
import type { RoomTermination } from '../../rooms/roomTermination'
import { advanceRoomPurge } from '../../rooms/advanceRoomPurge'
import { MACHINE_CAPABILITIES } from '@hapi/protocol/runnerCapabilities'

const roomBodyLimit = bodyLimit({
    maxSize: 256 * 1024,
    onError: (c) => c.json({ error: 'Request body too large' }, 413)
})
const roomImageBodyLimit = bodyLimit({ maxSize: ROOM_IMAGE_INPUT_MAX,
    onError: c => c.json({ error: 'Image exceeds the 10 MiB limit' }, 413) })
const commandUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

function roomError(c: Parameters<Parameters<Hono<WebAppEnv>['onError']>[0]>[1], error: unknown): Response {
    if (error instanceof RoomNotFoundError) return c.json({ error: error.message }, 404)
    if (error instanceof RoomAuthorizationError) return c.json({ error: error.message }, 403)
    if (error instanceof RoomConflictError) return c.json({ error: error.message, current: error.current }, 409)
    if (error instanceof RoomValidationError) return c.json({ error: error.message }, 422)
    throw error
}

export function createRoomsRoutes(store: Store, getSseManager: () => SSEManager | null, wakeManager?: (namespace: string, roomId: string) => void, artifactRoot?: string, getSyncEngine?: () => SyncEngine | null, wakeDeliveries?: () => void, ownedWorkers?: WebTerminalOwnedWorkers, startManager?: (namespace: string, roomId: string, userId: number, commandId: string, action: 'start' | 'restart') => Promise<{ launched: boolean; tabId: string }>, terminalControl?: TerminalControlLease, terminalAttachment?: (tabId: string) => Promise<{ attached: boolean; occupied: boolean } | null>, watchTargetRoomId = process.env.AGENT_ROOM_SOCKET_WATCH_ROOM_ID ?? '', codexNative?: CodexNativeRoomChannel | null, accountAuth?: AccountCenterAuth | null, roomTermination?: RoomTermination): Hono<WebAppEnv> {
    const app = new Hono<WebAppEnv>()
    const historyCleanupQueue = new Map<string, { namespace: string; ownerUserId: number }>()
    let historyCleanupActive = false
    const drainHistoryCleanup = () => {
        if (historyCleanupActive) return
        const next = historyCleanupQueue.entries().next().value
        if (!next) return
        const [roomId, { namespace, ownerUserId }] = next
        historyCleanupActive = true
        void advanceRoomPurge(store.rooms.purge, namespace, roomId, ownerUserId,
            getSyncEngine?.() ?? null).catch(error => {
            store.rooms.purge.error(roomId, error instanceof Error ? error.message : String(error))
        }).finally(() => {
            historyCleanupQueue.delete(roomId)
            historyCleanupActive = false
            drainHistoryCleanup()
        })
    }
    const advanceDeletion = async (namespace: string, roomId: string, ownerUserId: number) => {
        const job = await advanceRoomPurge(store.rooms.purge, namespace, roomId, ownerUserId,
            getSyncEngine?.() ?? null, true)
        if (job.state === 'backups_pending' || job.state === 'logs_pending') {
            historyCleanupQueue.set(roomId, { namespace, ownerUserId })
            drainHistoryCleanup()
        }
        return job
    }
    app.use('*', async(c,next)=> {
        const path=c.req.path
        if(/\/(terminals|terminal-controls|codex-native|claude-native|owned-workers|manager\/start)(\/|$)/.test(path))
            return c.json({error:'Room uses native sessions. Terminal integration has been removed.'},410)
        return next()
    })
    app.route('/', createNativeRoomsRoutes(store, getSyncEngine ?? (() => null), wakeDeliveries))
    app.route('/', createRoomEventFileRoutes(store, getSyncEngine ?? (() => null)))
    const broadcast = (namespace: string, event: { roomId: string; id: string; seq: number }) => {
        getSseManager()?.broadcast({ type: 'room-event', namespace, roomId: event.roomId, eventId: event.id, seq: event.seq })
    }
    store.rooms.native.onResumeEventCommitted = broadcast

    app.get('/rooms', (c) => c.json({
        rooms: store.rooms.listRooms(c.get('namespace')),
        deletedRooms: store.rooms.listDeletedRooms(c.get('namespace'), c.get('userId'))
    }))

    app.get('/rooms/:id/archive-impact', c => {
        try {
            const room = store.rooms.getSnapshot(c.get('namespace'), c.req.param('id')).room
            if (room.ownerUserId !== c.get('userId')) throw new RoomAuthorizationError('Only the room owner can inspect archive impact')
            return c.json({ socketWatchTarget: room.id === watchTargetRoomId })
        } catch (error) { return roomError(c, error) }
    })

    app.post('/rooms/:id/delete', roomBodyLimit, async c => {
        const parsed = RoomDeleteRequestSchema.safeParse(await c.req.json().catch(() => null))
        if (!parsed.success) return c.json({ error: 'Confirm the exact room name with a UUID command ID' }, 422)
        try {
            if (!sameOrigin(c)) return c.json({error:'Cross-origin request denied'},403)
            if (process.env.AGENT_ROOM_NATIVE_FALLBACK==='1') return c.json({error:'Room archive is paused in data-preserving fallback mode'},503)
            const result = await archiveRoomWithPausedAgents(store.rooms,c.get('namespace'),c.req.param('id'),c.get('userId'),parsed.data,getSyncEngine?.()??null)
            if (result.inserted && result.event) {
                broadcast(c.get('namespace'), result.event)
            }
            return c.json(result, result.archiveState==='waiting'?202:result.inserted?201:200)
        } catch (error) { return roomError(c, error) }
    })

    const purgeInput = z.object({ commandId: z.string().uuid(), confirmation: z.string(),
        deleteConfirmation: z.literal('DELETE ROOM') }).strict()
    app.post('/rooms/:id/purge', roomBodyLimit, async c => {
        if (!sameOrigin(c)) return c.json({ error: 'Cross-origin request denied' }, 403)
        const parsed = purgeInput.safeParse(await c.req.json().catch(() => null))
        if (!parsed.success) return c.json({ error: 'Confirm the exact Room name and DELETE ROOM' }, 422)
        try {
            const namespace = c.get('namespace')
            const machines = store.rooms.purge.requiredRunnerMachineIds(namespace, c.req.param('id'), c.get('userId'))
            if (machines.length) {
                const online = getSyncEngine?.()?.getOnlineMachinesByNamespace(namespace) ?? []
                if (machines.some(machineId => !online.some(machine => machine.id === machineId && machine.active &&
                    machine.metadata?.capabilities?.includes(MACHINE_CAPABILITIES.NativeRoomLedgerPurge))))
                    throw new RoomConflictError('Upgrade and connect the target native Runner before deleting this Room')
            }
            const reserved = store.rooms.purge.request(c.get('namespace'), c.req.param('id'), c.get('userId'), parsed.data)
            const job = await advanceDeletion(c.get('namespace'), c.req.param('id'), c.get('userId'))
            return c.json({ inserted: reserved.inserted, job }, job.state === 'complete' ? 200 : 202)
        } catch (error) { return roomError(c, error) }
    })
    app.get('/rooms/:id/purge', c => {
        try { return c.json({ job: store.rooms.purge.get(c.get('namespace'), c.req.param('id'), c.get('userId')) }) }
        catch (error) { return roomError(c, error) }
    })
    app.post('/rooms/:id/purge/retry', async c => {
        if (!sameOrigin(c)) return c.json({ error: 'Cross-origin request denied' }, 403)
        try {
            const job = await advanceDeletion(c.get('namespace'), c.req.param('id'), c.get('userId'))
            return c.json({ job }, job.state === 'complete' ? 200 : 202)
        } catch (error) { return roomError(c, error) }
    })

    app.post('/rooms/:id/purge/retain-session', roomBodyLimit, async c => {
        if (!sameOrigin(c)) return c.json({ error: 'Cross-origin request denied' }, 403)
        const parsed = z.object({ memberId: z.string().uuid(), stopCommandId: z.string().uuid(),
            hapiSessionId: z.string().min(1), expectedControlEpoch: z.number().int().nonnegative(),
            confirmation: z.string(), retainConfirmation: z.literal('KEEP SESSION AND DELETE ROOM') }).strict()
            .safeParse(await c.req.json().catch(() => null))
        if (!parsed.success) return c.json({ error: 'Explicit session retention confirmation required' }, 422)
        try {
            store.rooms.purge.retainSession(c.get('namespace'), c.req.param('id'), c.get('userId'), parsed.data)
            const job = await advanceDeletion(c.get('namespace'), c.req.param('id'), c.get('userId'))
            return c.json({ job }, job.state === 'complete' ? 200 : 202)
        } catch (error) { return roomError(c, error) }
    })

    app.post('/rooms/:id/restore', roomBodyLimit, async c => {
        const parsed = RoomRestoreRequestSchema.safeParse(await c.req.json().catch(() => null))
        if (!parsed.success) return c.json({ error: 'A UUID command ID is required' }, 422)
        try {
            const result = store.rooms.restoreRoom(c.get('namespace'), c.req.param('id'), c.get('userId'), parsed.data.commandId)
            if (result.inserted) broadcast(c.get('namespace'), result.event)
            return c.json(result, result.inserted ? 201 : 200)
        } catch (error) { return roomError(c, error) }
    })

    app.post('/rooms/:id/rename', roomBodyLimit, async c => {
        const parsed = RoomRenameRequestSchema.safeParse(await c.req.json().catch(() => null))
        if (!parsed.success) return c.json({ error: 'Invalid room name or command ID' }, 422)
        try {
            const result = store.rooms.renameRoom(c.get('namespace'), c.req.param('id'), c.get('userId'), parsed.data)
            if (result.inserted) broadcast(c.get('namespace'), result.event)
            return c.json(result, result.inserted ? 201 : 200)
        } catch (error) { return roomError(c, error) }
    })

    app.post('/rooms/native/saved-sessions', roomBodyLimit, async c => {
        if (!sameOrigin(c)) return c.json({error:'Cross-origin request denied'},403)
        const parsed=RoomNativeSavedQuerySchema.safeParse({...await c.req.json().catch(()=>null),namespace:c.get('namespace')})
        if (!parsed.success) return c.json({error:'Invalid session query'},422)
        try {
            const engine=getSyncEngine?.(),request=parsed.data
            if (!engine) return c.json({error:'Native Runner unavailable'},503)
            const machine=localRoomRunner(engine.getOnlineMachinesByNamespace(request.namespace))
            if (!machine || machine.id!==request.machineId || !machine.active ||
                !machine.metadata?.capabilities?.includes('launch-native-room-task'))
                throw new RoomConflictError('The unique online local Agent service is required')
            let workspace:string
            try { workspace=(await verifyRoomWorkspace(request.workspace)).canonical }
            catch { throw new RoomValidationError('Manager folder does not exist or cannot be accessed') }
            const result=await engine.listNativeRoomSessions({...request,workspace})
            return c.json({...result,sessions:result.sessions.map(session=>({...session,
                unavailable:session.usage==='in_use'||store.rooms.native.savedSessionUnavailable(machine.id,request.provider,session.nativeSessionId,session.providerStoreFingerprint)||
                    nativeSessionInUse(engine,machine.id,request.provider,session.nativeSessionId,session.providerStoreFingerprint)}))})
        } catch(error) { return roomError(c,error) }
    })

    app.post('/rooms', roomBodyLimit, async (c) => {
        if (!sameOrigin(c)) return c.json({error:'Cross-origin request denied'},403)
        if (process.env.AGENT_ROOM_NATIVE_FALLBACK==='1') return c.json({error:'Native lifecycle is paused in data-preserving fallback mode'},503)
        const parsed = RoomCreateRequestSchema.safeParse(await c.req.json().catch(() => null))
        if (!parsed.success) return c.json({ error: 'Invalid body', issues: parsed.error.flatten() }, 400)
        try {
            const engine = getSyncEngine?.()
            if (!engine) return c.json({ error: 'Native Runner unavailable' }, 503)
            const machines = engine.getOnlineMachinesByNamespace(c.get('namespace'))
                .filter(machine => machine.active && machine.metadata?.capabilities?.includes('launch-native-room-task'))
            const machine = localRoomRunner(machines)
            if (!machine) return c.json({ error: 'A unique online local Agent service is required' }, 409)
            if (parsed.data.managerMachineId && parsed.data.managerMachineId !== machine.id)
                return c.json({ error: 'Rooms are created on this computer' }, 409)
            if (!parsed.data.directory.trim()) return c.json({ error: 'Choose a Room workspace before creating a Room' }, 422)
            const verifiedWorkspace=await verifyRoomWorkspace(parsed.data.directory.trim())
            const directory=verifiedWorkspace.canonical
            const roots=await Promise.all((machine.metadata?.workspaceRoots??[]).map(async root=>{
                try { return (await verifyRoomWorkspace(root)).canonical }
                catch { return null }
            }))
            const insideRunnerRoot=roots.some(root=>{
                if(root===null)return false
                const suffix=relative(root,directory)
                return suffix!==".."&&!suffix.startsWith('../')&&!isAbsolute(suffix)
            })
            if(!insideRunnerRoot)throw new RoomValidationError('Room workspace must be inside a native Runner workspace root')
            const input = { ...parsed.data, directory }
            if(input.managerResume&&!store.rooms.hasRoomCreationCommand(c.get('namespace'),c.get('userId'),input.commandId)) {
                if(nativeSessionInUse(engine,machine.id,input.managerProvider??'codex',input.managerResume.nativeSessionId,input.managerResume.providerStoreFingerprint))
                    throw new RoomConflictError('This conversation is already running; open its existing Agent instead')
                await assertNativeSessionUnused(engine,c.get('namespace'),machine.id,input.managerProvider??'codex',directory,input.managerResume)
            }
            const {result,manager:reservation}=store.rooms.createNativeRoomWithManager(c.get('namespace'),c.get('userId'),input,machine.id,()=>{
                if (input.managerResume && nativeSessionInUse(engine,machine.id,input.managerProvider??'codex',
                    input.managerResume.nativeSessionId,input.managerResume.providerStoreFingerprint))
                    throw new RoomConflictError('This conversation is already running; end its original process before adopting it')
            },verifiedWorkspace)
            if (result.inserted) broadcast(c.get('namespace'), result.event)
            // Derive a stable second command from the Room creation command. A lost
            // HTTP reply may re-enter here, but it cannot create a second Manager.
            const managerCommandId=reservation.reservation.commandId
            let managerLaunch: { state:string; error?:string } = { state:'starting' }
            try {
                if (reservation.inserted) {
                    await launchReservedNativeTaskThroughRpc(store.rooms.native,c.get('namespace'),result.snapshot.room.id,managerCommandId,machine.id,engine)
                }
                const member=await enrollReservedNativeTaskThroughRpc(store.rooms,c.get('namespace'),result.snapshot.room.id,managerCommandId,engine)
                managerLaunch={state:member.state}
            } catch (error) {
                // Room and reservation stay visible for exact inspection. Never
                // replace an uncertain paid launch with a new conversation.
                managerLaunch={state:'needs-inspection',error:error instanceof Error?error.message:String(error)}
            }
            const snapshot = store.rooms.getSnapshot(c.get('namespace'), result.snapshot.room.id)
            // Enrollment persists member_added after room_created. Notify its
            // committed cursor even if launch needs inspection; no owner input
            // should be needed to refresh the first Room timeline.
            const latest = store.rooms.listEvents(c.get('namespace'), snapshot.room.id,
                Math.max(result.event.seq, snapshot.room.eventSeq - 1), 1).events[0]
            if (latest) broadcast(c.get('namespace'), latest)
            return c.json({ ...result, managerLaunch, snapshot }, result.inserted ? 201 : 200)
        } catch (error) { return roomError(c, error) }
    })

    app.get('/rooms/:id', (c) => {
        try {
            c.header('Cache-Control', 'no-store')
            const snapshot = store.rooms.getSnapshot(c.get('namespace'), c.req.param('id'))
            if (snapshot.room.lifecycleState !== 'active' && snapshot.room.ownerUserId !== c.get('userId')) {
                throw new RoomNotFoundError('Room not found')
            }
            return c.json({ snapshot, reachLimits: store.rooms.reachLimitStatuses(c.get('namespace'), snapshot.room.id) })
        } catch (error) { return roomError(c, error) }
    })

    app.post('/rooms/:id/delivery-attention', roomBodyLimit, async c => {
        if (!sameOrigin(c)) return c.json({ error: 'Cross-origin request denied' }, 403)
        const parsed = RoomDeliveryAttentionRequestSchema.safeParse(await c.req.json().catch(() => null))
        if (!parsed.success) return c.json({ error: 'Invalid delivery IDs' }, 400)
        try { return c.json({ attention: store.rooms.listDeliveryAttention(c.get('namespace'), c.req.param('id'),
            c.get('userId'), parsed.data.deliveryIds) }) }
        catch (error) { return roomError(c, error) }
    })

    app.get('/rooms/:id/event-history', c => {
        const parsed = RoomEventHistoryQuerySchema.safeParse(c.req.query())
        if (!parsed.success) return c.json({ error: 'Invalid history query' }, 400)
        try {
            c.header('Cache-Control', 'private, no-store')
            return c.json(store.rooms.eventHistory(c.get('namespace'), c.req.param('id'), c.get('userId'),
                parsed.data.beforeSeq, parsed.data.limit))
        } catch (error) { return roomError(c, error) }
    })

    app.get('/rooms/:id/events', (c) => {
        const parsed = RoomEventPageQuerySchema.safeParse(c.req.query())
        if (!parsed.success) return c.json({ error: 'Invalid query', issues: parsed.error.flatten() }, 400)
        try {
            const snapshot = store.rooms.getSnapshot(c.get('namespace'), c.req.param('id'))
            if (snapshot.room.lifecycleState !== 'active' && snapshot.room.ownerUserId !== c.get('userId')) {
                throw new RoomNotFoundError('Room not found')
            }
            c.header('Cache-Control', 'no-store')
            return c.json(store.rooms.listEvents(c.get('namespace'), c.req.param('id'), parsed.data.afterSeq, parsed.data.limit))
        } catch (error) { return roomError(c, error) }
    })

    app.get('/rooms/:id/messages/search', (c) => {
        const parsed = RoomMessageSearchQuerySchema.safeParse({...c.req.query(),actorIds:c.req.queries('actorIds')})
        if (!parsed.success) return c.json({ error: 'Invalid search query', issues: parsed.error.flatten() }, 400)
        try {
            const room = store.rooms.getSnapshot(c.get('namespace'), c.req.param('id')).room
            if (room.ownerUserId !== c.get('userId')) throw new RoomAuthorizationError('Only the Room owner can search messages')
            c.header('Cache-Control', 'private, no-store')
            return c.json(store.rooms.searchMessages(c.get('namespace'), room.id, parsed.data))
        } catch (error) { return roomError(c, error) }
    })

    app.get('/rooms/:id/messages/speakers', (c) => {
        const parsed = RoomMessageSpeakersQuerySchema.safeParse(c.req.query())
        if (!parsed.success) return c.json({ error: 'Invalid speaker query', issues: parsed.error.flatten() }, 400)
        try {
            const room = store.rooms.getSnapshot(c.get('namespace'), c.req.param('id')).room
            if (room.ownerUserId !== c.get('userId')) throw new RoomAuthorizationError('Only the Room owner can list message speakers')
            c.header('Cache-Control', 'private, no-store')
            return c.json(store.rooms.listMessageSpeakers(c.get('namespace'), room.id, parsed.data))
        } catch (error) { return roomError(c, error) }
    })

    app.get('/rooms/:id/events/:eventId', (c) => {
        try {
            const snapshot = store.rooms.getSnapshot(c.get('namespace'), c.req.param('id'))
            if (snapshot.room.lifecycleState !== 'active' && snapshot.room.ownerUserId !== c.get('userId')) {
                throw new RoomNotFoundError('Room not found')
            }
            c.header('Cache-Control', 'no-store')
            return c.json({ event: store.rooms.getRoomEvent(c.get('namespace'), c.req.param('id'), c.req.param('eventId')) })
        } catch (error) { return roomError(c, error) }
    })

    app.get('/rooms/:id/native-prompts', c => {
        c.header('Cache-Control', 'private, no-store')
        if (!c.get('accountId')) return c.json({ error: 'Account login is required for native prompts' }, 403)
        try { return c.json({ prompts: store.rooms.listNativePrompts(c.get('namespace'), c.req.param('id'), c.get('userId')) }) }
        catch (error) { return roomError(c, error) }
    })
    app.get('/rooms/:id/native-prompts/:requestId', c => {
        c.header('Cache-Control', 'private, no-store')
        if (!c.get('accountId')) return c.json({ error: 'Account login is required for native prompt details' }, 403)
        try { return c.json({ prompt: store.rooms.nativePromptDetail(c.get('namespace'), c.req.param('id'), c.get('userId'), c.req.param('requestId')) }) }
        catch (error) { return roomError(c, error) }
    })
    const approvalFailures = new Map<string, number[]>()

    app.post('/rooms/:id/messages', roomBodyLimit, async (c) => {
        const parsed = RoomMessageRequestSchema.safeParse(await c.req.json().catch(() => null))
        if (!parsed.success) return c.json({ error: 'Invalid body', issues: parsed.error.flatten() }, 400)
        try {
            const snapshot = store.rooms.getSnapshot(c.get('namespace'), c.req.param('id'))
            requireVisibleRecipientMentions(parsed.data.text, snapshot.members, parsed.data.recipientIds)
            const result = store.rooms.postHumanMessage(c.get('namespace'), c.req.param('id'), c.get('userId'), parsed.data)
            if (result.inserted) broadcast(c.get('namespace'), result.event)
            if (result.inserted) {
                if (result.event.recipientIds.includes(snapshot.room.managerMemberId ?? '') && !result.deliveries.some(delivery => delivery.memberId === snapshot.room.managerMemberId)) wakeManager?.(c.get('namespace'), c.req.param('id'))
            }
            if (result.deliveries.length > 0) wakeDeliveries?.()
            return c.json(result, result.inserted ? 201 : 200)
        } catch (error) { return roomError(c, error) }
    })

    app.post('/rooms/:id/processing/:eventId', roomBodyLimit, async c => {
        const parsed = RoomProcessingUpdateRequestSchema.safeParse(await c.req.json().catch(() => null))
        if (!parsed.success || parsed.data.eventId !== c.req.param('eventId')) return c.json({ error: 'Invalid processing update' }, 400)
        try {
            const result = store.rooms.updateProcessingFromOwner(c.get('namespace'), c.req.param('id'), c.get('userId'), parsed.data)
            if (result.inserted) broadcast(result.namespace, result.event)
            return c.json(result, result.inserted ? 201 : 200)
        } catch (error) { return roomError(c, error) }
    })

    app.post('/rooms/:id/images', roomImageBodyLimit, async c => {
        let reserved: ReturnType<typeof store.rooms.reserveRoomImage> | null = null
        try {
            const roomId = c.req.param('id'), namespace = c.get('namespace'), userId = c.get('userId')
            const snapshot = store.rooms.getSnapshot(namespace, roomId)
            if (snapshot.room.ownerUserId !== userId) throw new RoomAuthorizationError('Only the room owner can upload images')
            if (snapshot.room.lifecycleState !== 'active') throw new RoomConflictError('Archived room cannot accept images')
            if (Number(c.req.header('content-length') ?? 0) > ROOM_IMAGE_INPUT_MAX) return c.json({ error: 'Image exceeds the 10 MiB limit' }, 413)
            const reader = c.req.raw.body?.getReader()
            if (!reader) throw new RoomValidationError('Image body is empty')
            const chunks: Uint8Array[] = []
            let total = 0
            while (true) {
                const { value, done } = await reader.read()
                if (done) break
                total += value.byteLength
                if (total > ROOM_IMAGE_INPUT_MAX) {
                    await reader.cancel().catch(() => {})
                    return c.json({ error: 'Image exceeds the 10 MiB limit' }, 413)
                }
                chunks.push(value)
            }
            const raw = Buffer.concat(chunks, total)
            const normalized = await normalizeRoomImage(raw, c.req.header('content-type') ?? '')
            reserved = store.rooms.reserveRoomImage(namespace, roomId, userId, {
                mimeType: normalized.mimeType, width: normalized.width, height: normalized.height,
                size: normalized.bytes.length, sha256: normalized.sha256,
                originalName: decodeURIComponent(c.req.header('x-file-name') ?? 'image')
                    .replace(/[\\/\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, '_').slice(0, 120)
            })
            installRoomImage(reserved, normalized.bytes)
            const image = store.rooms.finishRoomImage(namespace, roomId, userId, reserved.id)
            return c.json({ image }, 201)
        } catch (error) {
            if (reserved) {
                try {
                    removeRoomImageFile(reserved)
                    store.rooms.abortRoomImage(c.get('namespace'), c.req.param('id'), c.get('userId'), reserved.id)
                } catch (cleanupError) {
                    console.error(`Room image ${reserved.id} needs recovery:`, cleanupError)
                }
            }
            if (error instanceof Error && error.message === 'Payload Too Large') return c.json({ error: 'Image exceeds the 10 MiB limit' }, 413)
            if (error instanceof RoomNotFoundError || error instanceof RoomAuthorizationError || error instanceof RoomConflictError || error instanceof RoomValidationError) return roomError(c, error)
            return c.json({ error: error instanceof Error ? error.message : 'Image upload failed' }, 422)
        }
    })

    app.get('/rooms/:id/images/:imageId', c => {
        try {
            const namespace = c.get('namespace'), roomId = c.req.param('id')
            const snapshot = store.rooms.getSnapshot(namespace, roomId)
            if (snapshot.room.ownerUserId !== c.get('userId')) throw new RoomAuthorizationError('Only the room owner can preview images')
            const image = store.rooms.getRoomImage(namespace, roomId, c.req.param('imageId'))
            const bytes = readFileSync(verifiedRoomImagePath(image))
            return new Response(bytes, { headers: { 'Content-Type': image.mimeType,
                'Content-Length': String(bytes.length), 'Content-Disposition': 'inline; filename="room-image"',
                'Cache-Control': 'private, no-store', 'Content-Security-Policy': 'sandbox', 'X-Content-Type-Options': 'nosniff' } })
        } catch (error) { return roomError(c, error) }
    })

    app.delete('/rooms/:id/images/:imageId', c => {
        try {
            const image = store.rooms.beginDiscardRoomImage(c.get('namespace'), c.req.param('id'), c.get('userId'), c.req.param('imageId'))
            removeRoomImageFile(image)
            store.rooms.finishDiscardRoomImage(image.id)
            return c.json({ deleted: true })
        } catch (error) { return roomError(c, error) }
    })

    app.patch('/rooms/:id/arrangement', roomBodyLimit, async (c) => {
        const parsed = RoomArrangementPatchSchema.safeParse(await c.req.json().catch(() => null))
        if (!parsed.success) return c.json({ error: 'Invalid body', issues: parsed.error.flatten() }, 400)
        try {
            const result = store.rooms.amendArrangement(c.get('namespace'), c.req.param('id'), c.get('userId'), parsed.data)
            if (result.inserted) broadcast(c.get('namespace'), result.event)
            return c.json(result)
        } catch (error) { return roomError(c, error) }
    })

    app.post('/rooms/:id/manager', roomBodyLimit, async c => {
        if (!sameOrigin(c)) return c.json({error:'Cross-origin request denied'}, 403)
        if (process.env.AGENT_ROOM_NATIVE_FALLBACK==='1') return c.json({error:'Native lifecycle is paused in data-preserving fallback mode'},503)
        const parsed = RoomManagerTransferSchema.safeParse(await c.req.json().catch(() => null))
        if (!parsed.success) return c.json({error:'Invalid Manager transfer'}, 400)
        try {
            const result = store.rooms.transferManager(c.get('namespace'), c.req.param('id'), c.get('userId'), parsed.data)
            if (result.inserted) { broadcast(c.get('namespace'), result.event); wakeDeliveries?.() }
            return c.json(result)
        } catch (error) { return roomError(c, error) }
    })

    app.get('/agent-inventory', c => c.json({source:'native-hapi',refreshedAt:Date.now(),items:[]}))

    app.post('/rooms/:id/members/:member/rename', roomBodyLimit, async (c) => {
        const parsed = RoomMemberRenameSchema.safeParse(await c.req.json().catch(() => null))
        if (!parsed.success) return c.json({ error: 'Invalid body', issues: parsed.error.flatten() }, 400)
        try {
            const result = store.rooms.renameMember(c.get('namespace'), c.req.param('id'), c.req.param('member'), c.get('userId'), parsed.data)
            if (result.inserted) { broadcast(c.get('namespace'), result.event); wakeManager?.(c.get('namespace'), c.req.param('id')) }
            return c.json(result)
        } catch (error) { return roomError(c, error) }
    })

    app.get('/rooms/:id/message-recipients', c => {
        c.header('Cache-Control', 'private, no-store')
        try { return c.json({ recipients: store.rooms.messageRecipients(c.get('namespace'), c.req.param('id'), c.get('userId')) }) }
        catch (error) { return roomError(c, error) }
    })

    app.put('/rooms/:id/message-recipients', roomBodyLimit, async c => {
        const parsed = RoomRecipientsUpdateSchema.safeParse(await c.req.json().catch(() => null))
        if (!parsed.success) return c.json({ error: 'Invalid message recipients' }, 400)
        try {
            const result = store.rooms.updateMessageRecipients(c.get('namespace'), c.req.param('id'), c.get('userId'), parsed.data)
            if (result.inserted) broadcast(result.namespace, result.event)
            return c.json({ recipients: result.recipients })
        } catch (error) { return roomError(c, error) }
    })

    app.get('/rooms/:id/settings', (c) => {
        try {
            c.header('Cache-Control', 'no-store')
            return c.json({ settings: store.rooms.roomSettings(c.get('namespace'), c.req.param('id'), c.get('userId')) })
        } catch (error) { return roomError(c, error) }
    })

    app.put('/rooms/:id/settings', async (c) => {
        const parsed = RoomSettingsUpdateSchema.safeParse(await c.req.json().catch(() => null))
        if (!parsed.success) return c.json({ error: 'Invalid Room settings' }, 400)
        try {
            const result = store.rooms.updateRoomSettings(c.get('namespace'), c.req.param('id'), c.get('userId'), parsed.data)
            if (result.inserted) broadcast(result.namespace, result.event)
            return c.json({ settings: result.settings })
        } catch (error) { return roomError(c, error) }
    })

    app.get('/rooms/:id/manager-supervision', (c) => {
        try {
            c.header('Cache-Control', 'no-store')
            return c.json({ supervision: store.rooms.activeManagerSupervision(c.get('namespace'), c.req.param('id'), c.get('userId')) })
        } catch (error) { return roomError(c, error) }
    })

    app.get('/rooms/:id/manager-supervision-summary', (c) => {
        try {
            c.header('Cache-Control', 'no-store')
            return c.json({ supervision: store.rooms.latestManagerSupervision(c.get('namespace'), c.req.param('id'), c.get('userId')) })
        } catch (error) { return roomError(c, error) }
    })

    app.post('/rooms/:id/manager-supervision/:supervisionId/cancel', async (c) => {
        const parsed = RoomSupervisionCancelSchema.safeParse(await c.req.json().catch(() => null))
        if (!parsed.success) return c.json({ error: 'commandId is required' }, 400)
        try {
            const result = store.rooms.cancelSupervisionFromOwner(c.get('namespace'), c.req.param('id'), c.get('userId'), { commandId: parsed.data.commandId, supervisionId: c.req.param('supervisionId') })
            if (result.inserted) getSseManager()?.broadcast({ type: 'room-event', namespace: result.namespace, roomId: result.event.roomId, eventId: result.event.id, seq: result.event.seq })
            return c.json(result, result.inserted ? 201 : 200)
        } catch (error) { return roomError(c, error) }
    })

    app.get('/rooms/:id/message-readers', c => {
        const ids = (c.req.query('eventIds') ?? '').split(',')
        if (ids.length > 200 || ids.some(id => !z.string().uuid().safeParse(id).success)) return c.json({error:'Invalid reader message IDs'},400)
        try { c.header('Cache-Control','no-store'); return c.json({readers:store.rooms.messageReaders(c.get('namespace'),c.req.param('id'),c.get('userId'),ids)}) }
        catch(error) { return roomError(c,error) }
    })
    app.get('/rooms/:id/message-reads', c => {
        try {
            c.header('Cache-Control', 'private, no-store')
            const args = [c.get('namespace'), c.req.param('id'), c.get('userId')] as const
            const eventIds = store.rooms.ownerMentionReads(...args)
            return c.json(c.req.query('inbox') === '1' ? { eventIds, inbox: store.rooms.ownerInbox(...args) } : { eventIds })
        } catch (error) { return roomError(c, error) }
    })
    app.post('/rooms/:id/message-reads', async c => {
        const parsed=RoomOwnerMentionReadsSchema.safeParse(await c.req.json().catch(()=>null))
        if(!parsed.success)return c.json({error:'eventIds must be 1-200 event UUIDs'},400)
        try { return c.json(store.rooms.markMessagesRead(c.get('namespace'),c.req.param('id'),c.get('userId'),parsed.data.eventIds)) }
        catch(error) { return roomError(c,error) }
    })
    app.post('/rooms/:id/message-reads/all', c => {
        try { return c.json(store.rooms.markMessagesRead(c.get('namespace'),c.req.param('id'),c.get('userId'))) }
        catch(error) { return roomError(c,error) }
    })

    app.get('/rooms/:id/message-stars', c => {
        try {
            c.header('Cache-Control', 'no-store')
            return c.json({ eventIds: store.rooms.ownerMessageStars(c.get('namespace'), c.req.param('id'), c.get('userId')) })
        } catch (error) { return roomError(c, error) }
    })
    app.put('/rooms/:id/message-stars/:eventId', roomBodyLimit, async c => {
        const eventId = z.string().uuid().safeParse(c.req.param('eventId'))
        const body = z.object({ starred: z.boolean() }).strict().safeParse(await c.req.json().catch(() => null))
        if (!eventId.success || !body.success) return c.json({ error: 'Expected a message UUID and a starred flag' }, 400)
        try {
            const eventIds = store.rooms.setOwnerMessageStar(c.get('namespace'), c.req.param('id'), c.get('userId'),
                eventId.data, body.data.starred)
            return c.json({ eventIds })
        } catch (error) { return roomError(c, error) }
    })

    app.get('/rooms/:id/reply-dismissals', c => {
        try {
            c.header('Cache-Control','no-store')
            return c.json({eventIds:store.rooms.ownerReplyDismissals(c.get('namespace'),c.req.param('id'),c.get('userId'))})
        } catch (error) { return roomError(c,error) }
    })
    app.post('/rooms/:id/reply-dismissals', roomBodyLimit, async c => {
        const parsed = RoomReplyDismissalSchema.safeParse(await c.req.json().catch(()=>null))
        if (!parsed.success) return c.json({error:'Choose 1-200 distinct reply request IDs and an operation ID'},400)
        try {
            const result = store.rooms.dismissOwnerReplies(c.get('namespace'),c.req.param('id'),c.get('userId'),parsed.data)
            if (result.inserted) broadcast(c.get('namespace'),result.event)
            return c.json({eventIds:result.eventIds})
        } catch (error) { return roomError(c,error) }
    })

    app.get('/rooms/:id/owner-mention-reads', (c) => {
        try {
            c.header('Cache-Control', 'no-store')
            return c.json({ eventIds: store.rooms.ownerMentionReads(c.get('namespace'), c.req.param('id'), c.get('userId')) })
        } catch (error) { return roomError(c, error) }
    })

    app.post('/rooms/:id/owner-mention-reads', async (c) => {
        const parsed = RoomOwnerMentionReadsSchema.safeParse(await c.req.json().catch(() => null))
        if (!parsed.success) return c.json({ error: 'eventIds must be 1-200 event UUIDs' }, 400)
        try { return c.json(store.rooms.markOwnerMentionsRead(c.get('namespace'), c.req.param('id'), c.get('userId'), parsed.data.eventIds)) }
        catch (error) { return roomError(c, error) }
    })

    app.post('/rooms/:id/owner-mention-reads/all', (c) => {
        try { return c.json(store.rooms.markAllOwnerMentionsRead(c.get('namespace'), c.req.param('id'), c.get('userId'))) }
        catch (error) { return roomError(c, error) }
    })

    app.post('/rooms/:id/reminder-credential', (c) => {
        try { return c.json(store.rooms.createReminderCredential(c.get('namespace'), c.req.param('id'), c.get('userId')), 201) }
        catch (error) { return roomError(c, error) }
    })

    app.get('/rooms/:id/artifacts/:artifactId/info', c => {
        try {
            const room = store.rooms.getSnapshot(c.get('namespace'),c.req.param('id')).room
            if (room.ownerUserId !== c.get('userId')) throw new RoomAuthorizationError('Only the Room owner can inspect a saved file source')
            const artifact = store.rooms.getArtifact(c.get('namespace'),c.req.param('id'),c.req.param('artifactId'))
            return c.json({displayPath:artifact.displayPath,originalPath:artifact.originalPath,mimeType:artifact.mimeType,size:artifact.size})
        } catch(error) {return roomError(c,error)}
    })

    app.get('/rooms/:id/artifacts/:artifactId', (c) => {
        try {
            const artifact = store.rooms.getArtifact(c.get('namespace'), c.req.param('id'), c.req.param('artifactId'))
            if (!artifactRoot) return c.json({ error: 'Artifact storage is unavailable' }, 503)
            const root = resolve(artifactRoot)
            const path = resolve(artifact.snapshotPath)
            if (!path.startsWith(`${root}${sep}`)) return c.json({ error: 'Artifact path is outside the authorized store' }, 403)
            const safeInline = ['image/png', 'image/jpeg', 'image/webp', 'text/plain', 'text/markdown'].includes(artifact.mimeType.toLowerCase())
            return new Response(Bun.file(path), { headers: {
                'Content-Type': safeInline ? artifact.mimeType : 'application/octet-stream',
                'Content-Length': String(artifact.size),
                'Content-Disposition': `${safeInline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(artifact.displayPath.split('/').at(-1) ?? 'artifact')}`,
                'Cache-Control': 'private, no-store',
                'Content-Security-Policy': 'sandbox',
                'X-Content-Type-Options': 'nosniff'
            } })
        } catch (error) { return roomError(c, error) }
    })

    app.get('/room-diagnostics', (c) => c.json({
        database: { ready: true, ...store.rooms.diagnostics(c.get('namespace')) },
        runner: { status: 'reported-separately' },
        manager: { mode: 'native-hapi', configured: ['1', 'true', 'yes'].includes((process.env.ROOM_NATIVE_MANAGER_ENABLED ?? '').toLowerCase()), disabled: ['1', 'true', 'yes'].includes((process.env.ROOM_MANAGER_DISABLED ?? '').toLowerCase()), automationHeld: false, model: null },
        backup: { status: 'check-manifest' }
    }))

    app.get('/machines/:machineId/agent-inventory', (c) => {
        const engine = getSyncEngine?.()
        if (!engine) return c.json({ error: 'Runner is not connected' }, 503)
        const namespace = c.get('namespace'), machineId = c.req.param('machineId')
        if (!engine.getMachineByNamespace(machineId, namespace)) return c.json({ error: 'Machine not found' }, 404)
        const managed = managedSessionInventory(engine.getSessionsByNamespace(namespace), store.rooms, namespace, machineId)
        return c.json({ searchedHosts: ['native-runner'], items: managed })
    })

    return app
}
