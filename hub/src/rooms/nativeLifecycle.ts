import { RoomLaunchReasonSchema, type RoomLaunchReason, type RoomIdentityHealth } from '@hapi/protocol/roomLaunchReason'
import type { RoomEvent } from '@hapi/protocol/rooms'
import { PiConnectionSchema, publicPiConnection, type PiConnection } from '@hapi/protocol/piConnection'
import { hasStableNativeBootChange } from '@hapi/protocol/nativeBoot'
import { canonicalRoomWorkspace, type VerifiedRoomWorkspace } from './workspace'
import type { RoomNativeStopRequest } from '@hapi/protocol/roomAgentPolicy'
import { RoomNativeLaunchFailureProofSchema, type RoomNativeLaunchFailureProof } from '@hapi/protocol/roomAgentPolicy'
import { Database } from 'bun:sqlite'
import { createHash, randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { RoomTaskAgentRequestSchema, RoomTaskDelegationPolicySchema, RoomNativeTaskLaunchReceiptSchema,
    RoomPermanentAgentRequestSchema, RoomOwnerTaskAgentRequestSchema,
    type RoomPermanentAgentRequest, type RoomOwnerTaskAgentRequest,
    RoomContextPolicySchema, type RoomContextPolicy,
    ROOM_DEFAULT_DELEGATION_POLICY, authorizeTaskAgent, type RoomTaskAgentRequest, type RoomTaskAgentInput,
    type RoomTaskDelegationPolicy, type RoomNativeTaskLaunchReceipt } from '@hapi/protocol/roomAgentPolicy'
import { RoomAuthorizationError, RoomConflictError, RoomNotFoundError } from './errors'
import { RoomNativeInitialFailureProofSchema, type RoomNativeInitialFailureProof } from '@hapi/protocol/roomAgentPolicy'

export const NATIVE_LAUNCH_SETUP_SQL = `CREATE TABLE room_native_launch_setups (
    room_id TEXT NOT NULL, command_id TEXT NOT NULL, failure_proof_json TEXT,
    retry_command_id TEXT, deleted_at INTEGER, PRIMARY KEY(room_id,command_id),
    FOREIGN KEY(room_id,command_id) REFERENCES room_native_task_reservations(room_id,command_id) ON DELETE CASCADE
);`

export const NATIVE_MANAGER_ACTION_SQL = `CREATE TABLE room_native_agent_actions (
    room_id TEXT NOT NULL, command_id TEXT NOT NULL, manager_id TEXT NOT NULL, member_id TEXT NOT NULL,
    request_hash TEXT NOT NULL, expected_epoch INTEGER NOT NULL, result_json TEXT,
    PRIMARY KEY(room_id,command_id), FOREIGN KEY(room_id) REFERENCES room_rooms(id) ON DELETE CASCADE
);`

/** The v11 migration stores intent only; it never starts an agent or converts an existing member. */
export const NATIVE_LIFECYCLE_SCHEMA_SQL = `
CREATE TABLE room_native_delegation_policies (
    room_id TEXT PRIMARY KEY, revision INTEGER NOT NULL CHECK(revision > 0), policy_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL, FOREIGN KEY(room_id) REFERENCES room_rooms(id) ON DELETE CASCADE
);
CREATE TABLE room_native_manager_leases (
    room_id TEXT PRIMARY KEY, member_id TEXT NOT NULL, credential_id TEXT NOT NULL UNIQUE,
    generation INTEGER NOT NULL CHECK(generation > 0), control_epoch INTEGER NOT NULL,
    policy_revision INTEGER NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('active','held','unknown','revoked')),
    updated_at INTEGER NOT NULL, FOREIGN KEY(room_id) REFERENCES room_rooms(id) ON DELETE CASCADE,
    FOREIGN KEY(member_id) REFERENCES room_members(id) ON DELETE CASCADE
);
CREATE TABLE room_native_agent_profiles (
    member_id TEXT PRIMARY KEY, room_id TEXT NOT NULL,
    lifecycle TEXT NOT NULL CHECK(lifecycle IN ('permanent','task')),
    context_policy_json TEXT NOT NULL, context_policy_revision INTEGER NOT NULL CHECK(context_policy_revision > 0),
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    FOREIGN KEY(member_id) REFERENCES room_members(id) ON DELETE CASCADE,
    FOREIGN KEY(room_id) REFERENCES room_rooms(id) ON DELETE CASCADE
);
CREATE INDEX idx_room_native_profiles_room_lifecycle ON room_native_agent_profiles(room_id,lifecycle);
CREATE TABLE room_native_task_reservations (
    room_id TEXT NOT NULL, command_id TEXT NOT NULL, request_hash TEXT NOT NULL,
    launch_nonce TEXT NOT NULL UNIQUE,
    member_id TEXT NOT NULL, target_control_epoch INTEGER NOT NULL DEFAULT 0, assignment_id TEXT NOT NULL, manager_member_id TEXT NOT NULL,
    manager_generation INTEGER NOT NULL, manager_control_epoch INTEGER NOT NULL,
    policy_revision INTEGER NOT NULL, provider TEXT NOT NULL CHECK(provider IN ('claude','codex')),
    workspace TEXT NOT NULL, objective TEXT NOT NULL, expected_output TEXT NOT NULL,
    max_tokens INTEGER NOT NULL,
    lifecycle TEXT NOT NULL DEFAULT 'task' CHECK(lifecycle IN ('permanent','task')),
    agent_role TEXT NOT NULL DEFAULT 'worker' CHECK(agent_role IN ('manager','decision','worker')),
    display_name TEXT, owner_user_id INTEGER, context_policy_json TEXT NOT NULL DEFAULT '{"mode":"off"}',
    resume_session_id TEXT, resume_store_fingerprint TEXT,
    state TEXT NOT NULL CHECK(state IN
        ('reserved','starting','active','unknown_attempt','cancel_requested','settling','completed','failed','blocked')),
    native_session_key TEXT, provider_store_fingerprint TEXT,
    hapi_session_id TEXT, machine_id TEXT, dispatch_machine_id TEXT,
    runner_generation TEXT,
    enrollment_credential_id TEXT UNIQUE, enrollment_epoch INTEGER,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    PRIMARY KEY(room_id,command_id),
    FOREIGN KEY(room_id) REFERENCES room_rooms(id) ON DELETE CASCADE,
    FOREIGN KEY(assignment_id) REFERENCES room_assignments(id),
    FOREIGN KEY(manager_member_id) REFERENCES room_members(id)
);
CREATE INDEX idx_room_native_task_room_state ON room_native_task_reservations(room_id,state,assignment_id);
CREATE UNIQUE INDEX idx_room_native_active_member ON room_native_task_reservations(member_id) WHERE state NOT IN ('completed','failed');
CREATE UNIQUE INDEX idx_room_native_active_session ON room_native_task_reservations(provider,provider_store_fingerprint,native_session_key) WHERE state NOT IN ('completed','failed');
CREATE UNIQUE INDEX idx_room_native_active_hapi ON room_native_task_reservations(hapi_session_id) WHERE state NOT IN ('completed','failed');
CREATE TABLE room_native_member_operations (
    room_id TEXT NOT NULL, command_id TEXT NOT NULL, member_id TEXT NOT NULL,
    expected_epoch INTEGER NOT NULL, action TEXT NOT NULL CHECK(action IN ('stop','remove')),
    state TEXT NOT NULL CHECK(state IN ('waiting','stopping','unknown','stopped')),
    request_json TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    PRIMARY KEY(room_id,command_id), FOREIGN KEY(room_id) REFERENCES room_rooms(id) ON DELETE CASCADE
);
CREATE TABLE room_native_boot_recoveries (
    room_id TEXT NOT NULL,member_id TEXT NOT NULL,previous_epoch INTEGER NOT NULL,
    previous_boot TEXT NOT NULL,next_boot TEXT NOT NULL,command_id TEXT NOT NULL UNIQUE,created_at INTEGER NOT NULL,
    PRIMARY KEY(room_id,member_id,previous_epoch),FOREIGN KEY(room_id) REFERENCES room_rooms(id) ON DELETE CASCADE
);
CREATE TABLE room_native_inputs (
    room_id TEXT NOT NULL,command_id TEXT NOT NULL,member_id TEXT NOT NULL,control_epoch INTEGER NOT NULL,
    content_hash TEXT NOT NULL,state TEXT NOT NULL CHECK(state IN ('unknown','accepted')),created_at INTEGER NOT NULL,
    PRIMARY KEY(room_id,command_id),FOREIGN KEY(room_id) REFERENCES room_rooms(id) ON DELETE CASCADE
);

`

export const NATIVE_LIFECYCLE_ARCHIVE_SQL = `
ALTER TABLE room_native_agent_profiles ADD COLUMN archived_at INTEGER;
ALTER TABLE room_native_agent_profiles ADD COLUMN archive_command_id TEXT;
ALTER TABLE room_native_agent_profiles ADD COLUMN restore_command_id TEXT;
CREATE TABLE room_native_member_operations_v12 (
    room_id TEXT NOT NULL, command_id TEXT NOT NULL, member_id TEXT NOT NULL,
    expected_epoch INTEGER NOT NULL, action TEXT NOT NULL CHECK(action IN ('stop','remove','archive')),
    state TEXT NOT NULL CHECK(state IN ('waiting','stopping','unknown','stopped')),
    request_json TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    PRIMARY KEY(room_id,command_id), FOREIGN KEY(room_id) REFERENCES room_rooms(id) ON DELETE CASCADE
);
INSERT INTO room_native_member_operations_v12
    SELECT room_id,command_id,member_id,expected_epoch,action,state,request_json,created_at,updated_at
    FROM room_native_member_operations;
DROP TABLE room_native_member_operations;
ALTER TABLE room_native_member_operations_v12 RENAME TO room_native_member_operations;
`

/** v15 removes the mandatory legacy task association; retained rows are copied exactly. */
const reservationTable = NATIVE_LIFECYCLE_SCHEMA_SQL.slice(
    NATIVE_LIFECYCLE_SCHEMA_SQL.indexOf('CREATE TABLE room_native_task_reservations'),
    NATIVE_LIFECYCLE_SCHEMA_SQL.indexOf('CREATE INDEX idx_room_native_task_room_state'))
const reservationIndexes = NATIVE_LIFECYCLE_SCHEMA_SQL.slice(
    NATIVE_LIFECYCLE_SCHEMA_SQL.indexOf('CREATE INDEX idx_room_native_task_room_state'),
    NATIVE_LIFECYCLE_SCHEMA_SQL.indexOf('CREATE TABLE room_native_member_operations'))
export const NATIVE_DOCUMENT_WORKFLOW_SQL = `${reservationTable
    .replace('CREATE TABLE room_native_task_reservations', 'CREATE TABLE room_native_task_reservations_v15')
    .replace('assignment_id TEXT NOT NULL', 'assignment_id TEXT')}
INSERT INTO room_native_task_reservations_v15 SELECT * FROM room_native_task_reservations;
DROP TABLE room_native_task_reservations;
ALTER TABLE room_native_task_reservations_v15 RENAME TO room_native_task_reservations;
${reservationIndexes}`

export const NATIVE_AGY_RESERVATION_UPGRADE_SQL = `${reservationTable
    .replace('CREATE TABLE room_native_task_reservations', 'CREATE TABLE room_native_task_reservations_v16')
    .replace('assignment_id TEXT NOT NULL', 'assignment_id TEXT')
    .replace("provider IN ('claude','codex')", "provider IN ('claude','codex','pi','agy')")}
INSERT INTO room_native_task_reservations_v16 SELECT * FROM room_native_task_reservations;
DROP TABLE room_native_task_reservations;
ALTER TABLE room_native_task_reservations_v16 RENAME TO room_native_task_reservations;
${reservationIndexes}`

export const NATIVE_PI_SCHEMA_SQL = `${NATIVE_AGY_RESERVATION_UPGRADE_SQL}
CREATE TABLE room_pi_connections (
    member_id TEXT PRIMARY KEY, room_id TEXT NOT NULL, settings_json TEXT NOT NULL,
    FOREIGN KEY(room_id) REFERENCES room_rooms(id) ON DELETE CASCADE
);`

const NATIVE_SCHEMA_OBJECTS = [
    'room_native_delegation_policies', 'room_native_manager_leases',
    'room_native_agent_profiles', 'idx_room_native_profiles_room_lifecycle',
    'room_native_task_reservations', 'idx_room_native_task_room_state', 'room_native_member_operations',
    'room_native_boot_recoveries', 'room_native_inputs', 'idx_room_native_active_member', 'idx_room_native_active_session', 'idx_room_native_active_hapi'
] as const

/** Re-upgrades after a reviewed downgrade preserve rows only when every object is exact. */
export function inspectNativeLifecycleSchema(db: Database, version: 11 | 12 | 15 | 16 | 17 | 18 = 12): 'absent' | 'exact' {
    const template = new Database(':memory:')
    try {
        template.exec(NATIVE_LIFECYCLE_SCHEMA_SQL)
        if (version >= 12) template.exec(NATIVE_LIFECYCLE_ARCHIVE_SQL)
        if (version >= 15) template.exec(NATIVE_DOCUMENT_WORKFLOW_SQL)
        if (version >= 16) template.exec(NATIVE_PI_SCHEMA_SQL)
        if (version >= 17) template.exec(NATIVE_LAUNCH_SETUP_SQL)
        if (version >= 18) template.exec(NATIVE_MANAGER_ACTION_SQL)
        const normalized = (value: string | null) => value?.replace(/\s+/g, ' ').trim() ?? null
        const sql = (source: Database, name: string) => (source.prepare('SELECT sql FROM sqlite_master WHERE name=?')
            .get(name) as { sql: string | null } | undefined)?.sql ?? null
        const objects = [...NATIVE_SCHEMA_OBJECTS, ...(version >= 16 ? ['room_pi_connections'] : []), ...(version >= 17 ? ['room_native_launch_setups'] : []), ...(version >= 18 ? ['room_native_agent_actions'] : [])]
        const present = objects.filter(name => sql(db, name) !== null)
        if (present.length === 0) return 'absent'
        if (present.length !== objects.length ||
            objects.some(name => normalized(sql(db, name)) !== normalized(sql(template, name)))) {
            throw new Error(`Native Room lifecycle schema differs from the reviewed v${version} schema`)
        }
        return 'exact'
    } finally { template.close() }
}

type PolicyRow = { revision: number; policy_json: string }
type ManagerRoomRow = {
    id: string; manager_member_id: string; lifecycle_state: 'active' | 'deleted' | 'deleting' | 'closed';
    control_epoch: number; state: string; automation_held: number
}
type ManagerLeaseRow = {
    room_id: string; member_id: string; credential_id: string; generation: number;
    control_epoch: number; policy_revision: number; state: 'active' | 'held' | 'unknown' | 'revoked'
}
type ReservationRow = {
    room_id: string; command_id: string; request_hash: string; launch_nonce: string;
    member_id: string; target_control_epoch: number; assignment_id: string | null;
    manager_member_id: string; manager_generation: number; manager_control_epoch: number;
    policy_revision: number; provider: 'claude' | 'codex' | 'pi' | 'agy'; workspace: string; objective: string;
    expected_output: string; max_tokens: number; state: RoomNativeTaskState;
    lifecycle: 'permanent' | 'task'; agent_role: 'manager' | 'decision' | 'worker';
    display_name: string | null; owner_user_id: number | null; context_policy_json: string;
    resume_session_id: string | null; resume_store_fingerprint: string | null;
    native_session_key: string | null; provider_store_fingerprint: string | null;
    hapi_session_id: string | null; machine_id: string | null; dispatch_machine_id: string | null;
    runner_generation: string | null;
    created_at: number; updated_at: number
}
export type RoomNativeTaskState = 'reserved' | 'starting' | 'active' | 'unknown_attempt' |
    'cancel_requested' | 'settling' | 'completed' | 'failed' | 'blocked'
export type RoomNativeTaskReservation = {
    roomId: string; commandId: string; launchNonce: string; memberId: string; targetControlEpoch: number;
    assignmentId: string | null; managerMemberId: string;
    managerGeneration: number; managerControlEpoch: number; policyRevision: number;
    provider: 'claude' | 'codex' | 'pi' | 'agy'; workspace: string; objective: string; expectedOutput: string;
    maxTokens: number; lifecycle: 'permanent' | 'task'; agentRole: 'manager' | 'decision' | 'worker';
    displayName: string | null; ownerUserId: number | null; contextPolicy: RoomContextPolicy;
    resume: { nativeSessionId: string; providerStoreFingerprint: string } | undefined;
    state: RoomNativeTaskState; nativeSessionKey: string | null;
    providerStoreFingerprint: string | null;
    hapiSessionId: string | null; machineId: string | null; dispatchMachineId: string | null;
    runnerGeneration: string | null;
    createdAt: number; updatedAt: number
}

function mapReservation(row: ReservationRow): RoomNativeTaskReservation {
    return { roomId: row.room_id, commandId: row.command_id, launchNonce: row.launch_nonce,
        memberId: row.member_id, targetControlEpoch:row.target_control_epoch,
        assignmentId: row.assignment_id, managerMemberId: row.manager_member_id,
        managerGeneration: row.manager_generation, managerControlEpoch: row.manager_control_epoch,
        policyRevision: row.policy_revision, provider: row.provider, workspace: row.workspace,
        objective: row.objective, expectedOutput: row.expected_output, maxTokens: row.max_tokens,
        lifecycle: row.lifecycle, agentRole: row.agent_role, displayName: row.display_name,
        ownerUserId: row.owner_user_id, contextPolicy: RoomContextPolicySchema.parse(JSON.parse(row.context_policy_json)),
        resume: row.resume_session_id && row.resume_store_fingerprint
            ? { nativeSessionId: row.resume_session_id, providerStoreFingerprint: row.resume_store_fingerprint }
            : undefined,
        state: row.state, nativeSessionKey: row.native_session_key,
        providerStoreFingerprint: row.provider_store_fingerprint, hapiSessionId: row.hapi_session_id,
        machineId: row.machine_id, dispatchMachineId: row.dispatch_machine_id,
        runnerGeneration: row.runner_generation,
        createdAt: row.created_at, updatedAt: row.updated_at }
}

function canonicalPolicy(policy: RoomTaskDelegationPolicy): RoomTaskDelegationPolicy {
    const parsed = RoomTaskDelegationPolicySchema.parse(policy)
    return { ...parsed, maxConcurrent: null, maxPerAssignment: null, maxTotal: null,
        allowedProviders: [...new Set(parsed.allowedProviders)].sort(),
        allowedWorkspaceRoots: [...new Set(parsed.allowedWorkspaceRoots.map(path => realpathSync(path)))].sort() }
}

function hashRequest(request: RoomTaskAgentRequest): string {
    return createHash('sha256').update(JSON.stringify(request)).digest('hex')
}

/** Durable admission and launch ledger; no method in this class invokes a provider. */
export class RoomNativeLifecycleStore {
    onResumeEventCommitted?: (namespace: string, event: RoomEvent) => void

    constructor(private readonly db: Database,
        private readonly onTaskBound: (reservation: RoomNativeTaskReservation) => RoomEvent | null,
        private readonly recordArchive: (roomId:string,commandId:string,payload:Record<string,unknown>)=>void) {}

    hasOwnerInput(roomId: string, commandId: string): boolean {
        return !!this.db.prepare('SELECT 1 FROM room_native_inputs WHERE room_id=? AND command_id=?').get(roomId, commandId)
    }

    reserveOwnerInput(roomId:string,commandId:string,memberId:string,epoch:number,text:string) {
        return this.db.transaction(()=> {
            const hash=createHash('sha256').update(text).digest('hex')
            const prior=this.db.prepare('SELECT * FROM room_native_inputs WHERE room_id=? AND command_id=?').get(roomId,commandId) as {member_id:string;control_epoch:number;content_hash:string;state:'unknown'|'accepted'}|undefined
            if(prior) {
                if(prior.member_id!==memberId||prior.control_epoch!==epoch||prior.content_hash!==hash)throw new RoomConflictError('Input command identity changed')
                return {inserted:false,state:prior.state}
            }
            this.db.prepare("INSERT INTO room_native_inputs VALUES (?,?,?,?,?,'unknown',?)").run(roomId,commandId,memberId,epoch,hash,Date.now())
            return {inserted:true,state:'unknown' as const}
        })()
    }
    acceptOwnerInput(roomId:string,commandId:string) { this.db.prepare("UPDATE room_native_inputs SET state='accepted' WHERE room_id=? AND command_id=?").run(roomId,commandId) }

    listReservations(namespace: string, roomId: string): RoomNativeTaskReservation[] {
        if (!this.db.prepare('SELECT 1 FROM room_rooms WHERE namespace=? AND id=?').get(namespace, roomId))
            throw new RoomNotFoundError('Room not found')
        return (this.db.prepare('SELECT * FROM room_native_task_reservations WHERE room_id=? ORDER BY created_at DESC LIMIT 500').all(roomId) as ReservationRow[]).map(mapReservation)
    }

    listMemberOperations(namespace:string, roomId:string) {
        this.listReservations(namespace,roomId)
        return this.db.prepare(`SELECT command_id commandId,member_id memberId,expected_epoch controlEpoch,action,state,updated_at updatedAt
            FROM room_native_member_operations WHERE room_id=? ORDER BY created_at DESC LIMIT 500`).all(roomId)
    }

    memberOperation(namespace:string,roomId:string,commandId:string) {
        this.listReservations(namespace,roomId)
        return this.db.prepare('SELECT member_id memberId,expected_epoch controlEpoch,action,state FROM room_native_member_operations WHERE room_id=? AND command_id=?')
            .get(roomId,commandId) as {memberId:string;controlEpoch:number;action:'stop'|'archive'|'remove';state:string}|null
    }

    pendingMemberOperation(namespace:string,roomId:string,memberId:string) {
        this.listReservations(namespace,roomId)
        return this.db.prepare("SELECT command_id commandId FROM room_native_member_operations WHERE room_id=? AND member_id=? AND state!='stopped' ORDER BY created_at DESC LIMIT 1")
            .get(roomId,memberId) as {commandId:string}|null
    }

    /** Management follows the current Room role; creator identity remains audit evidence. */
    managedAgent(namespace:string,roomId:string,managerId:string,handle:string,delegatedOnly=true) {
        if (!this.db.prepare('SELECT 1 FROM room_rooms WHERE namespace=? AND id=? AND manager_member_id=?')
            .get(namespace,roomId,managerId)) throw new RoomAuthorizationError('Current Room Manager required')
        const rows=this.db.prepare(`SELECT n.*,COALESCE(m.display_name,n.display_name) current_name
            FROM room_native_task_reservations n JOIN room_rooms r ON r.id=n.room_id
            LEFT JOIN room_members m ON m.id=n.member_id AND m.room_id=n.room_id
            WHERE r.namespace=? AND n.room_id=? ORDER BY n.target_control_epoch DESC,n.created_at DESC`).all(namespace,roomId) as (ReservationRow&{current_name:string})[]
        const match=rows.find(r=>r.current_name.trim().toLocaleLowerCase().replace(/\s+/g,'-')===handle.replace(/^@/,'').toLocaleLowerCase())
        if(!match)throw new RoomNotFoundError('Agent handle not found in this Room')
        const creator=rows.filter(r=>r.member_id===match.member_id).at(-1)!
        const managerCreator = this.db.prepare(`SELECT 1 FROM room_events WHERE room_id=? AND (
            (kind='room_created' AND json_extract(payload_json,'$.managerMemberId')=?) OR
            (kind='manager_transferred' AND (json_extract(payload_json,'$.previousManagerId')=? OR json_extract(payload_json,'$.managerMemberId')=?))) LIMIT 1`)
            .get(roomId,creator.manager_member_id,creator.manager_member_id,creator.manager_member_id)
        const lifecycle = this.getAgentProfile(namespace, roomId, match.member_id)?.lifecycle ?? match.lifecycle
        if(lifecycle!=='task'||match.member_id===managerId||match.agent_role!=='worker'||
            (delegatedOnly&&(creator.owner_user_id!==null||creator.lifecycle!=='task'||!managerCreator)))
            throw new RoomAuthorizationError('Current Manager may manage only Room-delegated temporary Agents; standing Agents and the Manager are owner-managed')
        return mapReservation(match)
    }

    /** Enrollment may be unfinished; only the attested original launch can
     * substitute for the deliberately empty member.session_id during removal. */
    private assertUnenrolledStopReceipt(request: RoomNativeStopRequest): void {
        if (!request.launch) throw new RoomConflictError('Native stop has no launch identity')
        const launch = request.launch
        const row = this.db.prepare(`SELECT n.* FROM room_native_task_reservations n
            JOIN room_rooms r ON r.id=n.room_id
            WHERE r.namespace=? AND n.room_id=? AND n.command_id=? AND n.member_id=?`)
            .get(launch.namespace, launch.roomId, launch.commandId, launch.memberId) as ReservationRow | undefined
        if (!row || !['active', 'completed'].includes(row.state) || row.target_control_epoch !== request.controlEpoch ||
            row.hapi_session_id !== request.hapiSessionId || row.native_session_key !== request.nativeSessionKey ||
            row.provider_store_fingerprint !== request.providerStoreFingerprint || row.runner_generation !== request.runnerGeneration ||
            row.launch_nonce !== launch.launchNonce || row.provider !== launch.provider || row.workspace !== launch.workspace ||
            row.machine_id !== launch.machineId || row.resume_session_id !== (launch.resume?.nativeSessionId ?? null) ||
            row.resume_store_fingerprint !== (launch.resume?.providerStoreFingerprint ?? null))
            throw new RoomConflictError('Native removal launch receipt changed')
        this.assertHapiSessionBinding(launch.namespace, { ...launch,
            hapiSessionId: request.hapiSessionId, nativeSessionKey: request.nativeSessionKey,
            providerStoreFingerprint: request.providerStoreFingerprint, runnerGeneration: request.runnerGeneration })
    }

    inspectMemberStop(namespace: string, roomId: string, ownerUserId: number, memberId: string,
        commandId: string, expectedControlEpoch: number, allowArchivedRoomForPurge=false): { request: RoomNativeStopRequest; state: string } {
        const room = this.db.prepare('SELECT owner_user_id,lifecycle_state FROM room_rooms WHERE namespace=? AND id=?')
            .get(namespace, roomId) as { owner_user_id: number; lifecycle_state: string } | undefined
        if (!room) throw new RoomNotFoundError('Room not found')
        if (room.owner_user_id !== ownerUserId) throw new RoomAuthorizationError('Room owner required')
        if (room.lifecycle_state !== 'active' && !(allowArchivedRoomForPurge&&room.lifecycle_state==='deleted')) throw new RoomConflictError('Room is not active')
        const op = this.db.prepare('SELECT member_id,expected_epoch,state,request_json FROM room_native_member_operations WHERE room_id=? AND command_id=?')
            .get(roomId, commandId) as { member_id: string; expected_epoch: number; state: string; request_json: string } | undefined
        if (!op || op.member_id !== memberId) throw new RoomNotFoundError('Stop operation not found')
        if (op.expected_epoch !== expectedControlEpoch) throw new RoomConflictError('Stop operation epoch changed')
        const member = this.db.prepare('SELECT control_epoch,session_id FROM room_members WHERE room_id=? AND id=?')
            .get(roomId, memberId) as { control_epoch: number; session_id: string | null } | undefined
        const request = JSON.parse(op.request_json) as RoomNativeStopRequest
        if (!member || (member.session_id !== null && member.session_id !== request.hapiSessionId) ||
            member.control_epoch !== expectedControlEpoch + (op.state === 'stopped' ? 1 : 0))
            throw new RoomConflictError('Native member changed since this stop operation')
        if (member.session_id === null) this.assertUnenrolledStopReceipt(request)
        return { request, state: op.state }
    }

    reserveMemberStop(namespace:string,roomId:string,ownerUserId:number,memberId:string,
        input:{commandId:string;expectedControlEpoch:number;action:'stop'|'remove'|'archive';allowArchivedRoomForPurge?:boolean;allowCompletedOfflineReceipt?:boolean}):{request:RoomNativeStopRequest;state:string;action:'stop'|'remove'|'archive'} {
        return this.db.transaction(()=> {
            const room=this.db.prepare('SELECT owner_user_id,lifecycle_state FROM room_rooms WHERE namespace=? AND id=?').get(namespace,roomId) as {owner_user_id:number;lifecycle_state:string}|undefined
            if(!room)throw new RoomNotFoundError('Room not found')
            if(room.owner_user_id!==ownerUserId)throw new RoomAuthorizationError('Room owner required')
            if(room.lifecycle_state!=='active' && !(input.allowArchivedRoomForPurge &&
                input.action==='stop' && room.lifecycle_state==='deleted'))
                throw new RoomConflictError('Room is not active')
            const prior=this.db.prepare('SELECT * FROM room_native_member_operations WHERE room_id=? AND command_id=?').get(roomId,input.commandId) as {member_id:string;expected_epoch:number;action:'stop'|'remove'|'archive';state:string;request_json:string}|undefined
            if(prior) {
                if(prior.member_id!==memberId||prior.expected_epoch!==input.expectedControlEpoch||prior.action!==input.action)
                    throw new RoomConflictError('Native stop command was used for a different target or action')
                return {request:JSON.parse(prior.request_json) as RoomNativeStopRequest,state:prior.state,action:prior.action}
            }
            const member=this.db.prepare('SELECT * FROM room_members WHERE id=? AND room_id=?').get(memberId,roomId) as {execution_backend:string;origin:string;kind:string;control_epoch:number;session_id:string|null;state:string}|undefined
            if(!member||member.execution_backend!=='native-hapi'||member.origin!=='owned')throw new RoomConflictError('Only an exact Room-owned native member can be stopped here')
            if(member.control_epoch!==input.expectedControlEpoch||member.state==='removed')throw new RoomConflictError('Native member identity or epoch changed')
            if(input.action==='remove'&&member.kind==='manager')throw new RoomConflictError('Manager cannot be removed')
            const unsettled=this.db.prepare("SELECT command_id FROM room_native_member_operations WHERE room_id=? AND member_id=? AND state!='stopped' ORDER BY created_at DESC LIMIT 1")
                .get(roomId,memberId) as {command_id:string}|undefined
            if(unsettled) {
                if((input.action==='archive'||input.action==='remove')&&member.kind==='manager')throw new RoomConflictError('Manager cannot be archived or removed')
                const existing=this.inspectMemberStop(namespace,roomId,ownerUserId,memberId,unsettled.command_id,input.expectedControlEpoch,input.allowArchivedRoomForPurge)
                const action=this.db.prepare('SELECT action FROM room_native_member_operations WHERE room_id=? AND command_id=?')
                    .get(roomId,unsettled.command_id) as {action:'stop'|'remove'|'archive'}
                return {...existing,action:action.action}
            }
            if(input.action==='archive') {
                if(member.kind==='manager')throw new RoomConflictError('Manager cannot be archived')
                const profile=this.db.prepare('SELECT archived_at FROM room_native_agent_profiles WHERE room_id=? AND member_id=?')
                    .get(roomId,memberId) as {archived_at:number|null}|undefined
                if(!profile)throw new RoomConflictError('Agent has no native profile')
            }
            let row=this.db.prepare("SELECT * FROM room_native_task_reservations WHERE room_id=? AND member_id=? AND state='active'").get(roomId,memberId) as ReservationRow|undefined
            if(!row&&input.allowCompletedOfflineReceipt&&member.state==='offline'&&
                !this.db.prepare(`SELECT 1 FROM room_native_task_reservations WHERE room_id=? AND member_id=?
                    AND state IN ('reserved','starting','unknown_attempt','cancel_requested','settling','blocked') LIMIT 1`).get(roomId,memberId))
                row=this.db.prepare(`SELECT * FROM room_native_task_reservations WHERE room_id=? AND member_id=?
                    AND state='completed' ORDER BY updated_at DESC LIMIT 1`).get(roomId,memberId) as ReservationRow|undefined
            if(!row||!row.hapi_session_id||(member.session_id!==null?row.hapi_session_id!==member.session_id:
                input.action!=='remove'||member.state!=='enrollment-needed')||!row.native_session_key||!row.provider_store_fingerprint||!row.machine_id||!row.runner_generation)
                throw new RoomConflictError('Native member has no attested launch receipt')
            const r=mapReservation(row)
            const request:RoomNativeStopRequest={operationId:input.commandId,controlEpoch:member.control_epoch,
                launch:{namespace,roomId,commandId:r.commandId,memberId,launchNonce:r.launchNonce,provider:r.provider,workspace:r.workspace,machineId:row.machine_id,...(r.resume?{resume:r.resume}:{})},
                hapiSessionId:row.hapi_session_id!,nativeSessionKey:row.native_session_key,providerStoreFingerprint:row.provider_store_fingerprint,runnerGeneration:row.runner_generation}
            if(member.session_id===null)this.assertUnenrolledStopReceipt(request)
            const now=Date.now()
            this.db.prepare("INSERT INTO room_native_member_operations VALUES (?,?,?,?,?,'waiting',?,?,?)")
                .run(roomId,input.commandId,memberId,input.expectedControlEpoch,input.action,JSON.stringify(request),now,now)
            // Fence new claims before checking already-running external effects.
            this.db.prepare("UPDATE room_members SET automation_held=1,state='held',updated_at=? WHERE id=?").run(now,memberId)
            this.db.prepare("UPDATE room_native_manager_leases SET state='held',updated_at=? WHERE member_id=?").run(now,memberId)
            return {request,state:'waiting',action:input.action}
        })()
    }

    beginMemberStop(roomId:string,commandId:string):boolean {
        return this.db.transaction(()=> {
            const op=this.db.prepare('SELECT member_id,state FROM room_native_member_operations WHERE room_id=? AND command_id=?').get(roomId,commandId) as {member_id:string;state:string}|undefined
            if(!op||op.state!=='waiting')return false
            if(this.db.prepare("SELECT 1 FROM room_deliveries WHERE room_id=? AND member_id=? AND state='sending'").get(roomId,op.member_id))return false
            this.db.prepare("UPDATE room_native_member_operations SET state='stopping',updated_at=? WHERE room_id=? AND command_id=?").run(Date.now(),roomId,commandId)
            return true
        })()
    }

    finishMemberStop(roomId:string,commandId:string,state:'stopped'|'unknown'):void {
        this.db.transaction(()=> {
            const op=this.db.prepare('SELECT * FROM room_native_member_operations WHERE room_id=? AND command_id=?').get(roomId,commandId) as {member_id:string;expected_epoch:number;action:string;state:string}|undefined
            if(!op||op.state==='stopped')return
            if(!['stopping','unknown'].includes(op.state))throw new RoomConflictError('Stop operation was not dispatched')
            const now=Date.now()
            this.db.prepare('UPDATE room_native_member_operations SET state=?,updated_at=? WHERE room_id=? AND command_id=?').run(state,now,roomId,commandId)
            if(state!=='stopped')return
            const changed=this.db.prepare(`UPDATE room_members SET state=?,automation_held=1,control_epoch=control_epoch+1,updated_at=?
                WHERE id=? AND room_id=? AND control_epoch=?`).run(op.action==='remove'?'removed':'offline',now,op.member_id,roomId,op.expected_epoch)
            if(changed.changes!==1)throw new RoomConflictError('Stopped native member epoch changed before settlement')
            this.db.prepare("UPDATE room_native_task_reservations SET state='completed',updated_at=? WHERE room_id=? AND member_id=? AND state='active'").run(now,roomId,op.member_id)
            this.db.prepare('UPDATE room_worker_credentials SET revoked_at=? WHERE member_id=? AND revoked_at IS NULL').run(now,op.member_id)
            this.db.prepare("UPDATE room_native_manager_leases SET state='revoked',updated_at=? WHERE member_id=?").run(now,op.member_id)
            if(op.action==='archive')this.db.prepare(`UPDATE room_native_agent_profiles
                SET archived_at=?,archive_command_id=?,restore_command_id=NULL,updated_at=?
                WHERE room_id=? AND member_id=? AND archived_at IS NULL`).run(now,commandId,now,roomId,op.member_id)
            if(op.action==='remove')this.db.prepare('DELETE FROM room_pi_connections WHERE room_id=? AND member_id=?').run(roomId,op.member_id)
            if(op.action==='remove'||op.action==='archive')this.db.prepare("UPDATE room_deliveries SET state='canceled',last_error=?,updated_at=? WHERE room_id=? AND member_id=? AND state='pending'")
                .run(op.action==='archive'?'Agent archived after exact native stop':'Member removed after exact native stop',now,roomId,op.member_id)
            if(op.action==='archive'||op.action==='remove')this.recordArchive(roomId,commandId,{
                action:op.action==='archive'?'Task Agent archived':'Agent removed',memberId:op.member_id,
                controlEpoch:op.expected_epoch+1,stopped:true})
            this.db.prepare('UPDATE room_rooms SET roster_version=roster_version+1 WHERE id=?').run(roomId)
        })()
    }

    /** A profile row is added only after an exact native Runner binding is admitted. */
    getAgentProfile(namespace: string, roomId: string, memberId: string):
        { lifecycle: 'permanent' | 'task'; revision: number; contextPolicy: RoomContextPolicy; archivedAt:number|null } | null {
        const row = this.db.prepare(`SELECT p.lifecycle,p.context_policy_revision,p.context_policy_json,p.archived_at
            FROM room_native_agent_profiles p JOIN room_rooms r ON r.id=p.room_id
            JOIN room_members m ON m.id=p.member_id AND m.room_id=p.room_id
            WHERE r.namespace=? AND p.room_id=? AND p.member_id=? AND m.state!='removed'`)
            .get(namespace, roomId, memberId) as {
                lifecycle: 'permanent' | 'task'; context_policy_revision: number; context_policy_json: string;archived_at:number|null
            } | undefined
        return row ? { lifecycle: row.lifecycle, revision: row.context_policy_revision,archivedAt:row.archived_at,
            contextPolicy: RoomContextPolicySchema.parse(JSON.parse(row.context_policy_json)) } : null
    }

    setAgentLifecycle(namespace: string, roomId: string, ownerUserId: number, memberId: string, input: {
        lifecycle: RoomNativeTaskReservation['lifecycle']; expectedControlEpoch: number; expectedRosterVersion: number
    }) {
        return this.db.transaction(() => {
            const room = this.db.prepare(`SELECT owner_user_id, manager_member_id, lifecycle_state, roster_version
                FROM room_rooms WHERE namespace=? AND id=?`).get(namespace, roomId) as {
                    owner_user_id: number; manager_member_id: string; lifecycle_state: string; roster_version: number
                } | undefined
            if (!room) throw new RoomNotFoundError('Room not found')
            if (room.owner_user_id !== ownerUserId) throw new RoomAuthorizationError('Room owner required')
            if (room.lifecycle_state !== 'active') throw new RoomConflictError('Room is not active')
            const member = this.db.prepare(`SELECT kind, state, control_epoch, session_id FROM room_members
                WHERE room_id=? AND id=? AND origin='owned' AND execution_backend='native-hapi' AND state!='removed'`)
                .get(roomId, memberId) as { kind: string; state: string; control_epoch: number; session_id: string | null } | undefined
            const profile = this.getAgentProfile(namespace, roomId, memberId)
            if (!member?.session_id || !profile || profile.archivedAt !== null ||
                member.kind === 'manager' || memberId === room.manager_member_id)
                throw new RoomConflictError('Choose an enrolled, unarchived Agent that is not the Room Manager')
            if (member.control_epoch !== input.expectedControlEpoch || room.roster_version !== input.expectedRosterVersion)
                throw new RoomConflictError('Room members changed. Refresh before changing the Agent type.')
            if (profile.lifecycle === input.lifecycle) return { lifecycle: profile.lifecycle, rosterVersion: room.roster_version }
            const unsettledLaunch = this.db.prepare(`SELECT 1 FROM room_native_task_reservations
                WHERE room_id=? AND member_id=? AND state NOT IN ('completed','failed')
                AND NOT (state='active' AND hapi_session_id IS ? AND enrollment_epoch IS ?)`)
                .get(roomId, memberId, member.session_id, member.control_epoch)
            if (!['ready', 'busy', 'held', 'offline'].includes(member.state) || unsettledLaunch ||
                this.pendingMemberOperation(namespace, roomId, memberId))
                throw new RoomConflictError('Settle the current Agent operation before changing its type')
            this.db.prepare('UPDATE room_native_agent_profiles SET lifecycle=?,updated_at=MAX(updated_at,?) WHERE room_id=? AND member_id=?')
                .run(input.lifecycle, Date.now(), roomId, memberId)
            this.db.prepare('UPDATE room_rooms SET roster_version=roster_version+1 WHERE id=?').run(roomId)
            return { lifecycle: input.lifecycle, rosterVersion: room.roster_version + 1 }
        })()
    }

    /** Read only the policy belonging to this exact namespace/HAPI/native binding. */
    getSessionContextPolicy(namespace: string, sessionId: string) {
        const row = this.db.prepare(`SELECT n.native_session_key,p.context_policy_revision,p.context_policy_json
            FROM room_native_agent_profiles p JOIN room_rooms r ON r.id=p.room_id
            JOIN room_members m ON m.id=p.member_id AND m.room_id=p.room_id
            JOIN room_native_task_reservations n ON n.member_id=m.id AND n.room_id=m.room_id
            WHERE r.namespace=? AND m.session_id=? AND n.hapi_session_id=m.session_id
            AND n.provider='codex' AND n.native_session_key IS NOT NULL
            AND m.state!='removed' AND p.archived_at IS NULL AND r.lifecycle_state='active'`)
            .get(namespace, sessionId) as { native_session_key: string; context_policy_revision: number; context_policy_json: string } | undefined
        return row ? { nativeSessionId: row.native_session_key, revision: row.context_policy_revision,
            policy: RoomContextPolicySchema.parse(JSON.parse(row.context_policy_json)) } : null
    }

    /** Task archival pauses Room participation without ending the native conversation. */
    archiveTaskAgent(namespace:string,roomId:string,ownerUserId:number,memberId:string,
        commandId:string,expectedEpoch:number):{archived:boolean;controlEpoch:number} {
        return this.db.transaction(()=> {
            const room=this.db.prepare('SELECT owner_user_id,lifecycle_state FROM room_rooms WHERE namespace=? AND id=?')
                .get(namespace,roomId) as {owner_user_id:number;lifecycle_state:string}|undefined
            if(!room)throw new RoomNotFoundError('Room not found')
            if(room.owner_user_id!==ownerUserId)throw new RoomAuthorizationError('Room owner required')
            if(room.lifecycle_state!=='active')throw new RoomConflictError('Room is not active')
            const member=this.db.prepare('SELECT state,control_epoch,kind,execution_backend FROM room_members WHERE room_id=? AND id=?')
                .get(roomId,memberId) as {state:string;control_epoch:number;kind:string;execution_backend:string}|undefined
            const profile=this.db.prepare('SELECT lifecycle,archived_at,archive_command_id,updated_at FROM room_native_agent_profiles WHERE room_id=? AND member_id=?')
                .get(roomId,memberId) as {lifecycle:string;archived_at:number|null;archive_command_id:string|null;updated_at:number}|undefined
            if(!member||member.kind==='manager'||member.execution_backend!=='native-hapi'||member.state==='removed'||
                member.control_epoch!==expectedEpoch||profile?.lifecycle!=='task')
                throw new RoomConflictError('Exact task Agent identity and epoch required')
            const prior=this.db.prepare('SELECT kind,payload_json FROM room_events WHERE room_id=? AND command_id=?').get(roomId,commandId) as {kind:string;payload_json:string}|undefined
            if(prior){const p=JSON.parse(prior.payload_json);if(prior.kind!=='member_controlled'||p.action!=='Task Agent archived'||p.memberId!==memberId||p.controlEpoch!==expectedEpoch)throw new RoomConflictError('Archive operation identity changed');if(profile.archived_at!==p.archivedAt)throw new RoomConflictError('This archive was already restored; use a new operation');return {archived:false,controlEpoch:member.control_epoch}}
            if(profile.archived_at!==null){this.recordArchive(roomId,commandId,{action:'Task Agent archived',memberId,controlEpoch:expectedEpoch,archivedAt:profile.archived_at});return {archived:false,controlEpoch:member.control_epoch}}
            if(profile.archive_command_id===commandId)throw new RoomConflictError('This archive was already restored; use a new operation')
            if(this.db.prepare("SELECT 1 FROM room_deliveries WHERE room_id=? AND member_id=? AND state='sending'").get(roomId,memberId))
                throw new RoomConflictError('A message is still being delivered. Archive after it settles.')
            if(this.db.prepare("SELECT 1 FROM room_native_member_operations WHERE room_id=? AND member_id=? AND state!='stopped'").get(roomId,memberId))
                throw new RoomConflictError('Inspect the unsettled stop before archiving')
            const now=Math.max(Date.now(),profile.updated_at+1)
            this.db.prepare('UPDATE room_native_agent_profiles SET archived_at=?,archive_command_id=?,restore_command_id=NULL,updated_at=? WHERE room_id=? AND member_id=?')
                .run(now,commandId,now,roomId,memberId)
            this.db.prepare("UPDATE room_deliveries SET state='canceled',last_error='Task Agent archived; queued input will not be replayed',updated_at=? WHERE room_id=? AND member_id=? AND state='pending'")
                .run(now,roomId,memberId)
            this.db.prepare('UPDATE room_rooms SET roster_version=roster_version+1 WHERE id=?').run(roomId)
            this.recordArchive(roomId,commandId,{action:'Task Agent archived',memberId,controlEpoch:expectedEpoch,archivedAt:now})
            return {archived:true,controlEpoch:member.control_epoch}
        })()
    }

    /** Restoring visibility never starts a provider process or releases owner control. */
    restoreArchivedAgent(namespace:string,roomId:string,ownerUserId:number,memberId:string,
        commandId:string,expectedEpoch:number,expectedArchivedAt?:number):{restored:boolean;controlEpoch:number} {
        return this.db.transaction(()=> {
            const room=this.db.prepare('SELECT owner_user_id,lifecycle_state FROM room_rooms WHERE namespace=? AND id=?')
                .get(namespace,roomId) as {owner_user_id:number;lifecycle_state:string}|undefined
            if(!room)throw new RoomNotFoundError('Room not found')
            if(room.owner_user_id!==ownerUserId)throw new RoomAuthorizationError('Room owner required')
            if(room.lifecycle_state!=='active')throw new RoomConflictError('Room is not active')
            const member=this.db.prepare('SELECT control_epoch,state,execution_backend,origin,kind FROM room_members WHERE room_id=? AND id=?')
                .get(roomId,memberId) as {control_epoch:number;state:string;execution_backend:string;origin:string;kind:string}|undefined
            const profile=this.db.prepare('SELECT lifecycle,archived_at,archive_command_id,restore_command_id FROM room_native_agent_profiles WHERE room_id=? AND member_id=?')
                .get(roomId,memberId) as {lifecycle:string;archived_at:number|null;archive_command_id:string|null;restore_command_id:string|null}|undefined
            if(!member||!profile||member.execution_backend!=='native-hapi'||member.origin!=='owned')
                throw new RoomConflictError('Exact native Agent profile required')
            if(member.kind==='manager')throw new RoomConflictError('Manager cannot be restored as an archived Agent')
            if(profile.lifecycle==='task'){const prior=this.db.prepare('SELECT kind,payload_json FROM room_events WHERE room_id=? AND command_id=?').get(roomId,commandId) as {kind:string;payload_json:string}|undefined;if(prior){const p=JSON.parse(prior.payload_json);if(prior.kind!=='member_controlled'||p.action!=='Task Agent restored'||p.memberId!==memberId||p.controlEpoch!==expectedEpoch||p.archivedAt!==expectedArchivedAt||member.control_epoch!==expectedEpoch||profile.archived_at!==null)throw new RoomConflictError('Archived Agent identity or epoch changed');return {restored:false,controlEpoch:member.control_epoch}}}
            if(profile.restore_command_id===commandId&&profile.archived_at===null&&member.control_epoch===expectedEpoch)
                return {restored:false,controlEpoch:member.control_epoch}
            if(member.control_epoch!==expectedEpoch||member.state==='removed'||
                (profile.lifecycle!=='task'&&member.state!=='offline')||profile.archived_at===null||
                (expectedArchivedAt!==undefined&&profile.archived_at!==expectedArchivedAt))
                throw new RoomConflictError('Archived Agent identity or epoch changed')
            if(this.db.prepare("SELECT 1 FROM room_native_member_operations WHERE room_id=? AND member_id=? AND state!='stopped'").get(roomId,memberId))
                throw new RoomConflictError('Inspect the unsettled stop before restoring')
            if(this.db.prepare("SELECT 1 FROM room_deliveries WHERE room_id=? AND member_id=? AND state='sending'").get(roomId,memberId))
                throw new RoomConflictError('Agent still has a sending delivery')
            const now=Math.max(Date.now(),profile.archived_at+1)
            this.db.prepare('UPDATE room_native_agent_profiles SET archived_at=NULL,restore_command_id=?,updated_at=? WHERE room_id=? AND member_id=?')
                .run(commandId,now,roomId,memberId)
            this.db.prepare('UPDATE room_rooms SET roster_version=roster_version+1 WHERE id=?').run(roomId)
            if(profile.lifecycle==='task')this.recordArchive(roomId,commandId,{action:'Task Agent restored',memberId,controlEpoch:expectedEpoch,archivedAt:profile.archived_at})
            return {restored:true,controlEpoch:member.control_epoch}
        })()
    }

    /** A previously verified stop can be archived without dispatching a second stop. */
    archiveStoppedAgent(namespace:string,roomId:string,ownerUserId:number,memberId:string,
        commandId:string,expectedEpoch:number):{archived:boolean;controlEpoch:number} {
        return this.db.transaction(()=> {
            const room=this.db.prepare('SELECT owner_user_id,lifecycle_state FROM room_rooms WHERE namespace=? AND id=?')
                .get(namespace,roomId) as {owner_user_id:number;lifecycle_state:string}|undefined
            if(!room)throw new RoomNotFoundError('Room not found')
            if(room.owner_user_id!==ownerUserId)throw new RoomAuthorizationError('Room owner required')
            if(room.lifecycle_state!=='active')throw new RoomConflictError('Room is not active')
            const member=this.db.prepare('SELECT control_epoch,state,execution_backend,origin,automation_held,kind FROM room_members WHERE room_id=? AND id=?')
                .get(roomId,memberId) as {control_epoch:number;state:string;execution_backend:string;origin:string;automation_held:number;kind:string}|undefined
            const profile=this.db.prepare('SELECT archived_at,archive_command_id FROM room_native_agent_profiles WHERE room_id=? AND member_id=?')
                .get(roomId,memberId) as {archived_at:number|null;archive_command_id:string|null}|undefined
            if(!member||!profile||member.execution_backend!=='native-hapi'||member.origin!=='owned')
                throw new RoomConflictError('Exact native Agent profile required')
            if(member.kind==='manager')throw new RoomConflictError('Manager cannot be archived')
            if(profile.archive_command_id===commandId&&profile.archived_at!==null&&member.control_epoch===expectedEpoch)
                return {archived:false,controlEpoch:member.control_epoch}
            this.assertAttemptsSettled(roomId,memberId)
            if(profile.archived_at!==null&&member.control_epoch===expectedEpoch&&member.state==='offline'&&member.automation_held&&
                this.db.prepare("SELECT 1 FROM room_native_member_operations WHERE room_id=? AND member_id=? AND state='stopped' AND expected_epoch=?").get(roomId,memberId,expectedEpoch-1))
                return {archived:false,controlEpoch:member.control_epoch}
            if(member.control_epoch!==expectedEpoch||member.state!=='offline'||!member.automation_held||profile.archived_at!==null)
                throw new RoomConflictError('Agent is not precisely stopped at this epoch')
            if(!this.db.prepare("SELECT 1 FROM room_native_member_operations WHERE room_id=? AND member_id=? AND state='stopped' AND expected_epoch=?")
                .get(roomId,memberId,expectedEpoch-1))
                throw new RoomConflictError('Previous native process exit is not verified')
            if(this.db.prepare("SELECT 1 FROM room_deliveries WHERE room_id=? AND member_id=? AND state='sending'").get(roomId,memberId))
                throw new RoomConflictError('Agent still has a sending delivery')
            const now=Date.now()
            this.db.prepare('UPDATE room_native_agent_profiles SET archived_at=?,archive_command_id=?,restore_command_id=NULL,updated_at=? WHERE room_id=? AND member_id=?')
                .run(now,commandId,now,roomId,memberId)
            this.db.prepare("UPDATE room_deliveries SET state='canceled',last_error='Agent archived after verified stop',updated_at=? WHERE room_id=? AND member_id=? AND state='pending'")
                .run(now,roomId,memberId)
            this.db.prepare('UPDATE room_rooms SET roster_version=roster_version+1 WHERE id=?').run(roomId)
            this.recordArchive(roomId,commandId,{action:'Agent archived',memberId,controlEpoch:expectedEpoch,stopped:true})
            return {archived:true,controlEpoch:member.control_epoch}
        })()
    }

    /** A stopped Agent can leave the roster without starting a provider or losing Room history. */
    removeStoppedAgent(namespace:string,roomId:string,ownerUserId:number,memberId:string,
        commandId:string,expectedEpoch:number):{removed:boolean} {
        return this.db.transaction(()=> {
            const room=this.db.prepare('SELECT owner_user_id,lifecycle_state FROM room_rooms WHERE namespace=? AND id=?')
                .get(namespace,roomId) as {owner_user_id:number;lifecycle_state:string}|undefined
            if(!room)throw new RoomNotFoundError('Room not found')
            if(room.owner_user_id!==ownerUserId)throw new RoomAuthorizationError('Room owner required')
            if(room.lifecycle_state!=='active')throw new RoomConflictError('Room is not active')
            const prior=this.db.prepare('SELECT member_id,expected_epoch,action,state FROM room_native_member_operations WHERE room_id=? AND command_id=?')
                .get(roomId,commandId) as {member_id:string;expected_epoch:number;action:string;state:string}|undefined
            if(prior) {
                if(prior.member_id!==memberId||prior.expected_epoch!==expectedEpoch||prior.action!=='remove'||prior.state!=='stopped')
                    throw new RoomConflictError('Remove command identity changed')
                return {removed:false}
            }
            const member=this.db.prepare('SELECT control_epoch,state,execution_backend,origin,automation_held,kind FROM room_members WHERE room_id=? AND id=?')
                .get(roomId,memberId) as {control_epoch:number;state:string;execution_backend:string;origin:string;automation_held:number;kind:string}|undefined
            if(!member||member.kind==='manager'||member.execution_backend!=='native-hapi'||member.origin!=='owned'||
                member.control_epoch!==expectedEpoch||member.state!=='offline'||!member.automation_held)
                throw new RoomConflictError('Only an exact stopped Room-owned Agent can be removed')
            this.assertAttemptsSettled(roomId,memberId)
            if(!this.db.prepare('SELECT 1 FROM room_native_agent_profiles WHERE room_id=? AND member_id=?').get(roomId,memberId)||
                !this.db.prepare("SELECT 1 FROM room_native_member_operations WHERE room_id=? AND member_id=? AND state='stopped' AND expected_epoch=?")
                    .get(roomId,memberId,expectedEpoch-1))
                throw new RoomConflictError('Previous native process exit is not verified')
            if(this.db.prepare("SELECT 1 FROM room_deliveries WHERE room_id=? AND member_id=? AND state='sending'").get(roomId,memberId))
                throw new RoomConflictError('Agent still has a sending delivery')
            const now=Date.now()
            this.db.prepare("INSERT INTO room_native_member_operations VALUES (?,?,?,?,'remove','stopped','{}',?,?)")
                .run(roomId,commandId,memberId,expectedEpoch,now,now)
            this.db.prepare("UPDATE room_members SET state='removed',automation_held=1,control_epoch=control_epoch+1,updated_at=? WHERE room_id=? AND id=? AND control_epoch=?")
                .run(now,roomId,memberId,expectedEpoch)
            this.db.prepare("UPDATE room_deliveries SET state='canceled',last_error='Member removed after verified stop',updated_at=? WHERE room_id=? AND member_id=? AND state='pending'")
                .run(now,roomId,memberId)
            this.db.prepare('UPDATE room_worker_credentials SET revoked_at=? WHERE member_id=? AND revoked_at IS NULL').run(now,memberId)
            this.db.prepare('DELETE FROM room_pi_connections WHERE room_id=? AND member_id=?').run(roomId,memberId)
            this.db.prepare('UPDATE room_rooms SET roster_version=roster_version+1 WHERE id=?').run(roomId)
            this.recordArchive(roomId,commandId,{action:'Agent removed',memberId,controlEpoch:expectedEpoch+1,stopped:true})
            return {removed:true}
        })()
    }

    /** Only the Room owner can set a native Agent's compaction policy. */
    setAgentContextPolicy(namespace: string, roomId: string, ownerUserId: number,
        memberId: string, expectedRevision: number, proposed: RoomContextPolicy):
        { revision: number; contextPolicy: RoomContextPolicy } {
        const contextPolicy = RoomContextPolicySchema.parse(proposed)
        return this.db.transaction(() => {
            const room = this.db.prepare('SELECT owner_user_id,lifecycle_state FROM room_rooms WHERE namespace=? AND id=?')
                .get(namespace, roomId) as { owner_user_id: number; lifecycle_state: string } | undefined
            if (!room) throw new RoomNotFoundError('Room not found')
            if (room.owner_user_id !== ownerUserId) throw new RoomAuthorizationError('Only the Room owner can set Agent context policy')
            if (room.lifecycle_state !== 'active') throw new RoomConflictError('Room is not active')
            const current = this.getAgentProfile(namespace, roomId, memberId)
            if (!current)
                throw new RoomConflictError('Member is not a bound native agent')
            if (current.revision !== expectedRevision)
                throw new RoomConflictError('Context policy changed', current)
            this.db.prepare(`UPDATE room_native_agent_profiles SET context_policy_json=?,
                context_policy_revision=?,updated_at=? WHERE room_id=? AND member_id=?`)
                .run(JSON.stringify(contextPolicy), expectedRevision + 1, Date.now(), roomId, memberId)
            return { revision: expectedRevision + 1, contextPolicy }
        })()
    }

    /** On Hub startup, an unfinished external launch is unknown, never fresh. */
    quarantineUnsettledStarts(): number {
        this.db.prepare("UPDATE room_native_member_operations SET state='unknown',updated_at=? WHERE state='stopping'").run(Date.now())
        return this.db.prepare(`UPDATE room_native_task_reservations
            SET state='unknown_attempt',updated_at=? WHERE state='starting'`)
            .run(Date.now()).changes
    }

    getDelegationPolicy(namespace: string, roomId: string): { revision: number; policy: RoomTaskDelegationPolicy } {
        const room = this.db.prepare('SELECT 1 FROM room_rooms WHERE namespace=? AND id=?').get(namespace, roomId)
        if (!room) throw new RoomNotFoundError('Room not found')
        const row = this.db.prepare('SELECT revision,policy_json FROM room_native_delegation_policies WHERE room_id=?')
            .get(roomId) as PolicyRow | undefined
        return row ? { revision: row.revision, policy: {
            ...RoomTaskDelegationPolicySchema.parse(JSON.parse(row.policy_json)),
            maxConcurrent: null, maxPerAssignment: null, maxTotal: null
        } } :
            { revision: 0, policy: { ...ROOM_DEFAULT_DELEGATION_POLICY, allowedProviders: [...ROOM_DEFAULT_DELEGATION_POLICY.allowedProviders], allowedWorkspaceRoots: [...ROOM_DEFAULT_DELEGATION_POLICY.allowedWorkspaceRoots] } }
    }

    /** Owner-only CAS; changing the policy invalidates outstanding Manager admissions. */
    setDelegationPolicy(namespace: string, roomId: string, ownerUserId: number,
        expectedRevision: number, proposed: RoomTaskDelegationPolicy): { revision: number; policy: RoomTaskDelegationPolicy } {
        const policy = canonicalPolicy(proposed)
        return this.db.transaction(() => {
            const room = this.db.prepare('SELECT owner_user_id,lifecycle_state FROM room_rooms WHERE namespace=? AND id=?')
                .get(namespace, roomId) as { owner_user_id: number; lifecycle_state: string } | undefined
            if (!room) throw new RoomNotFoundError('Room not found')
            if (room.owner_user_id !== ownerUserId) throw new RoomAuthorizationError('Only the Room owner can change delegation')
            if (room.lifecycle_state !== 'active') throw new RoomConflictError('Room is not active')
            const current = this.getDelegationPolicy(namespace, roomId)
            if (current.revision !== expectedRevision) throw new RoomConflictError('Delegation policy changed', current)
            const revision = expectedRevision + 1
            this.db.prepare(`INSERT INTO room_native_delegation_policies(room_id,revision,policy_json,updated_at)
                VALUES (?,?,?,?) ON CONFLICT(room_id) DO UPDATE SET revision=excluded.revision,
                policy_json=excluded.policy_json,updated_at=excluded.updated_at`)
                .run(roomId, revision, JSON.stringify(policy), Date.now())
            // Owner revision refreshes only the current Manager lease; already
            // reserved commands retain their old revision and become blocked.
            this.db.prepare(`UPDATE room_native_manager_leases SET policy_revision=?,updated_at=?
                WHERE room_id=? AND state IN ('active','held')`).run(revision,Date.now(),roomId)
            return { revision, policy }
        })()
    }

    getPiConnection(namespace: string, roomId: string, memberId: string): PiConnection | null {
        const row = this.db.prepare(`SELECT p.settings_json FROM room_pi_connections p
            JOIN room_rooms r ON r.id=p.room_id AND r.namespace=?
            WHERE p.room_id=? AND p.member_id=?`).get(namespace, roomId, memberId) as { settings_json: string } | undefined
        return row ? PiConnectionSchema.parse(JSON.parse(row.settings_json)) : null
    }

    piConnectionStatus(namespace: string, roomId: string, memberId: string) {
        const connection = this.getPiConnection(namespace, roomId, memberId)
        return connection ? publicPiConnection(connection) : null
    }

    savePiConnection(namespace: string, roomId: string, userId: number, memberId: string, raw: PiConnection): void {
        const connection = PiConnectionSchema.parse(raw)
        const room = this.db.prepare('SELECT owner_user_id FROM room_rooms WHERE id=? AND namespace=?').get(roomId, namespace) as {owner_user_id:number} | undefined
        if (!room || room.owner_user_id !== userId) throw new RoomAuthorizationError('Room owner required')
        if (!this.db.prepare("SELECT 1 FROM room_native_task_reservations WHERE room_id=? AND member_id=? AND provider='pi'").get(roomId, memberId))
            throw new RoomNotFoundError('Pi Agent not found')
        this.db.prepare(`INSERT INTO room_pi_connections VALUES (?,?,?) ON CONFLICT(member_id)
            DO UPDATE SET settings_json=excluded.settings_json`).run(memberId, roomId, JSON.stringify(connection))
    }

    private nextAgentName(roomId:string):string {
        const names=['Alex','Casey','Morgan','Robin','Taylor','Jamie','Riley','Jordan','Charlie','Oscar','Felix','Hugo','Dylan','Logan','Mason','Nolan','Owen','Leo','Henry','Jasper','Peter','Simon','Wendy','Lucy','Sophie','Ruby','Molly','Emma','Lily','Daisy']
        const used=new Set((this.db.prepare('SELECT display_name FROM room_members WHERE room_id=? UNION SELECT display_name FROM room_native_task_reservations WHERE room_id=?')
            .all(roomId,roomId) as Array<{display_name:string|null}>).map(row=>row.display_name?.toLowerCase()))
        const available=names.find(name=>!used.has(name.toLowerCase()))
        if(available)return available
        let suffix=2
        while(used.has(`Alex ${suffix}`.toLowerCase()))suffix++
        return `Alex ${suffix}`
    }

    /** The Manager's current control lease, rechecked in SQL. Shared by task creation and resume so both pass one fence. */
    private requireManagerLease(namespace: string, roomId: string, credentialId: string): { room: ManagerRoomRow; lease: ManagerLeaseRow } {
        const room = this.db.prepare(`SELECT r.id,r.manager_member_id,r.lifecycle_state,m.control_epoch,m.state,m.automation_held
            FROM room_rooms r JOIN room_members m ON m.id=r.manager_member_id
            WHERE r.namespace=? AND r.id=?`).get(namespace, roomId) as ManagerRoomRow | undefined
        if (!room) throw new RoomNotFoundError('Room not found')
        const lease = this.db.prepare(`SELECT l.* FROM room_native_manager_leases l
            JOIN room_worker_credentials c ON c.id=l.credential_id AND c.member_id=l.member_id
                AND c.room_id=l.room_id AND c.revoked_at IS NULL
            WHERE l.room_id=? AND l.credential_id=?`).get(roomId, credentialId) as ManagerLeaseRow | undefined
        if (!lease || lease.member_id !== room.manager_member_id || !['ready','held'].includes(room.state) ||
            (room.automation_held && room.state !== 'held') ||
            this.db.prepare("SELECT 1 FROM room_native_member_operations WHERE room_id=? AND member_id=? AND state!='stopped'").get(roomId, room.manager_member_id))
            throw new RoomAuthorizationError('Current native Manager credential and control lease required')
        return { room, lease }
    }

    /** Owner delegation switch, provider, workspace root, token budget and provider-resource fence for any Manager-started process. */
    private authorizeDelegatedStart(namespace: string, roomId: string, request: RoomTaskAgentRequest,
        room: ManagerRoomRow, lease: ManagerLeaseRow, providerResource: 'available' | 'limited' | 'unknown') {
        const policy = this.getDelegationPolicy(namespace, roomId)
        const capacity = this.db.prepare(`SELECT
            SUM(CASE WHEN n.state IN ('reserved','starting','active','unknown_attempt','cancel_requested','settling','blocked') AND
                p.archived_at IS NULL AND COALESCE(p.lifecycle,n.lifecycle)='task' THEN 1 ELSE 0 END) active,
            SUM(CASE WHEN n.lifecycle='task' AND n.assignment_id=? THEN 1 ELSE 0 END) in_assignment,
            SUM(CASE WHEN n.lifecycle='task' THEN 1 ELSE 0 END) total
            FROM room_native_task_reservations n LEFT JOIN room_native_agent_profiles p
                ON p.room_id=n.room_id AND p.member_id=n.member_id WHERE n.room_id=?`)
            .get(request.assignmentId ?? null, roomId) as { active: number | null; in_assignment: number | null; total: number }
        const decision = authorizeTaskAgent({ request, policy: policy.policy,
            currentPolicyRevision: policy.revision, roomId, managerMemberId: room.manager_member_id,
            managerGeneration: lease.generation, managerControlEpoch: room.control_epoch,
            roomState: room.lifecycle_state, lease: {
                roomId: lease.room_id, memberId: lease.member_id, credentialId: lease.credential_id,
                generation: lease.generation, controlEpoch: lease.control_epoch,
                policyRevision: lease.policy_revision, // A matching owner-control hold pauses delivery, not the Manager's tools.
                state: lease.state === 'held' && room.state === 'held' ? 'active' : lease.state === 'revoked' ? 'unknown' : lease.state
            }, capacity: { active: capacity.active ?? 0, inAssignment: capacity.in_assignment ?? 0,
                total: capacity.total, providerResource } })
        if (!decision.allowed) throw new RoomConflictError(decision.reason)
        return policy
    }

    /** Starting a delegated Agent's process again is a Manager start (T-190): same lease, policy and quota fence as creating one. */
    assertManagerMayResume(namespace: string, roomId: string, credentialId: string,
        agent: { provider: 'claude' | 'codex' | 'pi' | 'agy'; workspace: string },
        providerResource: 'available' | 'limited' | 'unknown'): void {
        this.db.transaction(() => {
            const { room, lease } = this.requireManagerLease(namespace, roomId, credentialId)
            this.authorizeDelegatedStart(namespace, roomId, { commandId: randomUUID(), provider: agent.provider, workspace: agent.workspace,
                objective: 'Resume exact native session', expectedOutput: '' } as RoomTaskAgentRequest, room, lease, providerResource)
        })()
    }

    /** Resume attempts of this member whose outcome is not known yet (never launched again, only inspected). */
    unsettledResumeAttempts(roomId: string, memberId: string): RoomNativeTaskReservation[] {
        return (this.db.prepare(`SELECT * FROM room_native_task_reservations WHERE room_id=? AND member_id=?
            AND resume_session_id IS NOT NULL AND state IN ('reserved','starting','unknown_attempt') ORDER BY created_at`)
            .all(roomId, memberId) as ReservationRow[]).map(mapReservation)
    }

    /** Failed resume attempts since a time, used to stop an automatic caller from retrying forever. */
    failedResumeAttemptsSince(roomId: string, memberId: string, since: number, excludeCommandId?: string): number {
        return (this.db.prepare(`SELECT COUNT(*) AS n FROM room_native_task_reservations WHERE room_id=? AND member_id=?
            AND resume_session_id IS NOT NULL AND state IN ('failed','unknown_attempt') AND created_at>=? AND command_id!=?`)
            .get(roomId, memberId, since, excludeCommandId ?? '') as { n: number }).n
    }

    /** The caller must first authenticate the credential; this rechecks its active native lease in SQL. */
    reserveTaskAgent(namespace: string, roomId: string, credentialId: string, rawRequest: RoomTaskAgentInput,
        providerResource: 'available' | 'limited' | 'unknown', verifiedWorkspace?: VerifiedRoomWorkspace):
        { reservation: RoomNativeTaskReservation; inserted: boolean } {
        const request = RoomTaskAgentRequestSchema.parse(rawRequest)
        const workspace = canonicalRoomWorkspace(request.workspace, verifiedWorkspace)
        const normalized = { ...request, workspace }
        const requestHash = hashRequest(normalized)
        return this.db.transaction(() => {
            const { room, lease } = this.requireManagerLease(namespace, roomId, credentialId)
            const prior = this.db.prepare('SELECT * FROM room_native_task_reservations WHERE room_id=? AND command_id=?')
                .get(roomId, request.commandId) as ReservationRow | undefined
            if (prior) {
                if (prior.request_hash !== requestHash) throw new RoomConflictError('Task command ID was used with different content')
                return { reservation: mapReservation(prior), inserted: false }
            }
            if (this.db.prepare('SELECT 1 FROM room_events WHERE room_id=? AND command_id=?')
                .get(roomId, request.commandId))
                throw new RoomConflictError('Task command ID was already used for a Room event')
            if (request.assignmentId && !this.db.prepare("SELECT 1 FROM room_assignments WHERE room_id=? AND id=? AND status NOT IN ('closed','closing')")
                .get(roomId, request.assignmentId)) throw new RoomNotFoundError('Parent assignment not found in this Room')
            const policy = this.authorizeDelegatedStart(namespace, roomId, normalized, room, lease, providerResource)
            // Room assigns delegated names, including calls from older Managers
            // that still send their own naming hint. The returned handle is authoritative.
            const displayName = this.nextAgentName(roomId)
            const now = Date.now(), memberId = randomUUID(), launchNonce = randomUUID()
            this.db.prepare(`INSERT INTO room_native_task_reservations
                (room_id,command_id,request_hash,launch_nonce,member_id,assignment_id,manager_member_id,
                 manager_generation,manager_control_epoch,policy_revision,provider,workspace,objective,
                 expected_output,max_tokens,display_name,state,created_at,updated_at)
                VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'reserved',?,?)`)
                .run(roomId, request.commandId, requestHash, launchNonce, memberId, request.assignmentId ?? null,
                    room.manager_member_id, lease.generation, lease.control_epoch, policy.revision,
                    request.provider, workspace, request.objective, request.expectedOutput,
                    request.maxTokens ?? policy.policy.maxTokensPerTask, displayName, now, now)
            const row = this.db.prepare('SELECT * FROM room_native_task_reservations WHERE room_id=? AND command_id=?')
                .get(roomId, request.commandId) as ReservationRow
            return { reservation: mapReservation(row), inserted: true }
        })()
    }

    /** A native identity belongs to one member even after stop/archive. Pending
     * adoption also reserves it, before any provider process can be launched. */
    savedSessionUnavailable(machineId: string, provider: 'claude'|'codex'|'pi'|'agy', nativeSessionId: string, fingerprint: string): boolean {
        return Boolean(this.db.prepare(`SELECT 1 FROM room_native_task_reservations
            WHERE COALESCE(machine_id,dispatch_machine_id)=? AND provider=? AND (
                (native_session_key=? AND provider_store_fingerprint=?) OR
                (resume_session_id=? AND resume_store_fingerprint=? AND state!='failed')
            ) LIMIT 1`).get(machineId,provider,nativeSessionId,fingerprint,nativeSessionId,fingerprint))
    }

    /** Owner creation uses the same durable launch/enrollment path as delegated
     * workers. An empty Manager placeholder may be adopted, never a live legacy Manager. */
    reservePermanentAgent(namespace: string, roomId: string, ownerUserId: number,
        raw: RoomPermanentAgentRequest, verifiedWorkspace?: VerifiedRoomWorkspace): { reservation: RoomNativeTaskReservation; inserted: boolean } {
        const input = RoomPermanentAgentRequestSchema.parse(raw)
        const workspace = canonicalRoomWorkspace(input.workspace, verifiedWorkspace)
        const digest = createHash('sha256').update(JSON.stringify({ ...input, workspace })).digest('hex')
        return this.db.transaction(() => {
            const room = this.db.prepare('SELECT owner_user_id,manager_member_id,lifecycle_state FROM room_rooms WHERE namespace=? AND id=?')
                .get(namespace, roomId) as { owner_user_id: number; manager_member_id: string; lifecycle_state: string } | undefined
            if (!room) throw new RoomNotFoundError('Room not found')
            if (room.owner_user_id !== ownerUserId) throw new RoomAuthorizationError('Only the Room owner can create permanent agents')
            if (room.lifecycle_state !== 'active') throw new RoomConflictError('Room is not active')
            const prior = this.db.prepare('SELECT * FROM room_native_task_reservations WHERE room_id=? AND command_id=?')
                .get(roomId, input.commandId) as ReservationRow | undefined
            if (prior) {
                if (prior.request_hash !== digest || prior.owner_user_id !== ownerUserId)
                    throw new RoomConflictError('Native command ID was used with different content')
                return { reservation: mapReservation(prior), inserted: false }
            }
            if (this.db.prepare('SELECT 1 FROM room_events WHERE room_id=? AND command_id=?').get(roomId, input.commandId))
                throw new RoomConflictError('Command ID already belongs to a Room event')
            if (!this.db.prepare('SELECT 1 FROM machines WHERE id=? AND namespace=? AND active=1').get(input.machineId, namespace))
                throw new RoomConflictError('An active same-namespace Runner is required')
            if (input.resume && this.savedSessionUnavailable(input.machineId,input.provider,
                input.resume.nativeSessionId,input.resume.providerStoreFingerprint))
                throw new RoomConflictError('This conversation already belongs to an Agent or is being adopted; open the existing Agent instead')
            const manager = this.db.prepare('SELECT session_id,machine_id,state,control_epoch FROM room_members WHERE id=? AND room_id=?')
                .get(room.manager_member_id, roomId) as { session_id: string | null; machine_id: string | null; state: string; control_epoch: number }
            if (input.role === 'manager' && (manager.session_id || manager.machine_id ||
                this.db.prepare('SELECT 1 FROM room_manager_launch_requests WHERE room_id=?').get(roomId)))
                throw new RoomConflictError('Existing Manager requires an explicit verified handoff; it will not be replaced')
            const memberId = input.role === 'manager' ? room.manager_member_id : randomUUID()
            const now = Date.now()
            this.db.prepare(`INSERT INTO room_native_task_reservations
                (room_id,command_id,request_hash,launch_nonce,member_id,assignment_id,manager_member_id,
                 manager_generation,manager_control_epoch,policy_revision,provider,workspace,objective,expected_output,
                 max_tokens,lifecycle,agent_role,display_name,owner_user_id,context_policy_json,resume_session_id,
                 resume_store_fingerprint,dispatch_machine_id,state,created_at,updated_at)
                VALUES (?,?,?,?,?,?,?,0,?,0,?,?,?,'',0,'permanent',?,?,?,?,?,?,?,'reserved',?,?)`)
                .run(roomId, input.commandId, digest, randomUUID(), memberId, null, room.manager_member_id,
                    manager.control_epoch, input.provider, workspace, 'Permanent ' + input.role,
                    input.role, input.displayName==='Agent'?this.nextAgentName(roomId):input.displayName, ownerUserId, JSON.stringify(input.contextPolicy),
                    input.resume?.nativeSessionId ?? null, input.resume?.providerStoreFingerprint ?? null,
                    input.machineId, now, now)
            return { reservation: this.getReservation(namespace, roomId, input.commandId)!, inserted: true }
        })()
    }

    reserveOwnerTaskAgent(namespace:string,roomId:string,ownerUserId:number,raw:RoomOwnerTaskAgentRequest, verifiedWorkspace?: VerifiedRoomWorkspace) {
        const request=RoomOwnerTaskAgentRequestSchema.parse(raw)
        return this.db.transaction(()=>{
        const result=this.reservePermanentAgent(namespace,roomId,ownerUserId,{
            commandId:request.commandId,role:'worker',displayName:request.displayName,
            provider:request.provider,workspace:request.workspace,machineId:request.machineId,
            contextPolicy:{mode:'off'},...(request.resume?{resume:request.resume}:{})
        }, verifiedWorkspace)
        if(!result.inserted) {
            if(result.reservation.lifecycle!=='task'||result.reservation.objective!==request.objective)
                throw new RoomConflictError('Task command ID was used with different content')
            return result
        }
        this.db.prepare("UPDATE room_native_task_reservations SET lifecycle='task',objective=? WHERE room_id=? AND command_id=? AND state='reserved'")
            .run(request.objective,roomId,request.commandId)
        return {reservation:this.getReservation(namespace,roomId,request.commandId)!,inserted:true}
        })()
    }

    /** Only a new kernel boot on the same registered machine proves the old process cannot live.
     * This changes no accepted/unknown input, never guesses an ID, and reserves exactly one resume. */
    reserveBootRecovery(namespace:string,roomId:string,memberId:string,expectedEpoch:number,nextBoot:string) {
        return this.db.transaction(()=> {
            const row=this.db.prepare(`SELECT r.*,m.control_epoch,m.automation_held,m.state AS member_state,s.metadata,
                machine.metadata AS machine_metadata,room.owner_user_id AS room_owner,room.lifecycle_state AS room_state
                FROM room_native_task_reservations r JOIN room_members m ON m.id=r.member_id
                JOIN sessions s ON s.id=r.hapi_session_id AND s.namespace=?
                JOIN machines machine ON machine.id=r.machine_id AND machine.namespace=s.namespace AND machine.active=1
                JOIN room_rooms room ON room.id=r.room_id AND room.namespace=s.namespace
                JOIN room_native_agent_profiles p ON p.room_id=r.room_id AND p.member_id=r.member_id
                WHERE r.room_id=? AND r.member_id=? AND r.state='active' AND p.lifecycle='permanent' AND p.archived_at IS NULL`).get(namespace,roomId,memberId) as (ReservationRow&{control_epoch:number;automation_held:number;member_state:string;metadata:string;machine_metadata:string;room_owner:number;room_state:string})|undefined
            if(!row||row.control_epoch!==expectedEpoch||row.automation_held||row.member_state!=='ready'||row.room_state!=='active')throw new RoomConflictError('Automatic recovery identity or desired state is not active')
            const metadata=JSON.parse(row.metadata),machine=JSON.parse(row.machine_metadata)
            const before=metadata.nativeBootId
            if(!hasStableNativeBootChange(before,nextBoot)||machine.nativeBootId!==nextBoot)throw new RoomConflictError('No exact new kernel boot proof')
            if(metadata.lifecycleState!=='running' && !(metadata.lifecycleState==='archived'&&metadata.archiveReason==='Hub restart'))throw new RoomConflictError('Prior exit was deliberate or uncertain')
            if(!row.native_session_key||!row.provider_store_fingerprint||this.db.prepare("SELECT 1 FROM room_native_member_operations WHERE member_id=? AND state!='stopped'").get(memberId))throw new RoomConflictError('Native identity or stop outcome is unsettled')
            const now=Date.now(),commandId=randomUUID()
            this.db.prepare('INSERT INTO room_native_boot_recoveries VALUES (?,?,?,?,?,?,?)').run(roomId,memberId,expectedEpoch,before,nextBoot,commandId,now)
            this.db.prepare("UPDATE room_members SET state='offline',automation_held=1,control_epoch=control_epoch+1,updated_at=? WHERE id=?").run(now,memberId)
            this.db.prepare("UPDATE room_native_task_reservations SET state='completed',updated_at=? WHERE room_id=? AND command_id=?").run(now,roomId,row.command_id)
            this.db.prepare('UPDATE room_worker_credentials SET revoked_at=? WHERE member_id=? AND revoked_at IS NULL').run(now,memberId)
            this.db.prepare("UPDATE room_native_manager_leases SET state='revoked',updated_at=? WHERE member_id=?").run(now,memberId)
            this.db.prepare("UPDATE room_deliveries SET state='unknown',uncertainty_reason='Kernel restarted during delivery; not replayed',updated_at=? WHERE member_id=? AND state='sending'").run(now,memberId)
            return this.reservePermanentResume(namespace,roomId,row.room_owner,memberId,commandId,expectedEpoch+1)
        })()
    }

    reservePermanentResume(namespace:string,roomId:string,ownerUserId:number,memberId:string,
        commandId:string,expectedEpoch:number):{reservation:RoomNativeTaskReservation;inserted:boolean} {
        return this.db.transaction(()=> {
            const room=this.db.prepare('SELECT owner_user_id,lifecycle_state,manager_member_id FROM room_rooms WHERE namespace=? AND id=?').get(namespace,roomId) as {owner_user_id:number;lifecycle_state:string;manager_member_id:string}|undefined
            if(!room)throw new RoomNotFoundError('Room not found')
            if(room.owner_user_id!==ownerUserId)throw new RoomAuthorizationError('Room owner required')
            if(room.lifecycle_state!=='active')throw new RoomConflictError('Room is not active')
            const prior=this.getReservation(namespace,roomId,commandId)
            if(prior) {
                if(prior.memberId!==memberId||prior.targetControlEpoch!==expectedEpoch||!prior.resume)throw new RoomConflictError('Resume command identity changed')
                return {reservation:prior,inserted:false}
            }
            const member=this.db.prepare('SELECT state,control_epoch,execution_backend,session_id,kind,role,display_name FROM room_members WHERE id=? AND room_id=?').get(memberId,roomId) as {state:string;control_epoch:number;execution_backend:string;session_id:string|null;kind:string;role:string;display_name:string}|undefined
            if(!member||member.state!=='offline'||member.control_epoch!==expectedEpoch||member.execution_backend!=='native-hapi'||!member.session_id)
                throw new RoomConflictError('Resume needs a precisely stopped native member at this epoch')
            const profile = this.getAgentProfile(namespace, roomId, memberId)
            if(profile?.archivedAt != null)
                throw new RoomConflictError('Restore the archived Agent before exact resume')
            const old=this.db.prepare("SELECT * FROM room_native_task_reservations WHERE room_id=? AND member_id=? AND state='completed' ORDER BY updated_at DESC LIMIT 1").get(roomId,memberId) as ReservationRow|undefined
            if(!old||!['permanent','task'].includes(old.lifecycle)||!old.native_session_key||!old.provider_store_fingerprint||!old.machine_id)
                throw new RoomConflictError('Native resume identity unavailable')
            if(!this.db.prepare("SELECT 1 FROM room_native_member_operations WHERE room_id=? AND member_id=? AND state='stopped' AND expected_epoch=?").get(roomId,memberId,expectedEpoch-1) && !this.db.prepare("SELECT 1 FROM room_native_boot_recoveries WHERE room_id=? AND member_id=? AND previous_epoch=?").get(roomId,memberId,expectedEpoch-1))
                throw new RoomConflictError('Old native execution exit is not verified')
            const unfinished = this.db.prepare(`SELECT command_id,state FROM room_native_task_reservations
                WHERE room_id=? AND member_id=? AND state NOT IN ('completed','failed') LIMIT 1`)
                .get(roomId, memberId) as { command_id: string; state: string } | undefined
            if (unfinished) throw new RoomConflictError('An earlier resume is unfinished. Inspect that attempt before trying again.',
                { commandId: unfinished.command_id, state: unfinished.state, inspectionRequired: true })
            const now=Date.now()
            this.db.prepare(`INSERT INTO room_native_task_reservations
                (room_id,command_id,request_hash,launch_nonce,member_id,target_control_epoch,assignment_id,manager_member_id,
                manager_generation,manager_control_epoch,policy_revision,provider,workspace,objective,expected_output,max_tokens,
                lifecycle,agent_role,display_name,owner_user_id,context_policy_json,resume_session_id,resume_store_fingerprint,dispatch_machine_id,state,created_at,updated_at)
                VALUES (?,?,?,?,?,?,?,?,0,?,0,?,?,?,'',0,?,?,?,?,?,?,?,?,'reserved',?,?)`)
                .run(roomId,commandId,createHash('sha256').update(JSON.stringify({memberId,expectedEpoch})).digest('hex'),randomUUID(),memberId,expectedEpoch,old.assignment_id,room.manager_member_id,
                    expectedEpoch,old.provider,old.workspace,'Resume exact native session',profile?.lifecycle??old.lifecycle,
                    member.kind==='manager'?'manager':member.role==='decision'?'decision':'worker',member.display_name,ownerUserId,
                    old.context_policy_json,old.native_session_key,old.provider_store_fingerprint,old.machine_id,now,now)
            return {reservation:this.getReservation(namespace,roomId,commandId)!,inserted:true}
        })()
    }

    /** A dispatched launch can never be blindly retried after its outcome becomes unknown. */
    markLaunchStarted(roomId: string, commandId: string): RoomNativeTaskReservation {
        const row = this.db.prepare('SELECT dispatch_machine_id FROM room_native_task_reservations WHERE room_id=? AND command_id=?')
            .get(roomId, commandId) as { dispatch_machine_id: string | null } | undefined
        if (!row?.dispatch_machine_id)
            throw new RoomConflictError('Task launch has no pinned Runner machine')
        return this.transition(roomId, commandId, 'reserved', 'starting')
    }

    /** Persist the selected same-namespace Runner before any external dispatch. */
    selectLaunchMachine(namespace: string, roomId: string, commandId: string,
        machineId: string): RoomNativeTaskReservation {
        return this.db.transaction(() => {
            const room = this.db.prepare('SELECT 1 FROM room_rooms WHERE namespace=? AND id=? AND lifecycle_state=?')
                .get(namespace, roomId, 'active')
            const machine = this.db.prepare('SELECT 1 FROM machines WHERE namespace=? AND id=? AND active=1')
                .get(namespace, machineId)
            if (!room || !machine)
                throw new RoomConflictError('Native launch requires an active Room and same-namespace Runner')
            const row = this.getReservation(namespace, roomId, commandId)
            if (!row || row.state !== 'reserved' ||
                (row.dispatchMachineId !== null && row.dispatchMachineId !== machineId))
                throw new RoomConflictError('Task launch target or state changed')
            this.db.prepare('UPDATE room_native_task_reservations SET dispatch_machine_id=?,updated_at=? WHERE room_id=? AND command_id=?')
                .run(machineId, Date.now(), roomId, commandId)
            return this.getReservation(namespace, roomId, commandId)!
        })()
    }

    markLaunchUnknown(roomId: string, commandId: string): RoomNativeTaskReservation {
        return this.transition(roomId, commandId, 'starting', 'unknown_attempt')
    }

    /** Only authenticated Runner proof for an exact, still-offline resume can
     * release admission. Keep the failed reservation as audit history. */
    settleExitedResume(namespace: string, raw: RoomNativeLaunchFailureProof, why?: RoomLaunchReason | null): RoomNativeTaskReservation {
        const proof = RoomNativeLaunchFailureProofSchema.parse(raw)
        return this.db.transaction(() => {
            const row = this.getReservation(namespace, proof.roomId, proof.commandId)
            const member = this.db.prepare('SELECT session_id,control_epoch,state FROM room_members WHERE room_id=? AND id=?')
                .get(proof.roomId, proof.memberId) as {session_id:string|null;control_epoch:number;state:string}|undefined
            const prior = this.db.prepare(`SELECT 1 FROM room_native_task_reservations WHERE room_id=? AND member_id=?
                AND provider=? AND workspace=? AND hapi_session_id=? AND native_session_key=?
                AND provider_store_fingerprint=? AND machine_id=? AND state='completed'`)
                .get(proof.roomId, proof.memberId, proof.provider, row?.workspace ?? '', proof.hapiSessionId,
                    proof.nativeSessionKey, proof.providerStoreFingerprint, proof.machineId)
            if (!row || !row.resume || !['starting','unknown_attempt'].includes(row.state) ||
                row.memberId !== proof.memberId || row.launchNonce !== proof.launchNonce ||
                row.provider !== proof.provider || row.dispatchMachineId !== proof.machineId ||
                row.resume.nativeSessionId !== proof.nativeSessionKey || row.resume.providerStoreFingerprint !== proof.providerStoreFingerprint ||
                member?.session_id !== proof.hapiSessionId || !prior ||
                // The proof names the fixed identity, which removal keeps. A removed member is one epoch
                // (or more) past the attempt and can never be started again, so its leftover attempt may
                // still be closed by the same authenticated proof (D-084 I4).
                !(member.state === 'offline' && member.control_epoch === row.targetControlEpoch ||
                    member.state === 'removed' && member.control_epoch > row.targetControlEpoch))
                throw new RoomConflictError('Exited resume proof differs from the current fixed Agent identity')
            const failed = this.transition(proof.roomId, proof.commandId, row.state, 'failed')
            this.recordStartFailure(failed, proof.reason, why)
            return failed
        })()
    }

    /** Bind a delayed exact Runner receipt. It never invokes create/resume or replays the launch. */
    bindTaskSession(namespace: string, rawReceipt: RoomNativeTaskLaunchReceipt): RoomNativeTaskReservation {
        const receipt = RoomNativeTaskLaunchReceiptSchema.parse(rawReceipt)
        const { reservation, resumeEvent } = this.db.transaction(() => {
            const room = this.db.prepare(`SELECT r.lifecycle_state,r.manager_member_id,m.control_epoch,m.automation_held,m.state AS manager_state
                FROM room_rooms r JOIN room_members m ON m.id=r.manager_member_id
                WHERE r.namespace=? AND r.id=?`).get(namespace, receipt.roomId) as {
                    lifecycle_state: string; manager_member_id: string; control_epoch: number;
                    automation_held: number; manager_state: string
                } | undefined
            if (!room) throw new RoomNotFoundError('Room not found')
            const row = this.db.prepare('SELECT * FROM room_native_task_reservations WHERE room_id=? AND command_id=?')
                .get(receipt.roomId, receipt.commandId) as ReservationRow | undefined
            if (!row || row.member_id !== receipt.memberId || row.launch_nonce !== receipt.launchNonce ||
                row.provider !== receipt.provider || row.dispatch_machine_id !== receipt.machineId)
                throw new RoomConflictError('Native launch identity does not match reservation')
            if (row.resume_session_id && row.target_control_epoch > 0 && !row.hapi_session_id) {
                const member = this.db.prepare('SELECT session_id FROM room_members WHERE room_id=? AND id=?')
                    .get(row.room_id, row.member_id) as {session_id:string|null}|undefined
                if (!member?.session_id || member.session_id !== receipt.hapiSessionId)
                    throw new RoomConflictError('Runner changed the HAPI identity during resume')
            }
            this.assertHapiSessionBinding(namespace, receipt)
            const sameBinding = row.native_session_key === receipt.nativeSessionKey &&
                row.provider_store_fingerprint === receipt.providerStoreFingerprint &&
                row.hapi_session_id === receipt.hapiSessionId && row.machine_id === receipt.machineId &&
                row.runner_generation === receipt.runnerGeneration
            if (row.native_session_key || row.provider_store_fingerprint || row.hapi_session_id ||
                row.machine_id || row.runner_generation) {
                if (!sameBinding) throw new RoomConflictError('Native task is already bound to a different session')
                if (row.state === 'active' && !this.db.prepare(`SELECT 1 FROM room_members m
                    JOIN room_native_agent_profiles p ON p.member_id=m.id AND p.room_id=m.room_id
                    WHERE m.id=? AND m.room_id=? AND m.origin='owned' AND m.execution_backend='native-hapi'`)
                    .get(row.member_id, row.room_id))
                    throw new RoomConflictError('Active native task has no matching Room member and profile')
                return { reservation: mapReservation(row), resumeEvent: null }
            }
            if (row.state !== 'starting' && row.state !== 'unknown_attempt')
                throw new RoomConflictError('Native task was not dispatched')
            const lease = this.db.prepare(`SELECT member_id,generation,control_epoch,policy_revision,state
                FROM room_native_manager_leases WHERE room_id=?`).get(receipt.roomId) as {
                    member_id: string; generation: number; control_epoch: number;
                    policy_revision: number; state: string
                } | undefined
            const currentPolicy = this.getDelegationPolicy(namespace, receipt.roomId)
            const delegatedEligible = room.lifecycle_state === 'active' &&
                (room.automation_held === 0 || room.manager_state === 'held') &&
                !this.db.prepare("SELECT 1 FROM room_native_member_operations WHERE room_id=? AND member_id=? AND state!='stopped'").get(receipt.roomId, room.manager_member_id) &&
                room.manager_member_id === row.manager_member_id && room.control_epoch === row.manager_control_epoch &&
                lease?.member_id === row.manager_member_id && lease.generation === row.manager_generation &&
                lease.control_epoch === row.manager_control_epoch && lease.policy_revision === row.policy_revision &&
                (lease.state === 'active' || (lease.state === 'held' && room.manager_state === 'held')) && currentPolicy.revision === row.policy_revision
            const ownerEligible = row.owner_user_id !== null && room.lifecycle_state === 'active' &&
                this.db.prepare('SELECT 1 FROM room_rooms WHERE id=? AND owner_user_id=?')
                    .get(row.room_id, row.owner_user_id) != null
            const eligible = row.owner_user_id !== null ? ownerEligible : delegatedEligible
            if (row.resume_session_id && (row.resume_session_id !== receipt.nativeSessionKey ||
                row.resume_store_fingerprint !== receipt.providerStoreFingerprint))
                throw new RoomConflictError('Runner did not resume the exact selected native session')
            this.db.prepare(`UPDATE room_native_task_reservations SET native_session_key=?,provider_store_fingerprint=?,
                hapi_session_id=?,machine_id=?,runner_generation=?,state=?,updated_at=? WHERE room_id=? AND command_id=?`)
                .run(receipt.nativeSessionKey, receipt.providerStoreFingerprint, receipt.hapiSessionId, receipt.machineId,
                    receipt.runnerGeneration, eligible ? 'active' : 'blocked', Date.now(),
                    receipt.roomId, receipt.commandId)
            const bound = mapReservation(this.db.prepare(`SELECT * FROM room_native_task_reservations
                WHERE room_id=? AND command_id=?`).get(receipt.roomId, receipt.commandId) as ReservationRow)
            const resumeEvent = eligible ? this.onTaskBound(bound) : null
            return { reservation: bound, resumeEvent }
        })()
        // The timeline may refetch immediately, so publish only after commit.
        if (resumeEvent) {
            try {
                this.onResumeEventCommitted?.(namespace, resumeEvent)
            } catch (error) {
                console.warn('[native-resume] Room timeline notification failed', resumeEvent.roomId, resumeEvent.id, error)
            }
        }
        return reservation
    }

    private assertHapiSessionBinding(namespace: string, receipt: RoomNativeTaskLaunchReceipt): void {
        // The authenticated Runner response is still checked against the
        // independently persisted HAPI row. Neither a HAPI ID alone nor a
        // missing/stale native ID is enough to activate a Room member.
        const row = this.db.prepare('SELECT namespace,machine_id,metadata FROM sessions WHERE id=?')
            .get(receipt.hapiSessionId) as { namespace: string; machine_id: string | null;
                metadata: string | null } | undefined
        if (!row || row.namespace !== namespace || row.machine_id !== receipt.machineId || !row.metadata)
            throw new RoomConflictError('HAPI session namespace or machine does not match native receipt')
        const occupied = this.db.prepare(`SELECT id FROM room_members
            WHERE session_id=? AND state!='removed' AND id!=? LIMIT 1`)
            .get(receipt.hapiSessionId, receipt.memberId)
        if (occupied) throw new RoomConflictError('HAPI session already belongs to another Room member')
        const occupiedThread = this.db.prepare(`SELECT 1 FROM room_codex_bindings b
            JOIN room_members m ON m.id=b.member_id
            WHERE b.thread_id=? AND m.state!='removed' AND b.member_id!=? LIMIT 1`)
            .get(receipt.nativeSessionKey, receipt.memberId)
        if (occupiedThread) throw new RoomConflictError('Native Codex thread already belongs to another Room member')
        let metadata: Record<string, unknown>
        try { metadata = JSON.parse(row.metadata) as Record<string, unknown> }
        catch { throw new RoomConflictError('HAPI session metadata is not readable') }
        const exactProvider = receipt.provider === 'pi'
            ? metadata.piSessionId === receipt.nativeSessionKey &&
                metadata.piStoreFingerprint === receipt.providerStoreFingerprint && metadata.piNativeIdentitySource === 'rpc-get-state'
            : receipt.provider === 'agy'
            ? metadata.agySessionId === receipt.nativeSessionKey &&
                metadata.agyStoreFingerprint === receipt.providerStoreFingerprint &&
                metadata.agyNativeIdentitySource === 'acp-session'
            : receipt.provider === 'claude'
            ? metadata.claudeSessionId === receipt.nativeSessionKey &&
                metadata.claudeStoreFingerprint === receipt.providerStoreFingerprint &&
                metadata.claudeNativeIdentitySource === 'sdk-session-start'
            : metadata.codexSessionId === receipt.nativeSessionKey &&
                metadata.codexStoreFingerprint === receipt.providerStoreFingerprint &&
                (metadata.capabilities as { concurrentClients?: unknown } | undefined)?.concurrentClients === true
        if (metadata.startedBy !== 'runner' || metadata.machineId !== receipt.machineId || !exactProvider) {
            throw new RoomConflictError('HAPI session has no matching bound native Codex thread')
        }
    }

    /** Recheck the full admission fence immediately before credential issue or
     * activation; a late launch may not outlive Manager control or policy. */
    assertActiveTaskAdmission(namespace: string, roomId: string, commandId: string): RoomNativeTaskReservation {
        const owned = this.db.prepare(`SELECT t.* FROM room_native_task_reservations t
            JOIN room_rooms r ON r.id=t.room_id AND r.namespace=? AND r.lifecycle_state='active'
            WHERE t.room_id=? AND t.command_id=? AND t.state='active'
              AND t.owner_user_id=r.owner_user_id`).get(namespace, roomId, commandId) as ReservationRow | undefined
        if (owned) {
            if (!owned.hapi_session_id || !owned.native_session_key || !owned.machine_id ||
                !owned.provider_store_fingerprint || !owned.runner_generation)
                throw new RoomConflictError('Owner-created native identity is incomplete')
            this.assertHapiSessionBinding(namespace, { roomId, commandId, memberId: owned.member_id,
                launchNonce: owned.launch_nonce, provider: owned.provider,
                nativeSessionKey: owned.native_session_key, providerStoreFingerprint: owned.provider_store_fingerprint,
                hapiSessionId: owned.hapi_session_id, machineId: owned.machine_id, runnerGeneration: owned.runner_generation })
            return mapReservation(owned)
        }
        const row = this.db.prepare(`SELECT t.* FROM room_native_task_reservations t
            JOIN room_rooms r ON r.id=t.room_id AND r.namespace=? AND r.lifecycle_state='active'
            JOIN room_members m ON m.id=r.manager_member_id AND m.room_id=r.id
            JOIN room_native_manager_leases l ON l.room_id=r.id AND l.member_id=t.manager_member_id
            JOIN room_worker_credentials c ON c.id=l.credential_id AND c.revoked_at IS NULL
            LEFT JOIN room_native_delegation_policies p ON p.room_id=r.id
            WHERE t.room_id=? AND t.command_id=? AND t.state='active'
              AND r.manager_member_id=t.manager_member_id AND m.control_epoch=t.manager_control_epoch
              AND (m.automation_held=0 OR m.state='held') AND m.state IN ('ready','held')
              AND NOT EXISTS (SELECT 1 FROM room_native_member_operations op
                WHERE op.room_id=r.id AND op.member_id=m.id AND op.state!='stopped')
              AND l.generation=t.manager_generation AND l.control_epoch=t.manager_control_epoch
              AND l.policy_revision=t.policy_revision AND (l.state='active' OR (l.state='held' AND m.state='held'))
              AND COALESCE(p.revision,0)=t.policy_revision`)
            .get(namespace, roomId, commandId) as ReservationRow | undefined
        if (!row || !row.hapi_session_id || !row.native_session_key || !row.machine_id ||
            !row.provider_store_fingerprint || !row.runner_generation)
            throw new RoomConflictError('Native task admission, Manager lease, or session changed')
        this.assertHapiSessionBinding(namespace, { roomId, commandId, memberId: row.member_id,
            launchNonce: row.launch_nonce, provider: row.provider,
            nativeSessionKey: row.native_session_key, providerStoreFingerprint: row.provider_store_fingerprint,
            hapiSessionId: row.hapi_session_id, machineId: row.machine_id,
            runnerGeneration: row.runner_generation })
        return mapReservation(row)
    }

    getReservation(namespace: string, roomId: string, commandId: string): RoomNativeTaskReservation | null {
        const room = this.db.prepare('SELECT 1 FROM room_rooms WHERE namespace=? AND id=?').get(namespace, roomId)
        if (!room) throw new RoomNotFoundError('Room not found')
        const row = this.db.prepare('SELECT * FROM room_native_task_reservations WHERE room_id=? AND command_id=?')
            .get(roomId, commandId) as ReservationRow | undefined
        return row ? mapReservation(row) : null
    }

    setupVisible(roomId: string, commandId: string): boolean {
        const row = this.db.prepare('SELECT retry_command_id,deleted_at FROM room_native_launch_setups WHERE room_id=? AND command_id=?')
            .get(roomId, commandId) as { retry_command_id: string | null; deleted_at: number | null } | undefined
        return !row?.retry_command_id && !row?.deleted_at
    }

    initialSetup(namespace: string, roomId: string, owner: number, commandId: string) {
        const room = this.db.prepare('SELECT owner_user_id FROM room_rooms WHERE namespace=? AND id=?').get(namespace,roomId) as {owner_user_id:number}|undefined
        if (!room) throw new RoomNotFoundError('Room not found')
        if (room.owner_user_id !== owner) throw new RoomAuthorizationError('Room owner required')
        const r = this.getReservation(namespace,roomId,commandId)
        const delegated = r?.ownerUserId === null && r.lifecycle === 'task' && r.agentRole === 'worker'
        if (!r || (r.ownerUserId !== owner && !delegated) || r.agentRole === 'manager' || r.resume || r.nativeSessionKey || r.hapiSessionId ||
            !['reserved','starting','unknown_attempt','failed','blocked'].includes(r.state))
            throw new RoomConflictError('Only an unconnected Agent setup can be changed')
        return r
    }

    settleInitialFailure(namespace: string, raw: RoomNativeInitialFailureProof, why?: RoomLaunchReason | null) {
        const proof = RoomNativeInitialFailureProofSchema.parse(raw)
        return this.db.transaction(() => {
            const r = this.getReservation(namespace,proof.roomId,proof.commandId)
            if (!r || proof.namespace !== namespace || r.resume || r.hapiSessionId || r.nativeSessionKey ||
                !['starting','unknown_attempt','failed'].includes(r.state) || r.memberId !== proof.memberId ||
                r.launchNonce !== proof.launchNonce || r.provider !== proof.provider || r.workspace !== proof.workspace ||
                r.dispatchMachineId !== proof.machineId) throw new RoomConflictError('Initial failure proof changed launch identity')
            this.db.prepare(`INSERT INTO room_native_launch_setups(room_id,command_id,failure_proof_json) VALUES (?,?,?)
                ON CONFLICT(room_id,command_id) DO UPDATE SET failure_proof_json=excluded.failure_proof_json`).run(r.roomId,r.commandId,JSON.stringify(proof))
            if (r.state === 'failed') return r
            const failed = this.transition(r.roomId,r.commandId,r.state,'failed')
            this.recordStartFailure(failed, proof.reason, why)
            return failed
        })()
    }

    /** Every settled failure leaves one Room event naming the Agent and what the Runner proved (D-084 I3). */
    private recordStartFailure(r: RoomNativeTaskReservation, proof: 'not_started' | 'verified_exit', why?: RoomLaunchReason | null): void {
        const room = this.db.prepare('SELECT lifecycle_state FROM room_rooms WHERE id=?').get(r.roomId) as {lifecycle_state:string}|undefined
        if (room?.lifecycle_state !== 'active') return
        const member = this.db.prepare('SELECT display_name FROM room_members WHERE room_id=? AND id=?')
            .get(r.roomId, r.memberId) as {display_name:string}|undefined
        this.recordArchive(r.roomId, randomUUID(), { action: r.resume ? 'Agent resume failed' : 'Agent start failed',
            memberId: r.memberId, displayName: member?.display_name ?? r.displayName ?? 'Agent', launchCommandId: r.commandId,
            provider: r.provider, proof, ...(why ? { reason: why } : {}) })
    }

    /** The Runner's explanation of settled failures, by launch command, from the Room's own events. */
    startFailureReasons(roomId: string): Map<string, RoomLaunchReason> {
        const rows = this.db.prepare(`SELECT json_extract(payload_json,'$.launchCommandId') AS id, json_extract(payload_json,'$.reason') AS reason
            FROM room_events WHERE room_id=? AND kind='member_controlled' AND json_extract(payload_json,'$.reason') IS NOT NULL
            ORDER BY seq DESC LIMIT 200`).all(roomId) as Array<{ id: string | null; reason: string }>
        const found = new Map<string, RoomLaunchReason>()
        for (const row of rows) {
            const parsed = RoomLaunchReasonSchema.safeParse(JSON.parse(row.reason))
            if (row.id && parsed.success && !found.has(row.id)) found.set(row.id, parsed.data)
        }
        return found
    }

    /** Last answer of the Runner about each stopped Agent's saved session. Memory only: it is an observation, re-asked
     *  after every Hub start, and never a reason by itself to refuse or delete anything. */
    private readonly identityHealth = new Map<string, { health: RoomIdentityHealth; nativeSessionId: string; at: number }>()
    setIdentityHealth(memberId: string, value: { health: RoomIdentityHealth; nativeSessionId: string; at: number } | null): void {
        if (value) this.identityHealth.set(memberId, value); else this.identityHealth.delete(memberId)
    }
    getIdentityHealth(memberId: string): RoomIdentityHealth | null { return this.identityHealth.get(memberId)?.health ?? null }
    identityHealthMembers(): string[] { return [...this.identityHealth.keys()] }

    /** Stopped Agents of active Rooms with the saved session each would resume, for the identity health check (D-084). */
    listStoppedIdentities(): Array<{ namespace: string; memberId: string; machineId: string; provider: 'claude' | 'codex' | 'pi' | 'agy';
        workspace: string; nativeSessionId: string; providerStoreFingerprint: string }> {
        return this.db.prepare(`SELECT r.namespace AS namespace, m.id AS memberId, t.dispatch_machine_id AS machineId, t.provider AS provider,
                t.workspace AS workspace, t.native_session_key AS nativeSessionId, t.provider_store_fingerprint AS providerStoreFingerprint
            FROM room_members m JOIN room_rooms r ON r.id=m.room_id AND r.lifecycle_state='active'
            JOIN room_native_task_reservations t ON t.room_id=m.room_id AND t.member_id=m.id AND t.hapi_session_id=m.session_id
                AND t.native_session_key IS NOT NULL AND t.provider_store_fingerprint IS NOT NULL AND t.dispatch_machine_id IS NOT NULL
            WHERE m.state='offline' AND m.execution_backend='native-hapi' AND m.session_id IS NOT NULL
                AND t.created_at=(SELECT MAX(x.created_at) FROM room_native_task_reservations x WHERE x.room_id=m.room_id AND x.member_id=m.id
                    AND x.hapi_session_id=m.session_id AND x.native_session_key IS NOT NULL)
            GROUP BY m.id`).all() as never
    }

    /** Launches the Runner has not answered for. Only these may be re-inspected; nothing here is ever relaunched. */
    listUnknownAttempts(): Array<{ namespace: string; reservation: RoomNativeTaskReservation }> {
        return (this.db.prepare(`SELECT t.*,r.namespace AS room_namespace FROM room_native_task_reservations t
            JOIN room_rooms r ON r.id=t.room_id WHERE t.state='unknown_attempt' AND t.dispatch_machine_id IS NOT NULL
            ORDER BY t.created_at`).all() as Array<ReservationRow & { room_namespace: string }>)
            .map(row => ({ namespace: row.room_namespace, reservation: mapReservation(row) }))
    }

    /** Starts of one member whose outcome is still open, oldest first (D-084 I4). */
    unsettledAttempts(roomId: string, memberId: string): RoomNativeTaskReservation[] {
        return (this.db.prepare(`SELECT * FROM room_native_task_reservations WHERE room_id=? AND member_id=?
            AND state IN ('starting','unknown_attempt') ORDER BY created_at`).all(roomId, memberId) as ReservationRow[]).map(mapReservation)
    }

    /** An Agent may not leave the roster or be archived while one of its starts could still be running. */
    private assertAttemptsSettled(roomId: string, memberId: string): void {
        if (this.unsettledAttempts(roomId, memberId).length)
            throw new RoomConflictError('An earlier start of this Agent is still unconfirmed. It is checked with the Runner first; try again when the Runner is connected.')
    }

    setupRetry(namespace: string, roomId: string, commandId: string) {
        const row = this.db.prepare('SELECT retry_command_id FROM room_native_launch_setups WHERE room_id=? AND command_id=?')
            .get(roomId,commandId) as {retry_command_id:string|null}|undefined
        return row?.retry_command_id ? this.getReservation(namespace,roomId,row.retry_command_id) : null
    }

    retryInitialSetup(namespace: string, roomId: string, owner: number, commandId: string,
        request: RoomPermanentAgentRequest, connection: PiConnection | null, verified: VerifiedRoomWorkspace) {
        return this.db.transaction(() => {
            const previous = this.initialSetup(namespace,roomId,owner,commandId)
            const existing = this.setupRetry(namespace,roomId,commandId)
            if (existing) return {reservation:existing,inserted:false}
            if (previous.state !== 'failed' || !this.setupVisible(roomId,commandId) || request.role !== previous.agentRole || request.provider !== previous.provider)
                throw new RoomConflictError('Check the previous startup before retrying')
            const result = previous.lifecycle === 'task'
                ? this.reserveOwnerTaskAgent(namespace,roomId,owner,{commandId:request.commandId,provider:request.provider,displayName:request.displayName,
                    workspace:request.workspace,machineId:request.machineId,objective:previous.objective},verified)
                : this.reservePermanentAgent(namespace,roomId,owner,request,verified)
            if (!result.inserted) throw new RoomConflictError('Retry command belongs to a different setup')
            if (connection) this.savePiConnection(namespace,roomId,owner,result.reservation.memberId,connection)
            this.db.prepare('UPDATE room_native_launch_setups SET retry_command_id=? WHERE room_id=? AND command_id=?').run(request.commandId,roomId,commandId)
            this.db.prepare('DELETE FROM room_pi_connections WHERE room_id=? AND member_id=?').run(roomId,previous.memberId)
            return result
        })()
    }

    deleteInitialSetup(namespace: string, roomId: string, owner: number, commandId: string) {
        return this.db.transaction(() => {
            const r = this.initialSetup(namespace,roomId,owner,commandId)
            if (r.state !== 'failed' || this.setupRetry(namespace,roomId,commandId)) throw new RoomConflictError('Check the previous startup before deleting')
            this.db.prepare('UPDATE room_native_launch_setups SET deleted_at=COALESCE(deleted_at,?) WHERE room_id=? AND command_id=?').run(Date.now(),roomId,commandId)
            this.db.prepare('DELETE FROM room_pi_connections WHERE room_id=? AND member_id=?').run(roomId,r.memberId)
            return {deleted:true}
        })()
    }

    private transition(roomId: string, commandId: string, before: RoomNativeTaskState,
        after: RoomNativeTaskState): RoomNativeTaskReservation {
        return this.db.transaction(() => {
            const changed = this.db.prepare(`UPDATE room_native_task_reservations SET state=?,updated_at=?
                WHERE room_id=? AND command_id=? AND state=?`).run(after, Date.now(), roomId, commandId, before)
            if (changed.changes !== 1) throw new RoomConflictError(`Task launch is not ${before}; inspect its existing outcome`)
            const row = this.db.prepare('SELECT * FROM room_native_task_reservations WHERE room_id=? AND command_id=?')
                .get(roomId, commandId) as ReservationRow
            return mapReservation(row)
        })()
    }
}
