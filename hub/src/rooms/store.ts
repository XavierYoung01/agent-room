import type { VerifiedRoomWorkspace } from './workspace'
import { RoomManagerTransferSchema, type RoomManagerTransfer } from '@hapi/protocol/rooms'
import { MANAGER_AGENT_LIFECYCLE } from './agentLifecycle'
import { projectedRoomReadEvents } from './projectedMessageReads'
import { decodeMessageContent } from '../store/contentCodec'
import { createHmac, timingSafeEqual } from 'node:crypto'
import { isRoomConversationMessage, type RoomMessageReader } from '@hapi/protocol/roomMessageReads'
import { Database } from 'bun:sqlite'
import { createHash, randomBytes } from 'node:crypto'
import { isAbsolute, resolve } from 'node:path'
import type {
    RoomActor,
    RoomArtifact,
    RoomCapabilities,
    RoomDelivery,
    RoomEvent,
    RoomEventHistoryPage,
    RoomEventKind,
    RoomInboxMessage,
    RoomImage,
    RoomMember,
    RoomMemberCreate,
    RoomOwnedWorkerCreate,
    RoomMemberRemove,
    RoomMemberRename,
    RoomManagerAction,
    RoomManagerDecision,
    RoomCompletionRequest,
    RoomWorkerPost,
    RoomReminderEvent,
    RoomReminder,
    RoomManagerSupervisionSummary,
    RoomRecord,
    RoomSnapshot,
    RoomClaudeQuestion,
    RoomNativePrompt,
    RoomNativePromptDetail,
    RoomCodexQuestion,
    RoomCodexQuestionDetail,
    RoomProcessingUpdateRequest,
    RoomProcessingState,
    RoomMessageSearchQuery,
    RoomMessageSpeakersQuery,
    RoomMessageSearchPage,
    RoomMessageSpeakers,
    RoomTerminateRequest
} from '@hapi/protocol/rooms'
import type { RoomReachLimitStatus } from '@hapi/protocol/rooms'
import { ROOM_SCHEMA_VERSION, ROOM_MESSAGE_MAX_LENGTH, isClaudeAwaitingNativeTurn, mentionsRoomOwner, requestsRoomOwnerReply } from '@hapi/protocol/rooms'
import { roomMentionHandles, requireKnownMentionHandles, requireVisibleRecipientMentions, roomMemberHandle, roomMentionedMembers } from './mentions'
import { RoomAuthorizationError, RoomConflictError, RoomNotFoundError, RoomValidationError } from './errors'
import { removeRoomImageFile } from './roomImages'
import { ROOM_PURGE_TABLE_SQL, ROOM_PURGE_INDEX_SQL, RoomPurgeStore } from './roomPurge'
import { NATIVE_LIFECYCLE_SCHEMA_SQL, NATIVE_LIFECYCLE_ARCHIVE_SQL, NATIVE_DOCUMENT_WORKFLOW_SQL, NATIVE_PI_SCHEMA_SQL, NATIVE_AGY_RESERVATION_UPGRADE_SQL, NATIVE_LAUNCH_SETUP_SQL, NATIVE_MANAGER_ACTION_SQL, RoomNativeLifecycleStore, inspectNativeLifecycleSchema,
    type RoomNativeTaskReservation } from './nativeLifecycle'
import { buildRoomReplyCommand } from './onboarding'
import type { RoomNativeEnrollmentInspectionRequest } from '@hapi/protocol/roomAgentPolicy'

type RoomRow = {
    id: string; namespace: string; name: string; directory: string; owner_user_id: number
    lifecycle_state: 'active' | 'deleting' | 'deleted' | 'closed'
    manager_member_id: string; arrangement: string; arrangement_revision: number; event_seq: number; roster_version: number
    decision_generation: number; manager_cursor: number; created_at: number; updated_at: number
}
type MemberRow = {
    id: string; room_id: string; kind: 'manager' | 'worker'; display_name: string; role: string
    origin: 'owned' | 'attached'
    execution_backend: RoomMember['executionBackend']
    provider: 'qwen' | 'claude' | 'codex' | 'pi' | 'agy' | 'system'; session_id: string | null; machine_id: string | null
    state: RoomMember['state']; capabilities_json: string; control_epoch: number; automation_held: number
    created_at: number; updated_at: number
}
type EventRow = {
    id: string; room_id: string; seq: number; command_id: string | null; external_event_id: string | null
    actor_id: string; actor_kind: RoomActor['kind']; actor_display_name: string; kind: RoomEventKind
    recipient_ids_json: string; assignment_id: string | null; cause_event_id: string | null
    payload_json: string; created_at: number; schema_version: number
}
type DeliveryRow = {
    id: string; room_id: string; event_id: string; member_id: string; session_id: string; control_epoch: number
    state: RoomDelivery['state']; attempt_count: number; attempt_id: string | null; next_attempt_at: number | null
    native_receipt: string | null; uncertainty_reason: string | null; last_error: string | null
    created_at: number; updated_at: number
}
type ArtifactRow = { id: string; room_id: string; assignment_id: string | null; content_hash: string; display_path: string; original_path: string; snapshot_path: string; mime_type: string; size: number; created_at: number }
type ImageRow = { id: string; room_id: string; namespace: string; owner_user_id: number; mime_type: 'image/png' | 'image/jpeg'; width: number; height: number; size: number; sha256: string; original_name: string; state: 'pending' | 'ready' | 'attached' | 'deleting'; event_id: string | null; created_at: number }
type ProcessingRow = { event_id: string; room_id: string; state: RoomProcessingState; version: number; updated_by_id: string; updated_by_kind: RoomActor['kind']; updated_by_name: string; reason: string; created_at: number; updated_at: number }
type ReachLimitRow = { member_id: string; room_id: string; provider: 'claude' | 'codex'; native_session_id: string;
    control_epoch: number; phase: 'unknown' | 'limited' | 'recovered'; turn_id: string | null;
    turn_state: 'started' | 'failed' | 'succeeded' | null;
    source: 'claude-stop-failure' | 'codex-turn-completed' | null;
    evidence_id: string | null; observed_at: number | null; reset_at: number | null; recovered_at: number | null }
export type RoomTerminationTarget = { kind: 'manager' | 'worker'; room_id: string; member_id: string;
    integration_key: string; generation: number; control_epoch: number; instance_id: string; state: 'never-created' | 'no-session' | 'running';
    tab_id: string | null; observer_present: boolean; tmux_session?: string; session_id?: string;
    session_created?: number; pane_id?: string; pane_pid?: number; foreground_pid?: number;
    foreground_name?: string; foreground_start?: string; native_session_id?: string | null }
export type RoomTerminationTargetState = 'pending' | 'stopping' | 'blocked' | 'reconfirmation-required' | 'stopped' | 'unresolved-by-owner'
export type RoomTerminationJob = { roomId: string; commandId: string; state: 'pending' | 'running' | 'blocked' | 'complete';
    errorCode: string | null;
    targets: Array<{ memberId: string; target: RoomTerminationTarget; state: RoomTerminationTargetState;
        errorCode: string | null; errorDetails: Record<string, unknown> | null }>;
    anomalies: RoomTerminationAnomaly[] }
export type RoomTerminationAnomaly = { integrationKey: string; tabId: string | null; tmuxSession: string | null;
    instanceId: string | null; source: string; state: 'blocked' | 'unresolved-by-owner' }
const PROCESSING_TABLE_SQL = `CREATE TABLE room_message_processing (
    event_id TEXT PRIMARY KEY, room_id TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('received','queued','processing','review','blocked','completed')),
    version INTEGER NOT NULL CHECK(version > 0),
    updated_by_id TEXT NOT NULL, updated_by_kind TEXT NOT NULL, updated_by_name TEXT NOT NULL,
    reason TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    FOREIGN KEY(event_id) REFERENCES room_events(id), FOREIGN KEY(room_id) REFERENCES room_rooms(id)
)`
const PROCESSING_INDEX_SQL = 'CREATE INDEX idx_room_message_processing_room ON room_message_processing(room_id, updated_at DESC)'
const TERMINATION_JOBS_TABLE_SQL = `CREATE TABLE room_termination_jobs (
    room_id TEXT PRIMARY KEY, command_id TEXT NOT NULL UNIQUE, request_hash TEXT NOT NULL,
    owner_user_id INTEGER NOT NULL, expected_roster_version INTEGER NOT NULL,
    expected_decision_generation INTEGER NOT NULL, target_digest TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('pending','running','blocked','complete')),
    error_code TEXT,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    FOREIGN KEY(room_id) REFERENCES room_rooms(id)
)`
const TERMINATION_TARGETS_TABLE_SQL = `CREATE TABLE room_termination_targets (
    room_id TEXT NOT NULL, member_id TEXT NOT NULL, target_json TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('pending','stopping','blocked','reconfirmation-required','stopped','unresolved-by-owner')),
    error_code TEXT, error_details_json TEXT, updated_at INTEGER NOT NULL,
    PRIMARY KEY(room_id,member_id),
    FOREIGN KEY(room_id) REFERENCES room_termination_jobs(room_id),
    FOREIGN KEY(member_id) REFERENCES room_members(id)
)`
const TERMINATION_ANOMALIES_TABLE_SQL = `CREATE TABLE room_termination_anomalies (
    room_id TEXT NOT NULL, integration_key TEXT NOT NULL, tab_id TEXT,
    tmux_session TEXT, instance_id TEXT, source TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('blocked','unresolved-by-owner')),
    updated_at INTEGER NOT NULL, PRIMARY KEY(room_id,integration_key),
    FOREIGN KEY(room_id) REFERENCES room_rooms(id)
)`
const REACH_LIMIT_SIGNALS_TABLE_SQL = `CREATE TABLE room_reach_limit_signals (
    member_id TEXT PRIMARY KEY, room_id TEXT NOT NULL,
    provider TEXT NOT NULL CHECK(provider IN ('claude','codex')),
    native_session_id TEXT NOT NULL, control_epoch INTEGER NOT NULL,
    phase TEXT NOT NULL CHECK(phase IN ('unknown','limited','recovered')),
    turn_id TEXT, turn_state TEXT CHECK(turn_state IN ('started','failed','succeeded')),
    source TEXT CHECK(source IN ('claude-stop-failure','codex-turn-completed')),
    evidence_id TEXT, observed_at INTEGER, reset_at INTEGER, recovered_at INTEGER,
    updated_at INTEGER NOT NULL,
    FOREIGN KEY(member_id) REFERENCES room_members(id) ON DELETE CASCADE,
    FOREIGN KEY(room_id) REFERENCES room_rooms(id) ON DELETE CASCADE
)`
const MESSAGE_READS_SQL = `CREATE TABLE room_message_readers (
    room_id TEXT NOT NULL, event_id TEXT NOT NULL, member_id TEXT NOT NULL,
    session_id TEXT NOT NULL, native_session_key TEXT NOT NULL, control_epoch INTEGER NOT NULL,
    source TEXT NOT NULL CHECK(source IN ('native-input','mcp-result')), read_at INTEGER NOT NULL,
    PRIMARY KEY(room_id,event_id,member_id),
    FOREIGN KEY(room_id) REFERENCES room_rooms(id) ON DELETE CASCADE,
    FOREIGN KEY(event_id) REFERENCES room_events(id) ON DELETE CASCADE,
    FOREIGN KEY(member_id) REFERENCES room_members(id) ON DELETE CASCADE
)`
const normalizedSchemaSql = (value: string) => value.replace(/\s+/g, ' ').trim()
export type RoomProcessingStatus = { eventId: string; state: RoomProcessingState; version: number; updatedBy: RoomActor; reason: string; createdAt: number; updatedAt: number }
function mapProcessing(row: ProcessingRow): RoomProcessingStatus {
    return { eventId: row.event_id, state: row.state, version: row.version,
        updatedBy: { id: row.updated_by_id, kind: row.updated_by_kind, displayName: row.updated_by_name },
        reason: row.reason, createdAt: row.created_at, updatedAt: row.updated_at }
}
// Public room activity can be cited. Lifecycle records and internal delivery
// receipts are deliberately excluded; citing an alert never answers it.
const REFERENCEABLE_EVENT_KINDS: ReadonlySet<RoomEventKind> = new Set([
    'message', 'attention_required', 'reminder_received', 'artifact_submitted',
    'completion_reported', 'assignment_created', 'assignment_updated', 'manager_decision',
    'arrangement_amended', 'member_added', 'member_renamed', 'member_removed', 'member_controlled'
])
const IMAGE_ROOM_QUOTA = 100 * 1024 * 1024
const IMAGE_USER_QUOTA = 500 * 1024 * 1024
const IMAGE_TOTAL_QUOTA = 2 * 1024 * 1024 * 1024
const IMAGE_DRAFT_TTL_MS = 24 * 60 * 60 * 1000
function mapImage(row: ImageRow): RoomImage {
    return { id: row.id, roomId: row.room_id, mimeType: row.mime_type, width: row.width, height: row.height,
        size: row.size, sha256: row.sha256, originalName: row.original_name,
        url: `/api/rooms/${encodeURIComponent(row.room_id)}/images/${encodeURIComponent(row.id)}` }
}
type SupervisionRow = { id: string; room_id: string; state: string; source_event_id: string; cycle: number; interval_ms: number; next_wake_at: number; idle_rounds: number; created_at: number; updated_at: number }
type ClaudeBindingRow = { member_id: string; room_id: string; claude_session_id: string; tmux_socket: string; pane_id: string; control_epoch: number; state: string; state_at: number; waiter_id: string | null; waiter_expires_at: number | null; waiter_heartbeat_at: number | null; wake_event_id: string | null; wake_ack_at: number | null; wake_turn_id: string | null; wake_context_claimed_at: number | null; updated_at: number }
type ClaudeQuestionRow = { request_id: string; room_id: string; member_id: string; claude_session_id: string; tool_use_id: string; control_epoch: number; question: string; options_json: string; state: RoomClaudeQuestion['state']; answer: string | null; event_id: string; expires_at: number; last_poll_at: number | null }
type OwnedTabRow = { member_id: string; room_id: string; integration_key: string; tab_id: string | null;
    provider: 'claude' | 'codex'; permission_mode: string; cwd: string; generation: number;
    cleanup_state: 'provisioning' | 'active' | 'restarting' | 'deleting' | 'deleted';
    restart_command_id: string | null; restart_previous_state: 'active' | 'provisioning' | null;
    created_at: number; updated_at: number }
export type RoomOwnedWorker = { room: RoomRecord; member: RoomMember; integrationKey: string;
    tabId: string | null; provider: 'claude' | 'codex'; permissionMode: string; cwd: string; generation: number; cleanupState: OwnedTabRow['cleanup_state'] }
type ManagerLaunchRow = { room_id: string; command_id: string; action: 'start' | 'restart'; generation: number;
    expected_tab_id: string | null; state: 'reserved' | 'launched' | 'failed' | 'unknown'; tab_id: string | null;
    created_at: number; credential_id: string | null }
export type ManagerLaunch = { commandId: string; action: 'start' | 'restart'; generation: number;
    expectedTabId: string | null; state: ManagerLaunchRow['state']; tabId: string | null }
function mapManagerLaunch(row: ManagerLaunchRow): ManagerLaunch {
    return { commandId: row.command_id, action: row.action, generation: row.generation,
        expectedTabId: row.expected_tab_id, state: row.state, tabId: row.tab_id }
}
type NativePromptRow = { request_id: string; room_id: string; member_id: string; provider: RoomNativePrompt['provider']; kind: RoomNativePrompt['kind'];
    session_id: string; pane_id: string | null; socket: string | null; control_epoch: number; server_generation: string | null;
    connection_request_id: string | null; thread_id: string | null; turn_id: string | null; item_id: string | null;
    detail_json: string; state: RoomNativePrompt['state']; decision: string | null; event_id: string;
    expires_at: number; last_poll_at: number | null; created_at: number; updated_at: number }

const json = (value: unknown) => JSON.stringify(value)
export const terminationTargetDigest = (targets: RoomTerminationTarget[]): string =>
    createHash('sha256').update(json([...targets].sort((a, b) => a.member_id.localeCompare(b.member_id)))).digest('hex')
const parseJson = <T>(value: string): T => JSON.parse(value) as T
const humanActor = (userId: number): RoomActor => ({ id: `human:${userId}`, kind: 'human', displayName: 'You' })
const HUMAN_ONLY_CLAUDE_CHOICE = /\b(?:permission|approve|authorization|trust\s+(?:this\s+)?directory|pay|payment|purchase|billing|quota|rate\s*limit|delete|erase|overwrite|destroy|deploy|publish|merge|commit|push)\b|权限|授权|信任|付费|支付|购买|删除|覆盖|部署|发布|合并|不可逆|额度|限额/i
const HUMAN_ONLY_CLAUDE_OPTION = /^(?:yes|allow|approve|confirm|proceed|continue|accept|i agree|grant|是|允许|确认|继续|同意)$/i
function completeClaudePermissionInput(toolName: string, input: Record<string, unknown>, cwd: string): boolean {
    // A Write/Edit hook does not include the before-image or exact diff. An
    // approval card must never invite a blind write approval.
    if (!cwd.startsWith('/') || cwd.includes('\0')) return false
    return (toolName === 'Bash' && typeof input.command === 'string' && input.command.trim().length > 0)
        || (toolName === 'Read' && typeof input.file_path === 'string' && input.file_path.trim().length > 0)
}
function claudeChoiceNeedsHuman(question: string, options: string[]): boolean {
    return HUMAN_ONLY_CLAUDE_CHOICE.test([question, ...options].join(' ')) || options.some(option => HUMAN_ONLY_CLAUDE_OPTION.test(option.trim()))
}

function mapRoom(row: RoomRow): RoomRecord {
    return { id: row.id, namespace: row.namespace, name: row.name, directory: row.directory, lifecycleState: row.lifecycle_state, ownerUserId: row.owner_user_id,
        managerMemberId: row.manager_member_id, arrangement: row.arrangement, arrangementRevision: row.arrangement_revision,
        eventSeq: row.event_seq, rosterVersion: row.roster_version, decisionGeneration: row.decision_generation, managerCursor: row.manager_cursor,
        createdAt: row.created_at, updatedAt: row.updated_at }
}
function mapMember(row: MemberRow): RoomMember {
    return { id: row.id, roomId: row.room_id, kind: row.kind, origin: row.origin,
        executionBackend: row.execution_backend, displayName: row.display_name, role: row.role,
        provider: row.provider, sessionId: row.session_id, machineId: row.machine_id, state: row.state,
        capabilities: parseJson<RoomCapabilities>(row.capabilities_json), controlEpoch: row.control_epoch,
        automationHeld: row.automation_held === 1, createdAt: row.created_at, updatedAt: row.updated_at }
}
function mapEvent(row: EventRow): RoomEvent {
    return { id: row.id, roomId: row.room_id, seq: row.seq, commandId: row.command_id,
        externalEventId: row.external_event_id, actor: { id: row.actor_id, kind: row.actor_kind, displayName: row.actor_display_name },
        kind: row.kind, recipientIds: parseJson<string[]>(row.recipient_ids_json), assignmentId: row.assignment_id,
        causeEventId: row.cause_event_id, payload: parseJson<Record<string, unknown>>(row.payload_json),
        createdAt: row.created_at, schemaVersion: row.schema_version }
}
function mapDelivery(row: DeliveryRow): RoomDelivery {
    return { id: row.id, roomId: row.room_id, eventId: row.event_id, memberId: row.member_id, sessionId: row.session_id,
        controlEpoch: row.control_epoch, state: row.state, attemptCount: row.attempt_count, attemptId: row.attempt_id,
        nextAttemptAt: row.next_attempt_at, nativeReceipt: row.native_receipt, uncertaintyReason: row.uncertainty_reason,
        lastError: row.last_error, createdAt: row.created_at, updatedAt: row.updated_at }
}
function mapArtifact(row: ArtifactRow): RoomArtifact {
    return { id: row.id, roomId: row.room_id, assignmentId: row.assignment_id, contentHash: row.content_hash,
        displayPath: row.display_path, originalPath: row.original_path, snapshotPath: row.snapshot_path,
        mimeType: row.mime_type, size: row.size, createdAt: row.created_at }
}

/** Role of a native Room's Manager row until the owner's chosen session claims it. */
const NATIVE_MANAGER_PLACEHOLDER_ROLE = 'Manager awaiting owner session choice'

export class RoomStore {
    private readonly projectedReaderHeads = new Map<string, number>()
    readonly native: RoomNativeLifecycleStore
    readonly purge: RoomPurgeStore
    // Emergency v10-compatible mode. It retains every reach record and holds
    // pending deliveries for members with one while Room history remains live.
    // It is a separate reviewed deployment choice, never an implicit fallback.
    private readonly reachFallback = process.env.AGENT_ROOM_REACH_FALLBACK === '1'
    constructor(private readonly db: Database) {
        if (this.reachFallback) {
            const exists = this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='room_schema_meta'").get()
            const prior = exists ? this.db.prepare('SELECT version FROM room_schema_meta WHERE singleton=1').get() as { version: number } | undefined : undefined
            if (prior?.version !== 10) throw new Error('Reach fallback requires an existing Room schema 10 database')
        }
        this.initSchema()
        this.native = new RoomNativeLifecycleStore(db, reservation => this.materializeNativeTaskMember(reservation),
            (roomId,commandId,payload)=>{this.insertEvent(roomId,commandId,{id:'system:agent-lifecycle',kind:'system',displayName:'Agent lifecycle'},'member_controlled',payload)})
        this.purge = new RoomPurgeStore(db, this.native)
        this.native.quarantineUnsettledStarts()
        this.repairAdoptedManagerProvider()
        // A copied database used for review must never delete files from the live default media root.
        if (process.env.AGENT_ROOM_MEDIA_ROOT) this.recoverInterruptedRoomImages()
        this.recoverInterruptedTerminalControls()
        this.recoverInterruptedDeliveries()
    }

    /** Earlier releases claimed a Manager placeholder that adopted an existing conversation without recording
     * the launched provider. The leftover provider "system" makes the identity check read the bound session as
     * Codex, so a Claude, Pi or Agy Manager rejected every owner action ("Native member session identity
     * changed") and Room tool or delivery check. A Codex Manager still validates through that same reading and
     * keeps working, so it is left exactly as it is. Only the bound, active Manager is repaired, to the
     * provider its launch receipt already proves; the exact-session check itself is unchanged. */
    private repairAdoptedManagerProvider(): void {
        const broken = this.db.prepare(`SELECT m.id,m.room_id roomId,t.provider FROM room_members m
            JOIN room_native_task_reservations t ON t.room_id=m.room_id AND t.member_id=m.id
                AND t.agent_role='manager' AND t.state='active' AND t.hapi_session_id=m.session_id
            WHERE m.kind='manager' AND m.execution_backend='native-hapi' AND m.provider='system'
                AND t.provider IN ('claude','pi','agy')`).all() as Array<{ id: string; roomId: string; provider: string }>
        if (broken.length === 0) return
        this.db.transaction(() => {
            const now = Date.now()
            for (const row of broken) {
                this.db.prepare(`UPDATE room_members SET provider=?,updated_at=?,
                    role=CASE WHEN role=? THEN 'manager' ELSE role END
                    WHERE id=? AND room_id=? AND provider='system'`)
                    .run(row.provider, now, NATIVE_MANAGER_PLACEHOLDER_ROLE, row.id, row.roomId)
                this.db.prepare('UPDATE room_rooms SET roster_version=roster_version+1 WHERE id=?').run(row.roomId)
            }
        })()
    }

    private initSchema(): void {
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS room_schema_meta (singleton INTEGER PRIMARY KEY CHECK(singleton = 1), version INTEGER NOT NULL);
            INSERT OR IGNORE INTO room_schema_meta(singleton, version) VALUES (1, 1);
            CREATE TABLE IF NOT EXISTS room_rooms (
                id TEXT PRIMARY KEY, namespace TEXT NOT NULL, name TEXT NOT NULL, directory TEXT NOT NULL,
                owner_user_id INTEGER NOT NULL, manager_member_id TEXT NOT NULL, arrangement TEXT NOT NULL,
                arrangement_revision INTEGER NOT NULL DEFAULT 1, event_seq INTEGER NOT NULL DEFAULT 0,
                decision_generation INTEGER NOT NULL DEFAULT 0, manager_cursor INTEGER NOT NULL DEFAULT 0,
                created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_room_rooms_namespace ON room_rooms(namespace, updated_at DESC);
            CREATE TABLE IF NOT EXISTS room_members (
                id TEXT PRIMARY KEY, room_id TEXT NOT NULL, kind TEXT NOT NULL, display_name TEXT NOT NULL,
                role TEXT NOT NULL, provider TEXT NOT NULL, session_id TEXT, machine_id TEXT, state TEXT NOT NULL,
                capabilities_json TEXT NOT NULL, control_epoch INTEGER NOT NULL DEFAULT 0,
                automation_held INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
                FOREIGN KEY(room_id) REFERENCES room_rooms(id) ON DELETE CASCADE
            );
            CREATE UNIQUE INDEX IF NOT EXISTS idx_room_members_active_session
                ON room_members(session_id) WHERE session_id IS NOT NULL AND state != 'removed';
            CREATE INDEX IF NOT EXISTS idx_room_members_room ON room_members(room_id, created_at);
            CREATE TABLE IF NOT EXISTS room_manager_launch_requests (
                room_id TEXT NOT NULL, command_id TEXT NOT NULL, action TEXT NOT NULL,
                generation INTEGER NOT NULL, expected_tab_id TEXT, state TEXT NOT NULL,
                tab_id TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
                PRIMARY KEY(room_id, command_id),
                FOREIGN KEY(room_id) REFERENCES room_rooms(id) ON DELETE CASCADE
            );
            CREATE UNIQUE INDEX IF NOT EXISTS idx_room_manager_launch_active
                ON room_manager_launch_requests(room_id) WHERE state IN ('reserved','unknown');
            CREATE TABLE IF NOT EXISTS room_instruction_revisions (
                room_id TEXT NOT NULL, revision INTEGER NOT NULL, text TEXT NOT NULL, author_id TEXT NOT NULL,
                parent_revision INTEGER, created_at INTEGER NOT NULL, PRIMARY KEY(room_id, revision),
                FOREIGN KEY(room_id) REFERENCES room_rooms(id) ON DELETE CASCADE
            );
            CREATE TABLE IF NOT EXISTS room_events (
                id TEXT PRIMARY KEY, room_id TEXT NOT NULL, seq INTEGER NOT NULL, command_id TEXT,
                external_event_id TEXT, actor_id TEXT NOT NULL, actor_kind TEXT NOT NULL,
                actor_display_name TEXT NOT NULL, kind TEXT NOT NULL, recipient_ids_json TEXT NOT NULL DEFAULT '[]',
                assignment_id TEXT, cause_event_id TEXT, payload_json TEXT NOT NULL, created_at INTEGER NOT NULL,
                schema_version INTEGER NOT NULL DEFAULT 1, FOREIGN KEY(room_id) REFERENCES room_rooms(id) ON DELETE CASCADE,
                UNIQUE(room_id, seq), UNIQUE(room_id, command_id), UNIQUE(room_id, external_event_id)
            );
            CREATE INDEX IF NOT EXISTS idx_room_events_page ON room_events(room_id, seq);
            CREATE INDEX IF NOT EXISTS idx_room_events_kind_page ON room_events(room_id, kind, seq);
            CREATE TABLE IF NOT EXISTS room_assignments (
                id TEXT PRIMARY KEY, room_id TEXT NOT NULL, owner_member_id TEXT NOT NULL, instruction_revision INTEGER NOT NULL,
                accepted_delivery_id TEXT, native_turn_id TEXT, status TEXT NOT NULL, outcome TEXT,
                artifact_ids_json TEXT NOT NULL DEFAULT '[]', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
                FOREIGN KEY(room_id) REFERENCES room_rooms(id) ON DELETE CASCADE,
                FOREIGN KEY(owner_member_id) REFERENCES room_members(id)
            );
            CREATE TABLE IF NOT EXISTS room_deliveries (
                id TEXT PRIMARY KEY, room_id TEXT NOT NULL, event_id TEXT NOT NULL, member_id TEXT NOT NULL,
                session_id TEXT NOT NULL, control_epoch INTEGER NOT NULL, state TEXT NOT NULL, attempt_count INTEGER NOT NULL DEFAULT 0,
                attempt_id TEXT, next_attempt_at INTEGER, native_receipt TEXT, uncertainty_reason TEXT, last_error TEXT,
                created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
                FOREIGN KEY(room_id) REFERENCES room_rooms(id) ON DELETE CASCADE,
                FOREIGN KEY(event_id) REFERENCES room_events(id) ON DELETE CASCADE,
                FOREIGN KEY(member_id) REFERENCES room_members(id), UNIQUE(event_id, member_id, control_epoch)
            );
            CREATE INDEX IF NOT EXISTS idx_room_deliveries_dispatch ON room_deliveries(state, next_attempt_at, session_id);
            CREATE TABLE IF NOT EXISTS room_manager_decisions (
                id TEXT PRIMARY KEY, room_id TEXT NOT NULL, input_cursor INTEGER NOT NULL, instruction_revision INTEGER NOT NULL,
                decision_generation INTEGER NOT NULL, model TEXT NOT NULL, prompt_version TEXT NOT NULL,
                request_id TEXT NOT NULL, actions_json TEXT NOT NULL, reason TEXT NOT NULL, usage_json TEXT,
                latency_ms INTEGER, created_at INTEGER NOT NULL, FOREIGN KEY(room_id) REFERENCES room_rooms(id) ON DELETE CASCADE
            );
            CREATE TABLE IF NOT EXISTS room_artifacts (
                id TEXT PRIMARY KEY, room_id TEXT NOT NULL, assignment_id TEXT, content_hash TEXT NOT NULL,
                display_path TEXT NOT NULL, original_path TEXT NOT NULL, snapshot_path TEXT NOT NULL,
                mime_type TEXT NOT NULL, size INTEGER NOT NULL, created_at INTEGER NOT NULL,
                FOREIGN KEY(room_id) REFERENCES room_rooms(id) ON DELETE CASCADE
            );
            CREATE TABLE IF NOT EXISTS room_reminder_receipts (
                provider TEXT NOT NULL, reminder_id TEXT NOT NULL, cycle_id TEXT NOT NULL, room_id TEXT NOT NULL,
                event_id TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY(provider, reminder_id, cycle_id),
                FOREIGN KEY(room_id) REFERENCES room_rooms(id) ON DELETE CASCADE,
                FOREIGN KEY(event_id) REFERENCES room_events(id) ON DELETE CASCADE
            );
            CREATE TABLE IF NOT EXISTS room_manager_supervisions (
                id TEXT PRIMARY KEY, room_id TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('active','cancelled','stopped')),
                source_event_id TEXT NOT NULL, cycle INTEGER NOT NULL DEFAULT 0, interval_ms INTEGER NOT NULL,
                next_wake_at INTEGER NOT NULL, idle_rounds INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
                ended_at INTEGER, ended_by TEXT, end_reason TEXT,
                FOREIGN KEY(room_id) REFERENCES room_rooms(id) ON DELETE CASCADE,
                FOREIGN KEY(source_event_id) REFERENCES room_events(id) ON DELETE CASCADE
            );
            CREATE UNIQUE INDEX IF NOT EXISTS room_manager_supervisions_one_active ON room_manager_supervisions(room_id) WHERE state='active';
            CREATE TABLE IF NOT EXISTS room_owner_mention_reads (
                room_id TEXT NOT NULL, user_id INTEGER NOT NULL, event_id TEXT NOT NULL, read_at INTEGER NOT NULL,
                PRIMARY KEY(room_id, user_id, event_id),
                FOREIGN KEY(room_id) REFERENCES room_rooms(id) ON DELETE CASCADE,
                FOREIGN KEY(event_id) REFERENCES room_events(id) ON DELETE CASCADE
            );
            CREATE TABLE IF NOT EXISTS room_owner_message_stars (
                room_id TEXT NOT NULL, user_id INTEGER NOT NULL, event_id TEXT NOT NULL, starred_at INTEGER NOT NULL,
                PRIMARY KEY(room_id, user_id, event_id),
                FOREIGN KEY(room_id) REFERENCES room_rooms(id) ON DELETE CASCADE,
                FOREIGN KEY(event_id) REFERENCES room_events(id) ON DELETE CASCADE
            );
            CREATE TABLE IF NOT EXISTS room_worker_credentials (
                id TEXT PRIMARY KEY, room_id TEXT NOT NULL, member_id TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE,
                created_at INTEGER NOT NULL, revoked_at INTEGER,
                FOREIGN KEY(room_id) REFERENCES room_rooms(id) ON DELETE CASCADE,
                FOREIGN KEY(member_id) REFERENCES room_members(id) ON DELETE CASCADE
            );
            CREATE TABLE IF NOT EXISTS room_reminder_credentials (
                id TEXT PRIMARY KEY, room_id TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL,
                revoked_at INTEGER, FOREIGN KEY(room_id) REFERENCES room_rooms(id) ON DELETE CASCADE
            );
            CREATE TABLE IF NOT EXISTS room_claude_bindings (
                member_id TEXT PRIMARY KEY, room_id TEXT NOT NULL, claude_session_id TEXT NOT NULL,
                tmux_socket TEXT NOT NULL, pane_id TEXT NOT NULL, control_epoch INTEGER NOT NULL,
                state TEXT NOT NULL, state_at INTEGER NOT NULL, waiter_id TEXT, waiter_expires_at INTEGER,
                waiter_heartbeat_at INTEGER, wake_event_id TEXT, wake_ack_at INTEGER,
                wake_turn_id TEXT, wake_context_claimed_at INTEGER, updated_at INTEGER NOT NULL,
                FOREIGN KEY(member_id) REFERENCES room_members(id) ON DELETE CASCADE
            );
            CREATE UNIQUE INDEX IF NOT EXISTS idx_room_claude_session ON room_claude_bindings(claude_session_id, tmux_socket, pane_id);
            CREATE TABLE IF NOT EXISTS room_claude_questions (
                request_id TEXT PRIMARY KEY, room_id TEXT NOT NULL, member_id TEXT NOT NULL,
                claude_session_id TEXT NOT NULL, tool_use_id TEXT NOT NULL, control_epoch INTEGER NOT NULL,
                question TEXT NOT NULL, options_json TEXT NOT NULL, state TEXT NOT NULL,
                answer TEXT, event_id TEXT NOT NULL, reply_event_id TEXT, expires_at INTEGER NOT NULL,
                last_poll_at INTEGER,
                created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
                FOREIGN KEY(member_id) REFERENCES room_members(id) ON DELETE CASCADE,
                UNIQUE(member_id, claude_session_id, tool_use_id)
            );
            CREATE TABLE IF NOT EXISTS room_codex_enrollments (
                member_id TEXT PRIMARY KEY, room_id TEXT NOT NULL, code_hash TEXT NOT NULL,
                control_epoch INTEGER NOT NULL, expires_at INTEGER NOT NULL, consumed_at INTEGER,
                FOREIGN KEY(member_id) REFERENCES room_members(id) ON DELETE CASCADE
            );
            CREATE TABLE IF NOT EXISTS room_codex_bindings (
                member_id TEXT PRIMARY KEY, room_id TEXT NOT NULL, thread_id TEXT NOT NULL UNIQUE,
                socket_path TEXT NOT NULL, control_epoch INTEGER NOT NULL, state TEXT NOT NULL,
                state_at INTEGER NOT NULL, server_generation TEXT, outage_event_id TEXT, updated_at INTEGER NOT NULL,
                FOREIGN KEY(member_id) REFERENCES room_members(id) ON DELETE CASCADE
            );
            CREATE TABLE IF NOT EXISTS room_codex_submissions (
                delivery_id TEXT PRIMARY KEY, event_id TEXT NOT NULL, member_id TEXT NOT NULL,
                thread_id TEXT NOT NULL, client_message_id TEXT NOT NULL UNIQUE, text TEXT NOT NULL, text_hash TEXT NOT NULL,
                turn_id TEXT, state TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
                FOREIGN KEY(delivery_id) REFERENCES room_deliveries(id) ON DELETE CASCADE
            );
            CREATE TABLE IF NOT EXISTS room_codex_questions (
                request_id TEXT PRIMARY KEY, room_id TEXT NOT NULL, member_id TEXT NOT NULL,
                control_epoch INTEGER NOT NULL, server_generation TEXT NOT NULL,
                thread_id TEXT NOT NULL, turn_id TEXT NOT NULL, item_id TEXT NOT NULL,
                question_id TEXT NOT NULL, connection_request_id TEXT NOT NULL,
                question TEXT NOT NULL, options_json TEXT NOT NULL, state TEXT NOT NULL,
                answer TEXT, event_id TEXT NOT NULL, expires_at INTEGER NOT NULL,
                created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
                UNIQUE(server_generation,thread_id,turn_id,item_id,question_id)
            );
        `)
        const hasColumn = (table: string, column: string): boolean =>
            (this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).some(row => row.name === column)
        for (const column of ['waiter_heartbeat_at', 'wake_ack_at']) {
            if (!hasColumn('room_claude_bindings', column)) this.db.exec(`ALTER TABLE room_claude_bindings ADD COLUMN ${column} INTEGER`)
        }
        if (!hasColumn('room_claude_bindings', 'wake_turn_id')) this.db.exec('ALTER TABLE room_claude_bindings ADD COLUMN wake_turn_id TEXT')
        if (!hasColumn('room_claude_bindings', 'wake_context_claimed_at')) this.db.exec('ALTER TABLE room_claude_bindings ADD COLUMN wake_context_claimed_at INTEGER')
        if (!hasColumn('room_claude_questions', 'last_poll_at')) this.db.exec('ALTER TABLE room_claude_questions ADD COLUMN last_poll_at INTEGER')
        const version = this.db.prepare('SELECT version FROM room_schema_meta WHERE singleton = 1').get() as { version: number } | undefined
        if (version?.version === 1) {
            this.db.transaction(() => {
                this.db.exec(`ALTER TABLE room_rooms ADD COLUMN roster_version INTEGER NOT NULL DEFAULT 1;
                    CREATE TABLE room_member_read_state (
                        member_id TEXT PRIMARY KEY, room_id TEXT NOT NULL, read_seq INTEGER NOT NULL,
                        delivered_roster_version INTEGER NOT NULL DEFAULT 0,
                        FOREIGN KEY(member_id) REFERENCES room_members(id) ON DELETE CASCADE,
                        FOREIGN KEY(room_id) REFERENCES room_rooms(id) ON DELETE CASCADE
                    );
                    INSERT INTO room_member_read_state(member_id, room_id, read_seq)
                    SELECT m.id, m.room_id, r.event_seq FROM room_members m JOIN room_rooms r ON r.id=m.room_id;
                    UPDATE room_schema_meta SET version=2 WHERE singleton=1;`)
            })()
        }
        const beforeOwnership = this.db.prepare('SELECT version FROM room_schema_meta WHERE singleton = 1').get() as { version: number } | undefined
        if (beforeOwnership?.version === 2) {
            this.db.transaction(() => {
                this.db.exec(`ALTER TABLE room_rooms ADD COLUMN lifecycle_state TEXT NOT NULL DEFAULT 'active';
                    ALTER TABLE room_members ADD COLUMN origin TEXT NOT NULL DEFAULT 'attached';
                    UPDATE room_members SET origin='owned' WHERE kind='manager';
                    CREATE UNIQUE INDEX idx_room_members_active_machine ON room_members(machine_id)
                        WHERE machine_id IS NOT NULL AND state!='removed';
                    CREATE TABLE room_owned_tabs (
                        member_id TEXT PRIMARY KEY, room_id TEXT NOT NULL, integration_key TEXT NOT NULL UNIQUE,
                        tab_id TEXT UNIQUE, provider TEXT NOT NULL, permission_mode TEXT NOT NULL, cwd TEXT NOT NULL DEFAULT '',
                        generation INTEGER NOT NULL DEFAULT 1, cleanup_state TEXT NOT NULL DEFAULT 'active',
                        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
                        FOREIGN KEY(member_id) REFERENCES room_members(id),
                        FOREIGN KEY(room_id) REFERENCES room_rooms(id)
                    );
                    INSERT INTO room_owned_tabs(member_id, room_id, integration_key, tab_id, provider, permission_mode, created_at, updated_at)
                    SELECT m.id, m.room_id, 'agent-room-manager:' || m.room_id,
                        CASE WHEN m.machine_id LIKE 'web-terminal:%' THEN SUBSTR(m.machine_id, 14) ELSE NULL END,
                        'codex', 'read-only', m.created_at, m.updated_at
                    FROM room_members m WHERE m.kind='manager';
                    UPDATE room_claude_questions SET state='expired', updated_at=strftime('%s','now')*1000
                        WHERE state IN ('pending','answered') AND member_id IN (SELECT id FROM room_members WHERE state='removed');
                    DELETE FROM room_claude_bindings WHERE member_id IN (SELECT id FROM room_members WHERE state='removed');
                    UPDATE room_schema_meta SET version=3 WHERE singleton=1;`)
            })()
        }
        const beforeControl = this.db.prepare('SELECT version FROM room_schema_meta WHERE singleton = 1').get() as { version: number } | undefined
        if (beforeControl?.version === 3) {
            this.db.transaction(() => {
                this.db.exec(`CREATE TABLE room_terminal_control_leases (
                    tab_id TEXT PRIMARY KEY, room_id TEXT NOT NULL, member_id TEXT NOT NULL,
                    control_epoch INTEGER NOT NULL, lease_id TEXT NOT NULL UNIQUE,
                    holder TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('active','needs_confirmation')),
                    expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
                    FOREIGN KEY(room_id) REFERENCES room_rooms(id),
                    FOREIGN KEY(member_id) REFERENCES room_members(id)
                );
                CREATE INDEX idx_room_terminal_control_room ON room_terminal_control_leases(room_id);
                UPDATE room_schema_meta SET version=4 WHERE singleton=1;`)
            })()
        }
        const beforeDeletion = this.db.prepare('SELECT version FROM room_schema_meta WHERE singleton = 1').get() as { version: number } | undefined
        if (beforeDeletion?.version === 4) {
            this.db.transaction(() => {
                this.db.exec(`ALTER TABLE room_rooms ADD COLUMN deleted_at INTEGER;
                    ALTER TABLE room_owned_tabs ADD COLUMN restart_command_id TEXT;
                    ALTER TABLE room_owned_tabs ADD COLUMN restart_previous_state TEXT;
                    CREATE INDEX idx_room_rooms_lifecycle ON room_rooms(namespace, lifecycle_state, updated_at DESC);
                    UPDATE room_schema_meta SET version=5 WHERE singleton=1;`)
            })()
        }
        const beforeImages = this.db.prepare('SELECT version FROM room_schema_meta WHERE singleton = 1').get() as { version: number } | undefined
        if (beforeImages?.version === 5) {
            this.db.transaction(() => {
                this.db.exec(`CREATE TABLE room_images (
                    id TEXT PRIMARY KEY, room_id TEXT NOT NULL, namespace TEXT NOT NULL,
                    owner_user_id INTEGER NOT NULL, mime_type TEXT NOT NULL CHECK(mime_type IN ('image/png','image/jpeg')),
                    width INTEGER NOT NULL, height INTEGER NOT NULL, size INTEGER NOT NULL,
                    sha256 TEXT NOT NULL, original_name TEXT NOT NULL,
                    state TEXT NOT NULL CHECK(state IN ('pending','ready','attached','deleting')),
                    event_id TEXT, created_at INTEGER NOT NULL,
                    FOREIGN KEY(room_id) REFERENCES room_rooms(id), FOREIGN KEY(event_id) REFERENCES room_events(id)
                );
                CREATE INDEX idx_room_images_quota ON room_images(namespace, owner_user_id, room_id, state);
                UPDATE room_schema_meta SET version=6 WHERE singleton=1;`)
            })()
        }
        const v6 = this.db.prepare('SELECT version FROM room_schema_meta WHERE singleton = 1').get() as { version: number } | undefined
        if (v6?.version === 6) this.db.transaction(() => {
            if (!hasColumn('room_codex_questions', 'owner_answerable'))
                this.db.exec('ALTER TABLE room_codex_questions ADD COLUMN owner_answerable INTEGER NOT NULL DEFAULT 0')
            if (!hasColumn('room_codex_questions', 'option_details_json'))
                this.db.exec("ALTER TABLE room_codex_questions ADD COLUMN option_details_json TEXT NOT NULL DEFAULT '[]'")
            this.db.exec(`CREATE TABLE IF NOT EXISTS room_native_prompts (
                request_id TEXT PRIMARY KEY, room_id TEXT NOT NULL, member_id TEXT NOT NULL,
                provider TEXT NOT NULL, kind TEXT NOT NULL, session_id TEXT NOT NULL,
                pane_id TEXT, socket TEXT, control_epoch INTEGER NOT NULL,
                server_generation TEXT, connection_request_id TEXT, thread_id TEXT, turn_id TEXT, item_id TEXT,
                detail_json TEXT NOT NULL, state TEXT NOT NULL, decision TEXT, event_id TEXT NOT NULL,
                expires_at INTEGER NOT NULL, last_poll_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
                FOREIGN KEY(room_id) REFERENCES room_rooms(id), FOREIGN KEY(member_id) REFERENCES room_members(id)
            );
            CREATE INDEX IF NOT EXISTS idx_room_native_prompts_room ON room_native_prompts(room_id, created_at DESC);
            CREATE UNIQUE INDEX IF NOT EXISTS idx_room_native_codex_request ON room_native_prompts(server_generation, thread_id, connection_request_id, turn_id, item_id)
                WHERE provider='codex';
            UPDATE room_schema_meta SET version=7 WHERE singleton=1;`)
        })()
        const v7 = this.db.prepare('SELECT version FROM room_schema_meta WHERE singleton = 1').get() as { version: number } | undefined
        if (v7?.version === 7) this.db.transaction(() => {
            // A deliberate v8-to-v7 rollback retains this table and its audit
            // events. Re-upgrade must preserve the rows, but only if the table
            // and index have the exact schema we originally installed.
            const table = this.db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='room_message_processing'")
                .get() as { sql: string } | undefined
            const index = this.db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name='idx_room_message_processing_room'")
                .get() as { sql: string | null } | undefined
            if (table && normalizedSchemaSql(table.sql) !== normalizedSchemaSql(PROCESSING_TABLE_SQL))
                throw new Error('Existing room processing table does not match the reviewed v8 schema')
            if (index && normalizedSchemaSql(index.sql ?? '') !== normalizedSchemaSql(PROCESSING_INDEX_SQL))
                throw new Error('Existing room processing index does not match the reviewed v8 schema')
            if (table && !index) throw new Error('Existing room processing index is missing')
            if (!table && index) throw new Error('Room processing index exists without its table')
            if (!table) this.db.exec(`${PROCESSING_TABLE_SQL}; ${PROCESSING_INDEX_SQL};`)
            this.db.exec('UPDATE room_schema_meta SET version=8 WHERE singleton=1')
        })()
        const v8 = this.db.prepare('SELECT version FROM room_schema_meta WHERE singleton=1').get() as { version: number } | undefined
        if (v8?.version === 8) this.db.transaction(() => {
            const credentialColumn = this.db.prepare("PRAGMA table_info(room_manager_launch_requests)").all() as Array<{
                name: string; type: string; notnull: number; dflt_value: string | null
            }>
            const existingCredentialColumn = credentialColumn.find(column => column.name === 'credential_id')
            if (existingCredentialColumn && (existingCredentialColumn.type.toUpperCase() !== 'TEXT' ||
                existingCredentialColumn.notnull !== 0 || existingCredentialColumn.dflt_value !== null))
                throw new Error('Existing Manager launch credential column does not match the reviewed v9 schema')
            if (!existingCredentialColumn) this.db.exec('ALTER TABLE room_manager_launch_requests ADD COLUMN credential_id TEXT')
            const tables = [
                ['room_termination_jobs', TERMINATION_JOBS_TABLE_SQL],
                ['room_termination_targets', TERMINATION_TARGETS_TABLE_SQL],
                ['room_termination_anomalies', TERMINATION_ANOMALIES_TABLE_SQL]
            ] as const
            const existing = tables.map(([name, expected]) => {
                const row = this.db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").get(name) as { sql: string } | undefined
                if (row && normalizedSchemaSql(row.sql) !== normalizedSchemaSql(expected))
                    throw new Error(`Existing ${name} does not match the reviewed v9 schema`)
                return Boolean(row)
            })
            if (existing.some(value => value !== existing[0])) throw new Error('Room termination schema is incomplete')
            if (!existing[0]) this.db.exec(`${TERMINATION_JOBS_TABLE_SQL}; ${TERMINATION_TARGETS_TABLE_SQL}; ${TERMINATION_ANOMALIES_TABLE_SQL};`)
            // v3 backfilled existing Managers as owned, but later createRoom
            // accidentally omitted origin and inherited the attached default.
            // Repair only Managers with the exact pre-existing owned-tab record.
            this.db.exec(`UPDATE room_members SET origin='owned'
                WHERE kind='manager' AND origin='attached' AND EXISTS (
                    SELECT 1 FROM room_owned_tabs t WHERE t.member_id=room_members.id
                    AND t.room_id=room_members.room_id
                    AND t.integration_key='agent-room-manager:' || room_members.room_id
                )`)
            this.db.exec('UPDATE room_schema_meta SET version=9 WHERE singleton=1')
        })()
        const v9 = this.db.prepare('SELECT version FROM room_schema_meta WHERE singleton=1').get() as { version: number } | undefined
        if (v9?.version === 9) this.db.transaction(() => {
            const existing = this.db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='room_reach_limit_signals'")
                .get() as { sql: string } | undefined
            if (existing && normalizedSchemaSql(existing.sql) !== normalizedSchemaSql(REACH_LIMIT_SIGNALS_TABLE_SQL))
                throw new Error('Existing Room reach-limit table does not match the reviewed schema')
            if (!existing) this.db.exec(REACH_LIMIT_SIGNALS_TABLE_SQL)
            this.db.exec('UPDATE room_schema_meta SET version=10 WHERE singleton=1')
        })()
        const v10 = this.db.prepare('SELECT version FROM room_schema_meta WHERE singleton=1').get() as { version: number } | undefined
        if (v10?.version === 10) this.db.transaction(() => {
            if (inspectNativeLifecycleSchema(this.db, 11) === 'absent') this.db.exec(NATIVE_LIFECYCLE_SCHEMA_SQL)
            if (!hasColumn('room_members', 'execution_backend')) {
                this.db.exec(`ALTER TABLE room_members ADD COLUMN execution_backend TEXT NOT NULL
                    DEFAULT 'unknown' CHECK(execution_backend IN
                    ('legacy-wt','native-hapi','external-hapi','unknown'))`)
                this.db.exec(`UPDATE room_members SET execution_backend='legacy-wt'
                    WHERE machine_id LIKE 'web-terminal:%' OR EXISTS
                    (SELECT 1 FROM room_owned_tabs t WHERE t.member_id=room_members.id)`)
                this.db.exec(`UPDATE room_members SET execution_backend='external-hapi'
                    WHERE execution_backend='unknown' AND machine_id IS NOT NULL
                    AND machine_id NOT LIKE 'web-terminal:%'`)
            }
            // A Runner machine may own several independent native sessions.
            // Only legacy WT machine IDs identify one exclusive terminal tab.
            this.db.exec(`DROP INDEX idx_room_members_active_machine;
                CREATE UNIQUE INDEX idx_room_members_active_machine ON room_members(machine_id)
                    WHERE execution_backend='legacy-wt' AND machine_id IS NOT NULL AND state!='removed'`)
            this.db.exec('UPDATE room_schema_meta SET version=11 WHERE singleton=1')
        })()
        const v11 = this.db.prepare('SELECT version FROM room_schema_meta WHERE singleton=1').get() as { version: number } | undefined
        if (v11?.version === 11) this.db.transaction(() => {
            if (inspectNativeLifecycleSchema(this.db, 11) !== 'exact')
                throw new Error('Native Room v11 schema differs before Agent archive migration')
            this.db.exec(NATIVE_LIFECYCLE_ARCHIVE_SQL)
            this.db.exec('UPDATE room_schema_meta SET version=12 WHERE singleton=1')
        })()
        const v12 = this.db.prepare('SELECT version FROM room_schema_meta WHERE singleton=1').get() as { version: number } | undefined
        if (v12?.version === 12) this.db.transaction(() => {
            this.db.exec(`${ROOM_PURGE_TABLE_SQL};${ROOM_PURGE_INDEX_SQL};
                UPDATE room_schema_meta SET version=13 WHERE singleton=1;`)
        })()
        const v13 = this.db.prepare('SELECT version FROM room_schema_meta WHERE singleton=1').get() as { version: number }
        if (v13?.version === 13) this.db.transaction(() => {
            this.db.exec(MESSAGE_READS_SQL)
            this.db.exec('UPDATE room_schema_meta SET version=14 WHERE singleton=1')
        })()
        const v14 = this.db.prepare('SELECT version FROM room_schema_meta WHERE singleton=1').get() as { version: number }
        if (v14?.version === 14) this.db.transaction(() => {
            if (inspectNativeLifecycleSchema(this.db, 12) !== 'exact')
                throw new Error('Native lifecycle schema differs before document workflow migration')
            this.db.exec(NATIVE_DOCUMENT_WORKFLOW_SQL)
            this.db.exec('UPDATE room_schema_meta SET version=15 WHERE singleton=1')
        })()
        const v15 = this.db.prepare('SELECT version FROM room_schema_meta WHERE singleton=1').get() as { version: number }
        if (v15?.version === 15) this.db.transaction(() => {
            if (inspectNativeLifecycleSchema(this.db, 15) !== 'exact') throw new Error('Native lifecycle schema differs before Pi migration')
            this.db.exec(NATIVE_PI_SCHEMA_SQL)
            this.db.exec('UPDATE room_schema_meta SET version=16 WHERE singleton=1')
        })()
        const reservationSql = (this.db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='room_native_task_reservations'")
            .get() as { sql?: string } | undefined)?.sql
        if (reservationSql && reservationSql.includes("provider IN ('claude','codex','pi')")) {
            this.db.transaction(() => {
                this.db.exec(NATIVE_AGY_RESERVATION_UPGRADE_SQL)
            })()
        }
        const v16 = this.db.prepare('SELECT version FROM room_schema_meta WHERE singleton=1').get() as {version:number}
        if (v16.version === 16) this.db.transaction(() => {
            if (inspectNativeLifecycleSchema(this.db,16) !== 'exact') throw new Error('Native lifecycle differs before setup migration')
            this.db.exec(NATIVE_LAUNCH_SETUP_SQL)
            this.db.exec('UPDATE room_schema_meta SET version=17 WHERE singleton=1')
        })()
        const v17 = this.db.prepare('SELECT version FROM room_schema_meta WHERE singleton=1').get() as {version:number}
        if (v17.version === 17) this.db.transaction(() => {
            if (inspectNativeLifecycleSchema(this.db,17) !== 'exact') throw new Error('Native lifecycle differs before Manager actions migration')
            this.db.exec(NATIVE_MANAGER_ACTION_SQL)
            this.db.exec('UPDATE room_schema_meta SET version=18 WHERE singleton=1')
        })()
        if (inspectNativeLifecycleSchema(this.db, 18) !== 'exact') throw new Error('Native lifecycle schema differs from v18')
        const readersSchema = this.db.prepare("SELECT sql FROM sqlite_master WHERE name='room_message_readers' AND type='table'").get() as { sql: string } | undefined
        if (!readersSchema || normalizedSchemaSql(readersSchema.sql) !== normalizedSchemaSql(MESSAGE_READS_SQL))
            throw new Error('Room message readers schema differs from v14')
        const currentVersion = this.db.prepare('SELECT version FROM room_schema_meta WHERE singleton = 1').get() as { version: number } | undefined
        if (currentVersion?.version !== ROOM_SCHEMA_VERSION) throw new Error(`Unsupported room schema version ${currentVersion?.version ?? 'missing'}`)
        const purgeSchema = this.db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='room_purge_jobs'")
            .get() as { sql: string } | undefined
        const purgeIndex = this.db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name='idx_room_purge_owner'")
            .get() as { sql: string } | undefined
        if (!purgeSchema || !purgeIndex || normalizedSchemaSql(purgeSchema.sql) !== normalizedSchemaSql(ROOM_PURGE_TABLE_SQL) ||
            normalizedSchemaSql(purgeIndex.sql) !== normalizedSchemaSql(ROOM_PURGE_INDEX_SQL))
            throw new Error('Room purge schema differs from the reviewed v13 schema')
        if (inspectNativeLifecycleSchema(this.db, 16) !== 'exact') throw new Error('Native Room lifecycle schema is missing')
        if (!hasColumn('room_members', 'execution_backend'))
            throw new Error('Native Room execution backend column is missing')
        const machineIndex = this.db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name='idx_room_members_active_machine'")
            .get() as { sql: string } | undefined
        if (!machineIndex || normalizedSchemaSql(machineIndex.sql) !== normalizedSchemaSql(`CREATE UNIQUE INDEX idx_room_members_active_machine ON room_members(machine_id)
                    WHERE execution_backend='legacy-wt' AND machine_id IS NOT NULL AND state!='removed'`))
            throw new Error('Native Room machine identity index differs from the reviewed v11 schema')
        const reachSchema = this.db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='room_reach_limit_signals'")
            .get() as { sql: string } | undefined
        if (!reachSchema || normalizedSchemaSql(reachSchema.sql) !== normalizedSchemaSql(REACH_LIMIT_SIGNALS_TABLE_SQL))
            throw new Error('Room reach-limit schema is missing or differs from the reviewed v10 schema')
        // A hook or App Server request from a previous Hub process must never
        // remain actionable after a restart. The native menu remains the fallback.
        this.db.prepare("UPDATE room_native_prompts SET state='expired',decision=NULL,updated_at=? WHERE state IN ('pending','answered')")
            .run(Date.now())
        this.db.prepare("UPDATE room_native_prompts SET state='expired',updated_at=? WHERE provider='codex' AND state='fallback'")
            .run(Date.now())
        this.db.prepare(`DELETE FROM room_claude_bindings WHERE member_id IN
            (SELECT id FROM room_members WHERE state='removed')`).run()
        this.db.prepare(`UPDATE room_claude_questions SET state='expired', answer=NULL, updated_at=?
            WHERE state IN ('pending','answered') AND member_id IN
            (SELECT id FROM room_members WHERE state='removed')`).run(Date.now())
        this.db.prepare(`DELETE FROM room_codex_bindings WHERE member_id IN
            (SELECT id FROM room_members WHERE state='removed')`).run()
        this.db.prepare(`DELETE FROM room_codex_enrollments WHERE member_id IN
            (SELECT id FROM room_members WHERE state='removed')`).run()
        this.db.prepare("UPDATE room_codex_questions SET state='expired',updated_at=? WHERE state IN ('pending','submitting') AND member_id IN (SELECT id FROM room_members WHERE state='removed')").run(Date.now())
        this.db.prepare("UPDATE room_native_prompts SET state='expired',decision=NULL,updated_at=? WHERE state IN ('pending','answered') AND member_id IN (SELECT id FROM room_members WHERE state='removed')").run(Date.now())
        this.db.prepare("UPDATE room_codex_bindings SET state='offline', server_generation=NULL, state_at=? WHERE server_generation IS NOT NULL").run(Date.now())
    }

    private recoverInterruptedRoomImages(): void {
        for (const image of this.interruptedRoomImages()) {
            try {
                removeRoomImageFile(image)
                this.db.prepare("DELETE FROM room_images WHERE id=? AND state IN ('pending','deleting')").run(image.id)
            } catch (error) {
                // Keep the reservation, including its quota charge, until a later restart can finish cleanup.
                console.error(`Could not recover interrupted Room image ${image.id}:`, error)
            }
        }
        this.cleanupStaleRoomImageDrafts()
    }

    private cleanupStaleRoomImageDrafts(): void {
        const stale = this.db.prepare("SELECT * FROM room_images WHERE state='ready' AND created_at<?")
            .all(Date.now() - IMAGE_DRAFT_TTL_MS) as ImageRow[]
        for (const row of stale) {
            try {
                const image = this.beginDiscardRoomImage(row.namespace, row.room_id, row.owner_user_id, row.id)
                removeRoomImageFile(image)
                this.finishDiscardRoomImage(image.id)
            } catch (error) {
                // A concurrent send may have attached the image; then leave its file intact.
                if (!(error instanceof RoomNotFoundError)) console.error(`Could not expire Room image draft ${row.id}:`, error)
            }
        }
    }

    private recoverInterruptedTerminalControls(): void {
        this.db.prepare("UPDATE room_terminal_control_leases SET state='needs_confirmation', updated_at=? WHERE state='active'")
            .run(Date.now())
    }

    reserveTerminalControl(input: { tabId: string; roomId: string; memberId: string; epoch: number; leaseId: string;
        holder: string; expiresAt: number }): boolean {
        const now = Date.now()
        return this.db.prepare(`INSERT OR IGNORE INTO room_terminal_control_leases
            (tab_id,room_id,member_id,control_epoch,lease_id,holder,state,expires_at,created_at,updated_at)
            SELECT ?,?,?,?,?,?,'active',?,?,? WHERE EXISTS
                (SELECT 1 FROM room_rooms WHERE id=? AND lifecycle_state='active')`).run(input.tabId, input.roomId, input.memberId, input.epoch,
            input.leaseId, input.holder, input.expiresAt, now, now, input.roomId).changes === 1
    }

    terminalControlRecord(tabId: string): { tabId: string; roomId: string; memberId: string; epoch: number;
        leaseId: string; holder: string; state: 'active' | 'needs_confirmation'; expiresAt: number } | null {
        const row = this.db.prepare(`SELECT tab_id tabId,room_id roomId,member_id memberId,control_epoch epoch,
            lease_id leaseId,holder,state,expires_at expiresAt FROM room_terminal_control_leases WHERE tab_id=?`)
            .get(tabId) as { tabId: string; roomId: string; memberId: string; epoch: number; leaseId: string;
                holder: string; state: 'active' | 'needs_confirmation'; expiresAt: number } | undefined
        return row ?? null
    }

    listTerminalControlRecords(roomId: string): Array<{ tabId: string; roomId: string; memberId: string;
        epoch: number; leaseId: string; holder: string; state: 'active' | 'needs_confirmation'; expiresAt: number }> {
        return this.db.prepare(`SELECT tab_id tabId,room_id roomId,member_id memberId,control_epoch epoch,
            lease_id leaseId,holder,state,expires_at expiresAt FROM room_terminal_control_leases WHERE room_id=? ORDER BY updated_at`)
            .all(roomId) as Array<{ tabId: string; roomId: string; memberId: string;
                epoch: number; leaseId: string; holder: string; state: 'active' | 'needs_confirmation'; expiresAt: number }>
    }

    markTerminalControlNeedsConfirmation(tabId: string, leaseId: string): boolean {
        return this.db.prepare(`UPDATE room_terminal_control_leases SET state='needs_confirmation',updated_at=?
            WHERE tab_id=? AND lease_id=? AND state='active'`).run(Date.now(), tabId, leaseId).changes === 1
    }

    renewTerminalControl(tabId: string, leaseId: string, expiresAt: number): boolean {
        return this.db.prepare(`UPDATE room_terminal_control_leases SET expires_at=?,updated_at=?
            WHERE tab_id=? AND lease_id=? AND state='active'`).run(expiresAt, Date.now(), tabId, leaseId).changes === 1
    }

    clearTerminalControl(tabId: string, leaseId: string): boolean {
        return this.db.prepare('DELETE FROM room_terminal_control_leases WHERE tab_id=? AND lease_id=?')
            .run(tabId, leaseId).changes === 1
    }

    private requireRoom(namespace: string, roomId: string): RoomRow {
        const row = this.db.prepare('SELECT * FROM room_rooms WHERE id = ? AND namespace = ?').get(roomId, namespace) as RoomRow | undefined
        if (!row) throw new RoomNotFoundError('Room not found')
        return row
    }

    private requireActiveRoom(namespace: string, roomId: string): RoomRow {
        const room = this.requireRoom(namespace, roomId)
        if (room.lifecycle_state !== 'active') throw new RoomConflictError('Room is being deleted', mapRoom(room))
        return room
    }

    isActiveRoom(namespace: string, roomId: string): boolean {
        return Boolean(this.db.prepare("SELECT 1 FROM room_rooms WHERE namespace=? AND id=? AND lifecycle_state='active'").get(namespace, roomId))
    }

    terminationCandidates(namespace: string, roomId: string, userId: number): Array<{
        memberId: string; kind: 'manager' | 'worker'; integrationKey: string; tabId: string | null;
        generation: number; controlEpoch: number; cleanupState: string; displayName: string }> {
        const room = this.requireRoom(namespace, roomId)
        if (room.owner_user_id !== userId) throw new RoomAuthorizationError('Only the room owner can inspect termination')
        if (room.lifecycle_state !== 'active' && room.lifecycle_state !== 'deleted') throw new RoomConflictError('Room termination has already started')
        // A missing owned-tab record is uncertainty, not evidence that a
        // Room-created Agent never existed. In particular, older Manager rows
        // may have an incorrect member origin; only an exact owned key proves
        // that the corresponding tab belongs to this Room.
        const unproven = this.db.prepare(`SELECT m.id FROM room_members m
            LEFT JOIN room_owned_tabs t ON t.member_id=m.id AND t.room_id=m.room_id
            WHERE m.room_id=? AND m.state!='removed' AND (m.kind='manager' OR m.origin='owned')
            AND (t.member_id IS NULL OR t.integration_key != CASE WHEN m.kind='manager'
                THEN 'agent-room-manager:' || m.room_id
                ELSE 'agent-room-worker:' || m.room_id || ':' || m.id END)
            LIMIT 1`).get(roomId)
        if (unproven) throw new RoomConflictError('Room-created Agent ownership is incomplete; inspect its terminal before deleting')
        return this.db.prepare(`SELECT t.member_id memberId,m.kind kind,t.integration_key integrationKey,
            t.tab_id tabId,t.generation generation,m.control_epoch controlEpoch,
            t.cleanup_state cleanupState,m.display_name displayName
            FROM room_owned_tabs t JOIN room_members m ON m.id=t.member_id
            WHERE t.room_id=? AND m.origin='owned' AND m.state!='removed'
            ORDER BY m.kind DESC,m.created_at,m.id`).all(roomId) as ReturnType<RoomStore['terminationCandidates']>
    }

    getTerminationJob(namespace: string, roomId: string, userId: number): RoomTerminationJob | null {
        const room = this.requireRoom(namespace, roomId)
        if (room.owner_user_id !== userId) throw new RoomAuthorizationError('Only the room owner can inspect termination')
        const job = this.db.prepare('SELECT * FROM room_termination_jobs WHERE room_id=?').get(roomId) as {
            command_id: string; state: RoomTerminationJob['state']; error_code: string | null } | undefined
        if (!job) return null
        const targets = this.db.prepare('SELECT * FROM room_termination_targets WHERE room_id=? ORDER BY member_id')
            .all(roomId) as Array<{ member_id: string; target_json: string; state: RoomTerminationTargetState;
                error_code: string | null; error_details_json: string | null }>
        return { roomId, commandId: job.command_id, state: job.state, errorCode: job.error_code,
            targets: targets.map(row => ({ memberId: row.member_id, target: parseJson<RoomTerminationTarget>(row.target_json),
                state: row.state, errorCode: row.error_code,
                errorDetails: row.error_details_json ? parseJson<Record<string, unknown>>(row.error_details_json) : null })),
            anomalies: this.listTerminationAnomalies(namespace, roomId, userId) }
    }

    listTerminationAnomalies(namespace: string, roomId: string, userId: number): RoomTerminationAnomaly[] {
        const room = this.requireRoom(namespace, roomId)
        if (room.owner_user_id !== userId) throw new RoomAuthorizationError('Only the room owner can inspect termination')
        return (this.db.prepare(`SELECT integration_key integrationKey,tab_id tabId,tmux_session tmuxSession,
            instance_id instanceId,source,state FROM room_termination_anomalies WHERE room_id=? ORDER BY integration_key`)
            .all(roomId) as RoomTerminationAnomaly[])
    }

    /** Record an out-of-band WT tab or a rejected late binding; never infer ownership from its key. */
    recordTerminationAnomaly(namespace: string, roomId: string, input: RoomTerminationAnomaly): RoomEvent | null {
        return this.db.transaction(() => {
            const room = this.requireRoom(namespace, roomId)
            if (input.integrationKey !== `agent-room-manager:${roomId}` &&
                !input.integrationKey.startsWith(`agent-room-worker:${roomId}:`))
                throw new RoomValidationError('Terminal key is outside this Room')
            const prior = this.db.prepare('SELECT * FROM room_termination_anomalies WHERE room_id=? AND integration_key=?')
                .get(roomId, input.integrationKey) as { tab_id: string | null; tmux_session: string | null;
                    instance_id: string | null; state: string } | undefined
            if (prior?.tab_id === input.tabId && prior.tmux_session === input.tmuxSession &&
                prior.instance_id === input.instanceId &&
                (prior.state === 'blocked' || input.source === 'wt-inventory')) return null
            if (room.lifecycle_state === 'closed') {
                // A response arriving after the final inventory invalidates the
                // closure claim. Reopen review without touching that terminal.
                this.db.prepare("UPDATE room_rooms SET lifecycle_state='deleting',updated_at=? WHERE id=? AND lifecycle_state='closed'")
                    .run(Date.now(), roomId)
                this.db.prepare("UPDATE room_termination_jobs SET state='blocked',updated_at=? WHERE room_id=? AND state='complete'")
                    .run(Date.now(), roomId)
            }
            const now = Date.now()
            this.db.prepare(`INSERT INTO room_termination_anomalies
                (room_id,integration_key,tab_id,tmux_session,instance_id,source,state,updated_at)
                VALUES (?,?,?,?,?,?,'blocked',?) ON CONFLICT(room_id,integration_key) DO UPDATE SET
                tab_id=excluded.tab_id,tmux_session=excluded.tmux_session,instance_id=excluded.instance_id,
                source=excluded.source,state='blocked',updated_at=excluded.updated_at`)
                .run(roomId, input.integrationKey, input.tabId, input.tmuxSession, input.instanceId, input.source, now)
            this.refreshTerminationJobState(roomId, now)
            return this.insertEvent(roomId, null, { id: 'system:termination', kind: 'system', displayName: 'Room cleanup' },
                'room_termination_updated', { state: 'anomaly-blocked', integrationKey: input.integrationKey,
                    tabId: input.tabId, processStopped: false })
        })()
    }

    acceptUnconfirmedAnomaly(namespace: string, roomId: string, integrationKey: string, userId: number,
        commandId: string, confirmation: string): RoomEvent {
        return this.db.transaction(() => {
            const room = this.requireRoom(namespace, roomId)
            if (room.owner_user_id !== userId) throw new RoomAuthorizationError('Only the Room owner can accept uncertainty')
            const prior = this.db.prepare('SELECT * FROM room_events WHERE room_id=? AND command_id=?').get(roomId, commandId) as EventRow | undefined
            if (prior) {
                const payload = parseJson<Record<string, unknown>>(prior.payload_json)
                if (prior.kind !== 'room_termination_updated' || payload.integrationKey !== integrationKey ||
                    payload.state !== 'anomaly-unresolved-by-owner') throw new RoomConflictError('Command ID was used for another action')
                return mapEvent(prior)
            }
            if (room.lifecycle_state !== 'deleting' || confirmation !== 'ACCEPT UNCONFIRMED CLEANUP')
                throw new RoomConflictError('Explicit owner confirmation is required while deleting')
            const changed = this.db.prepare(`UPDATE room_termination_anomalies SET state='unresolved-by-owner',updated_at=?
                WHERE room_id=? AND integration_key=? AND state='blocked'`).run(Date.now(), roomId, integrationKey)
            if (changed.changes !== 1) throw new RoomConflictError('Anomaly is not awaiting owner review')
            this.refreshTerminationJobState(roomId, Date.now())
            return this.insertEvent(roomId, commandId, humanActor(userId), 'room_termination_updated',
                { state: 'anomaly-unresolved-by-owner', integrationKey, processStopped: false })
        })()
    }

    listTerminatingRooms(): Array<{ namespace: string; roomId: string; ownerUserId: number }> {
        return this.db.prepare(`SELECT namespace,id roomId,owner_user_id ownerUserId FROM room_rooms
            WHERE lifecycle_state='deleting' ORDER BY updated_at`).all() as Array<{ namespace: string; roomId: string; ownerUserId: number }>
    }

    markTerminationInventoryUnavailable(namespace: string, roomId: string): RoomEvent {
        return this.db.transaction(() => {
            const room = this.requireRoom(namespace, roomId)
            if (room.lifecycle_state !== 'deleting') throw new RoomConflictError('Room is not deleting')
            this.db.prepare("UPDATE room_termination_jobs SET state='blocked',error_code='inventory-unavailable',updated_at=? WHERE room_id=?")
                .run(Date.now(), roomId)
            return this.insertEvent(roomId, null, { id: 'system:termination', kind: 'system', displayName: 'Room cleanup' },
                'room_termination_updated', { state: 'blocked', errorCode: 'inventory-unavailable', processStopped: false })
        })()
    }

    clearTerminationInventoryError(namespace: string, roomId: string): void {
        const room = this.requireRoom(namespace, roomId)
        if (room.lifecycle_state !== 'deleting') return
        this.db.prepare("UPDATE room_termination_jobs SET error_code=NULL,updated_at=? WHERE room_id=?")
            .run(Date.now(), roomId)
        this.refreshTerminationJobState(roomId, Date.now())
    }

    setTerminationTargetState(namespace: string, roomId: string, memberId: string,
        state: RoomTerminationTargetState, errorCode: string | null = null,
        errorDetails: Record<string, unknown> | null = null): RoomEvent {
        return this.db.transaction(() => {
            const room = this.requireRoom(namespace, roomId)
            if (room.lifecycle_state !== 'deleting') throw new RoomConflictError('Room is not deleting')
            const target = this.db.prepare('SELECT state FROM room_termination_targets WHERE room_id=? AND member_id=?')
                .get(roomId, memberId) as { state: RoomTerminationTargetState } | undefined
            if (!target) throw new RoomNotFoundError('Termination target not found')
            if (target.state === 'stopped' || target.state === 'unresolved-by-owner') throw new RoomConflictError('Target is already settled')
            const now = Date.now()
            this.db.prepare('UPDATE room_termination_targets SET state=?,error_code=?,error_details_json=?,updated_at=? WHERE room_id=? AND member_id=?')
                .run(state, errorCode, errorDetails ? json(errorDetails) : null, now, roomId, memberId)
            if (state === 'stopped') {
                this.db.prepare("UPDATE room_owned_tabs SET cleanup_state='deleted',updated_at=? WHERE room_id=? AND member_id=?")
                    .run(now, roomId, memberId)
                this.db.prepare("UPDATE room_members SET state='removed',machine_id=NULL,updated_at=? WHERE room_id=? AND id=?")
                    .run(now, roomId, memberId)
            }
            this.refreshTerminationJobState(roomId, now)
            const event = this.insertEvent(roomId, null, { id: 'system:termination', kind: 'system', displayName: 'Room cleanup' },
                'room_termination_updated', { memberId, state, errorCode, errorDetails })
            return event
        })()
    }

    acceptUnconfirmedTermination(namespace: string, roomId: string, memberId: string, userId: number,
        commandId: string, confirmation: string): RoomEvent {
        return this.db.transaction(() => {
            const room = this.requireRoom(namespace, roomId)
            if (room.owner_user_id !== userId) throw new RoomAuthorizationError('Only the Room owner can accept an unconfirmed cleanup')
            const prior = this.db.prepare('SELECT * FROM room_events WHERE room_id=? AND command_id=?').get(roomId, commandId) as EventRow | undefined
            if (prior) {
                const payload = parseJson<Record<string, unknown>>(prior.payload_json)
                if (prior.kind !== 'room_termination_updated' || payload.memberId !== memberId ||
                    payload.state !== 'unresolved-by-owner') {
                    throw new RoomConflictError('Command ID was used for another action')
                }
                return mapEvent(prior)
            }
            if (room.lifecycle_state !== 'deleting' || confirmation !== 'ACCEPT UNCONFIRMED CLEANUP') {
                throw new RoomConflictError('Confirm the unresolved cleanup while this Room is deleting')
            }
            const row = this.db.prepare('SELECT state,error_code,error_details_json FROM room_termination_targets WHERE room_id=? AND member_id=?')
                .get(roomId, memberId) as { state: RoomTerminationTargetState; error_code: string | null;
                    error_details_json: string | null } | undefined
            if (!row || (row.state !== 'blocked' && row.state !== 'reconfirmation-required')) {
                throw new RoomConflictError('Target is not awaiting owner review')
            }
            const now = Date.now()
            this.db.prepare("UPDATE room_termination_targets SET state='unresolved-by-owner',updated_at=? WHERE room_id=? AND member_id=?")
                .run(now, roomId, memberId)
            this.refreshTerminationJobState(roomId, now)
            const event = this.insertEvent(roomId, commandId, humanActor(userId), 'room_termination_updated',
                { memberId, state: 'unresolved-by-owner', priorErrorCode: row.error_code,
                    priorErrorDetails: row.error_details_json ? parseJson<Record<string, unknown>>(row.error_details_json) : null,
                    processStopped: false })
            return event
        })()
    }

    replayedTerminationReconfirmation(namespace: string, roomId: string, memberId: string,
        userId: number, commandId: string, freshDigest: string): boolean {
        const room = this.requireRoom(namespace, roomId)
        if (room.owner_user_id !== userId) throw new RoomAuthorizationError('Only the Room owner can reconfirm termination')
        const prior = this.db.prepare('SELECT * FROM room_events WHERE room_id=? AND command_id=?')
            .get(roomId, commandId) as EventRow | undefined
        if (!prior) return false
        const payload = parseJson<Record<string, unknown>>(prior.payload_json)
        if (prior.kind !== 'room_termination_updated' || payload.memberId !== memberId ||
            payload.state !== 'reconfirmed' || payload.freshDigest !== freshDigest) {
            throw new RoomConflictError('Command ID was used for another action')
        }
        return true
    }

    reconfirmTerminationTarget(namespace: string, roomId: string, memberId: string, userId: number,
        commandId: string, confirmation: string, fresh: RoomTerminationTarget): RoomEvent {
        return this.db.transaction(() => {
            const room = this.requireRoom(namespace, roomId)
            if (room.owner_user_id !== userId) throw new RoomAuthorizationError('Only the Room owner can reconfirm termination')
            const prior = this.db.prepare('SELECT * FROM room_events WHERE room_id=? AND command_id=?').get(roomId, commandId) as EventRow | undefined
            if (prior) {
                const payload = parseJson<Record<string, unknown>>(prior.payload_json)
                if (prior.kind !== 'room_termination_updated' || payload.memberId !== memberId ||
                    payload.state !== 'reconfirmed' || payload.freshDigest !== terminationTargetDigest([fresh]))
                    throw new RoomConflictError('Command ID was used for another action')
                return mapEvent(prior)
            }
            if (room.lifecycle_state !== 'deleting' || confirmation !== 'RECONFIRM STOP ROOM AGENT')
                throw new RoomConflictError('Explicit owner reconfirmation is required')
            const row = this.db.prepare('SELECT target_json,state FROM room_termination_targets WHERE room_id=? AND member_id=?')
                .get(roomId, memberId) as { target_json: string; state: RoomTerminationTargetState } | undefined
            if (!row || row.state !== 'reconfirmation-required') throw new RoomConflictError('Target is not awaiting reconfirmation')
            const former = parseJson<RoomTerminationTarget>(row.target_json)
            for (const field of ['kind','room_id','member_id','integration_key','generation','control_epoch','instance_id','state',
                'tab_id','tmux_session','session_id','session_created','pane_id','pane_pid'] as const) {
                if (former[field] !== fresh[field]) throw new RoomConflictError('tmux ownership identity changed; cannot reconfirm')
            }
            const now = Date.now()
            this.db.prepare("UPDATE room_termination_targets SET target_json=?,state='pending',error_code=NULL,error_details_json=NULL,updated_at=? WHERE room_id=? AND member_id=?")
                .run(json(fresh), now, roomId, memberId)
            this.refreshTerminationJobState(roomId, now)
            return this.insertEvent(roomId, commandId, humanActor(userId), 'room_termination_updated',
                { memberId, state: 'reconfirmed', priorForegroundPid: former.foreground_pid ?? null,
                    newForegroundPid: fresh.foreground_pid ?? null,
                    freshDigest: terminationTargetDigest([fresh]), processStopped: false })
        })()
    }

    private refreshTerminationJobState(roomId: string, now: number): void {
        const held = this.db.prepare(`SELECT 1 FROM room_termination_targets WHERE room_id=? AND state IN ('blocked','reconfirmation-required')
            UNION SELECT 1 FROM room_termination_anomalies WHERE room_id=? AND state='blocked' LIMIT 1`)
            .get(roomId, roomId)
        this.db.prepare("UPDATE room_termination_jobs SET state=?,updated_at=? WHERE room_id=? AND state!='complete'")
            .run(held ? 'blocked' : 'running', now, roomId)
    }

    /** Call only after a fresh authenticated WT inventory was checked. */
    finalizeTerminationAfterInventory(namespace: string, roomId: string, userId: number): RoomEvent | null {
        return this.db.transaction(() => {
            const room = this.requireRoom(namespace, roomId)
            if (room.owner_user_id !== userId) throw new RoomAuthorizationError('Only the owner can close a Room')
            if (room.lifecycle_state !== 'deleting') return null
            return this.finishRoomTerminationIfSettled(roomId)
        })()
    }

    private finishRoomTerminationIfSettled(roomId: string): RoomEvent | null {
        if (this.db.prepare("SELECT 1 FROM room_termination_targets WHERE room_id=? AND state NOT IN ('stopped','unresolved-by-owner') LIMIT 1")
            .get(roomId)) return null
        if (this.db.prepare("SELECT 1 FROM room_termination_anomalies WHERE room_id=? AND state='blocked' LIMIT 1")
            .get(roomId)) return null
        const unresolved = (this.db.prepare("SELECT COUNT(*) count FROM room_termination_targets WHERE room_id=? AND state='unresolved-by-owner'")
            .get(roomId) as { count: number }).count +
            (this.db.prepare("SELECT COUNT(*) count FROM room_termination_anomalies WHERE room_id=? AND state='unresolved-by-owner'")
                .get(roomId) as { count: number }).count
        const now = Date.now()
        this.db.prepare("UPDATE room_rooms SET lifecycle_state='closed',updated_at=? WHERE id=? AND lifecycle_state='deleting'")
            .run(now, roomId)
        this.db.prepare("UPDATE room_termination_jobs SET state='complete',updated_at=? WHERE room_id=?").run(now, roomId)
        return this.insertEvent(roomId, null, { id: 'system:termination', kind: 'system', displayName: 'Room cleanup' },
            'room_termination_completed', { unresolvedTargets: unresolved, allProcessesConfirmedStopped: unresolved === 0 })
    }

    reserveRoomTermination(namespace: string, roomId: string, userId: number, input: RoomTerminateRequest,
        targets: RoomTerminationTarget[]): { job: RoomTerminationJob; event: RoomEvent; inserted: boolean; affectedTabs: string[] } {
        return this.db.transaction(() => {
            const room = this.requireRoom(namespace, roomId)
            if (room.owner_user_id !== userId) throw new RoomAuthorizationError('Only the room owner can terminate a Room')
            const requestHash = createHash('sha256').update(json(input)).digest('hex')
            const prior = this.db.prepare('SELECT request_hash FROM room_termination_jobs WHERE room_id=? AND command_id=?')
                .get(roomId, input.commandId) as { request_hash: string } | undefined
            if (prior) {
                if (prior.request_hash !== requestHash) throw new RoomConflictError('Command ID was reused with different termination input')
                const job = this.getTerminationJob(namespace, roomId, userId)!
                const event = this.db.prepare("SELECT * FROM room_events WHERE room_id=? AND kind='room_termination_requested' ORDER BY seq LIMIT 1")
                    .get(roomId) as EventRow
                return { job, event: mapEvent(event), inserted: false, affectedTabs: [] }
            }
            if (room.lifecycle_state !== 'active' && room.lifecycle_state !== 'deleted') throw new RoomConflictError('Room is already closing')
            if (input.confirmation !== room.name || input.stopConfirmation !== 'STOP ROOM AGENTS') {
                throw new RoomValidationError('Confirm the exact Room name and STOP ROOM AGENTS')
            }
            if (input.expectedRosterVersion !== room.roster_version || input.expectedDecisionGeneration !== room.decision_generation) {
                throw new RoomConflictError('Room membership or decision changed; refresh termination impact')
            }
            const owned = this.terminationCandidates(namespace, roomId, userId)
            if (owned.length !== targets.length || terminationTargetDigest(targets) !== input.targetDigest) {
                throw new RoomConflictError('Room-owned target set changed; refresh termination impact')
            }
            if (this.db.prepare("SELECT 1 FROM room_owned_tabs WHERE room_id=? AND cleanup_state IN ('provisioning','restarting','deleting') LIMIT 1").get(roomId) ||
                this.db.prepare("SELECT 1 FROM room_manager_launch_requests WHERE room_id=? AND state IN ('reserved','unknown') LIMIT 1").get(roomId)) {
                throw new RoomConflictError('An owned Agent operation is unresolved')
            }
            if (this.db.prepare('SELECT 1 FROM room_terminal_control_leases WHERE room_id=? LIMIT 1').get(roomId)) {
                throw new RoomConflictError('Release all terminal control leases before terminating the Room')
            }
            for (let i = 0; i < owned.length; i++) {
                const row = owned[i]!, target = targets.find(item => item.member_id === row.memberId)
                if (!target || target.kind !== row.kind || target.room_id !== roomId ||
                    target.integration_key !== row.integrationKey || target.tab_id !== row.tabId ||
                    target.generation !== row.generation || target.control_epoch !== row.controlEpoch) {
                    throw new RoomConflictError('Room-owned identity changed; refresh termination impact')
                }
            }
            const frozen = room.lifecycle_state === 'active'
                ? this.deleteRoom(namespace, roomId, userId, { commandId: input.commandId, confirmation: input.confirmation })
                : null
            const now = Date.now()
            this.db.prepare("UPDATE room_rooms SET lifecycle_state='deleting',updated_at=?,decision_generation=decision_generation+1 WHERE id=? AND lifecycle_state='deleted'")
                .run(now, roomId)
            this.db.prepare('UPDATE room_worker_credentials SET revoked_at=? WHERE room_id=? AND revoked_at IS NULL').run(now, roomId)
            this.db.prepare("UPDATE room_members SET automation_held=1,control_epoch=control_epoch+1,updated_at=? WHERE room_id=?")
                .run(now, roomId)
            this.db.prepare(`INSERT INTO room_termination_jobs
                (room_id,command_id,request_hash,owner_user_id,expected_roster_version,
                 expected_decision_generation,target_digest,state,created_at,updated_at)
                VALUES (?,?,?,?,?,?,?,'pending',?,?)`).run(roomId, input.commandId, requestHash, userId,
                    input.expectedRosterVersion, input.expectedDecisionGeneration, input.targetDigest, now, now)
            for (const target of targets) {
                this.db.prepare(`INSERT INTO room_termination_targets
                    (room_id,member_id,target_json,state,updated_at) VALUES (?,?,?,'pending',?)`)
                    .run(roomId, target.member_id, json(target), now)
            }
            const event = this.insertEvent(roomId, null, humanActor(userId), 'room_termination_requested',
                { targetMemberIds: targets.map(target => target.member_id), terminalsStopped: false,
                    externalAgentsPreserved: true }, [], { causeEventId: frozen?.event.id })
            return { job: this.getTerminationJob(namespace, roomId, userId)!, event, inserted: true,
                affectedTabs: frozen?.affectedTabs ?? [] }
        })()
    }

    private hasConfirmedArchiveStop(member:RoomMember):boolean {
        return member.state==='offline' && Boolean(this.db.prepare(`SELECT 1 FROM room_native_member_operations o
            WHERE o.room_id=? AND o.member_id=? AND o.state='stopped' AND o.expected_epoch=?
                AND json_extract(o.request_json,'$.hapiSessionId')=?
                AND NOT EXISTS (SELECT 1 FROM room_native_task_reservations r WHERE r.room_id=o.room_id
                    AND r.member_id=o.member_id AND r.state IN ('reserved','starting','active','unknown_attempt','cancel_requested','settling','blocked')) LIMIT 1`)
            .get(member.roomId,member.id,member.controlEpoch-1,member.sessionId));
    }

    /** Atomically hold every target before the first external native stop. */
    reserveRoomArchiveStops(namespace:string,roomId:string,userId:number,input:{commandId:string;confirmation:string}) {
        return this.db.transaction(()=>{
            const room=this.requireRoom(namespace,roomId);
            if(room.owner_user_id!==userId)throw new RoomAuthorizationError('Room owner required');
            const prior=this.db.prepare('SELECT kind FROM room_events WHERE room_id=? AND command_id=?').get(roomId,input.commandId) as {kind:string}|undefined;
            if(prior){if(prior.kind!=='room_deleted')throw new RoomConflictError('Command ID already used');if(room.lifecycle_state!=='deleted')throw new RoomConflictError('Room was restored; confirm a new archive');return []}
            if(room.lifecycle_state!=='active')throw new RoomConflictError('Room is not active');
            if(input.confirmation!==room.name)throw new RoomValidationError('Room name changed; confirm again');
            const members=this.getSnapshot(namespace,roomId).members;
            if(members.some(member=>member.sessionId&&member.executionBackend!=='native-hapi'&&member.state!=='offline'))
                throw new RoomConflictError('An external Agent cannot be paused here; detach it before archiving');
            return members.filter(member=>member.executionBackend==='native-hapi'&&!this.hasConfirmedArchiveStop(member)).map(member=>{
                const digest=createHash('sha256').update(`archive:${input.commandId}:${member.id}`).digest('hex');
                const commandId=`${digest.slice(0,8)}-${digest.slice(8,12)}-4${digest.slice(13,16)}-a${digest.slice(17,20)}-${digest.slice(20,32)}`;
                const stop=this.native.reserveMemberStop(namespace,roomId,userId,member.id,{commandId,expectedControlEpoch:member.controlEpoch,action:'stop',allowCompletedOfflineReceipt:true});
                if(stop.action!=='stop')throw new RoomConflictError(`${member.displayName} has another unfinished operation; inspect it first`);
                return {...stop,memberId:member.id,displayName:member.displayName};
            });
        })();
    }

    finishRoomArchive(namespace:string,roomId:string,userId:number,input:{commandId:string;confirmation:string}) {
        return this.db.transaction(()=>{
            const snapshot=this.getSnapshot(namespace,roomId);
            if(snapshot.room.lifecycleState==='active'&&snapshot.members.some(member=>
                member.executionBackend==='native-hapi'&&!this.hasConfirmedArchiveStop(member)))
                throw new RoomConflictError('An Agent is still running or changed; check archive again');
            return this.deleteRoom(namespace,roomId,userId,{...input,nativeAgentsStopped:true});
        })();
    }

    /** Soft deletion changes Room routing, never terminal or member ownership. */
    deleteRoom(namespace: string, roomId: string, userId: number, input: { commandId: string; confirmation: string; nativeAgentsStopped?: boolean }):
        { snapshot: RoomSnapshot; event: RoomEvent; inserted: boolean; affectedTabs: string[] } {
        return this.db.transaction(() => {
            const room = this.requireRoom(namespace, roomId)
            if (room.owner_user_id !== userId) throw new RoomAuthorizationError('Only the room owner can delete this room')
            const prior = this.db.prepare('SELECT * FROM room_events WHERE room_id=? AND command_id=?')
                .get(roomId, input.commandId) as EventRow | undefined
            if (prior) {
                if (prior.kind !== 'room_deleted') throw new RoomConflictError('Command ID was already used for another room action')
                return { snapshot: this.getSnapshot(namespace, roomId), event: mapEvent(prior), inserted: false, affectedTabs: [] }
            }
            if (room.lifecycle_state !== 'active') throw new RoomConflictError('Room is already deleted', mapRoom(room))
            if (input.confirmation !== room.name) throw new RoomValidationError('Type the exact room name to delete')
            if (this.db.prepare("SELECT 1 FROM room_owned_tabs WHERE room_id=? AND cleanup_state IN ('provisioning','restarting','deleting') LIMIT 1").get(roomId)) {
                throw new RoomConflictError('An owned terminal operation is unfinished; resolve it before archiving')
            }
            if (this.db.prepare("SELECT 1 FROM room_manager_launch_requests WHERE room_id=? AND state IN ('reserved','unknown') LIMIT 1").get(roomId)) {
                throw new RoomConflictError('Manager launch outcome is unresolved; inspect its terminal before archiving')
            }
            const now = Date.now()
            const counts = this.db.prepare(`SELECT
                SUM(CASE WHEN origin='owned' THEN 1 ELSE 0 END) owned,
                SUM(CASE WHEN origin='attached' THEN 1 ELSE 0 END) attached
                FROM room_members WHERE room_id=? AND state!='removed'`).get(roomId) as { owned: number | null; attached: number | null }
            const affectedTabs = (this.db.prepare('SELECT tab_id FROM room_terminal_control_leases WHERE room_id=?').all(roomId) as Array<{ tab_id: string }>).map(row => row.tab_id)
            const outstanding = this.db.prepare("SELECT * FROM room_deliveries WHERE room_id=? AND state IN ('pending','sending') ORDER BY created_at,id")
                .all(roomId) as DeliveryRow[]
            this.db.prepare("UPDATE room_deliveries SET state='canceled',last_error='Room deleted before dispatch',next_attempt_at=NULL,updated_at=? WHERE room_id=? AND state='pending'")
                .run(now, roomId)
            this.db.prepare("UPDATE room_deliveries SET state='unknown',uncertainty_reason='Room deleted while delivery was in flight',next_attempt_at=NULL,updated_at=? WHERE room_id=? AND state='sending'")
                .run(now, roomId)
            for (const delivery of outstanding) {
                const state = delivery.state === 'pending' ? 'canceled' : 'unknown'
                this.insertEvent(roomId, null, { id: 'system:delivery', kind: 'system', displayName: 'Delivery' },
                    'delivery_updated', { deliveryId: delivery.id, state,
                        reason: state === 'unknown' ? 'Room archived while native acceptance was unresolved' : 'Room archived before dispatch' },
                    [delivery.member_id], { causeEventId: delivery.event_id })
            }
            this.db.prepare("UPDATE room_claude_questions SET state='expired',answer=NULL,updated_at=? WHERE room_id=? AND state IN ('pending','answered')")
                .run(now, roomId)
            this.db.prepare("UPDATE room_native_prompts SET state='expired',decision='archived',updated_at=? WHERE room_id=? AND state IN ('pending','answered','fallback')")
                .run(now, roomId)
            this.db.prepare("UPDATE room_codex_questions SET state=CASE WHEN state='submitting' THEN 'unknown' ELSE 'expired' END,updated_at=? WHERE room_id=? AND state IN ('pending','human_only','submitting')")
                .run(now, roomId)
            this.db.prepare('UPDATE room_codex_enrollments SET expires_at=?,consumed_at=? WHERE room_id=? AND consumed_at IS NULL')
                .run(now, now, roomId)
            this.db.prepare("UPDATE room_codex_bindings SET state='offline',server_generation=NULL,state_at=?,updated_at=? WHERE room_id=?")
                .run(now, now, roomId)
            this.db.prepare("UPDATE room_claude_bindings SET waiter_id=NULL,waiter_expires_at=NULL,waiter_heartbeat_at=NULL,wake_event_id=NULL,wake_ack_at=NULL,updated_at=? WHERE room_id=?")
                .run(now, roomId)
            this.db.prepare("UPDATE room_terminal_control_leases SET state='needs_confirmation',updated_at=? WHERE room_id=? AND state='active'")
                .run(now, roomId)
            this.db.prepare("UPDATE room_rooms SET lifecycle_state='deleted',deleted_at=?,updated_at=?,decision_generation=decision_generation+1 WHERE id=? AND lifecycle_state='active'")
                .run(now, now, roomId)
            const event = this.insertEvent(roomId, input.commandId, humanActor(userId), 'room_deleted',
                { ownedMembersPreserved: counts.owned ?? 0, attachedMembersPreserved: counts.attached ?? 0,
                    pendingDeliveriesCanceled: true, inFlightDeliveriesMarkedUnknown: true, terminalsStopped: false, ...(input.nativeAgentsStopped?{nativeAgentsStopped:true}:{}) })
            return { snapshot: this.getSnapshot(namespace, roomId), event, inserted: true, affectedTabs }
        })()
    }

    restoreRoom(namespace: string, roomId: string, userId: number, commandId: string):
        { snapshot: RoomSnapshot; event: RoomEvent; inserted: boolean } {
        return this.db.transaction(() => {
            const room = this.requireRoom(namespace, roomId)
            if (room.owner_user_id !== userId) throw new RoomAuthorizationError('Only the room owner can restore this room')
            const prior = this.db.prepare('SELECT * FROM room_events WHERE room_id=? AND command_id=?')
                .get(roomId, commandId) as EventRow | undefined
            if (prior) {
                if (prior.kind !== 'room_restored') throw new RoomConflictError('Command ID was already used for another room action')
                return { snapshot: this.getSnapshot(namespace, roomId), event: mapEvent(prior), inserted: false }
            }
            if (room.lifecycle_state !== 'deleted') throw new RoomConflictError('Room is already active', mapRoom(room))
            const now = Date.now()
            this.db.prepare("UPDATE room_rooms SET lifecycle_state='active',deleted_at=NULL,updated_at=? WHERE id=? AND lifecycle_state='deleted'")
                .run(now, roomId)
            const event = this.insertEvent(roomId, commandId, humanActor(userId), 'room_restored',
                { deliveriesReplayed: false, terminalControlsRequireConfirmation: true })
            return { snapshot: this.getSnapshot(namespace, roomId), event, inserted: true }
        })()
    }

    renameRoom(namespace: string, roomId: string, userId: number, input: { commandId: string; name: string }):
        { snapshot: RoomSnapshot; event: RoomEvent; inserted: boolean } {
        return this.db.transaction(() => {
            const room = this.requireRoom(namespace, roomId)
            if (room.owner_user_id !== userId) throw new RoomAuthorizationError('Only the room owner can rename it')
            const prior = this.db.prepare('SELECT * FROM room_events WHERE room_id=? AND command_id=?').get(roomId, input.commandId) as EventRow | undefined
            if (prior) {
                const payload = parseJson<{ name?: string }>(prior.payload_json)
                if (prior.kind !== 'room_renamed' || payload.name !== input.name) throw new RoomConflictError('Command ID was already used for another room action')
                return { snapshot: this.getSnapshot(namespace, roomId), event: mapEvent(prior), inserted: false }
            }
            if (room.lifecycle_state !== 'active') throw new RoomConflictError('Only an active room can be renamed')
            if (room.name === input.name) throw new RoomValidationError('The room already has that name')
            const now = Date.now()
            this.db.prepare('UPDATE room_rooms SET name=?,updated_at=? WHERE id=? AND lifecycle_state=\'active\'').run(input.name, now, roomId)
            const event = this.insertEvent(roomId, input.commandId, humanActor(userId), 'room_renamed', { from: room.name, name: input.name })
            return { snapshot: this.getSnapshot(namespace, roomId), event, inserted: true }
        })()
    }

    private formerMentionHandles(roomId: string): string[] {
        const removed = this.db.prepare("SELECT display_name FROM room_members WHERE room_id=? AND state='removed'").all(roomId) as { display_name: string }[]
        const renamed = this.db.prepare("SELECT payload_json FROM room_events WHERE room_id=? AND kind='member_renamed'").all(roomId) as { payload_json: string }[]
        return [...removed.map(row => roomMemberHandle({ displayName: row.display_name })),
            ...renamed.map(row => roomMemberHandle({ displayName: String(parseJson<{ from: string }>(row.payload_json).from) }))]
    }

    private insertEvent(roomId: string, commandId: string | null, actor: RoomActor, kind: RoomEventKind,
        payload: Record<string, unknown>, recipientIds: string[] = [], options: { externalEventId?: string; assignmentId?: string; causeEventId?: string } = {}): RoomEvent {
        const state = this.db.prepare('SELECT lifecycle_state FROM room_rooms WHERE id=?').get(roomId) as { lifecycle_state: string } | undefined
        if (!state || (state.lifecycle_state !== 'active' && ![
            'room_deleted', 'room_restored', 'room_termination_requested',
            'room_termination_updated', 'room_termination_completed'
        ].includes(kind))) {
            throw new RoomConflictError('Room is deleted; restore it before posting')
        }
        if (commandId) {
            const reserved = this.db.prepare(`SELECT member_id FROM room_native_task_reservations
                WHERE room_id=? AND command_id=?`).get(roomId, commandId) as { member_id: string } | undefined
            if (reserved && (kind !== 'member_added' || payload.memberId !== reserved.member_id))
                throw new RoomConflictError('Command ID is reserved for a native task agent')
            const existing = this.db.prepare('SELECT * FROM room_events WHERE room_id = ? AND command_id = ?').get(roomId, commandId) as EventRow | undefined
            if (existing) return mapEvent(existing)
        }
        const now = Date.now()
        const room = this.db.prepare('UPDATE room_rooms SET event_seq = event_seq + 1, updated_at = ? WHERE id = ? RETURNING event_seq').get(now, roomId) as { event_seq: number } | undefined
        if (!room) throw new RoomNotFoundError('Room not found')
        const id = crypto.randomUUID()
        this.db.prepare(`INSERT INTO room_events
            (id, room_id, seq, command_id, external_event_id, actor_id, actor_kind, actor_display_name, kind,
             recipient_ids_json, assignment_id, cause_event_id, payload_json, created_at, schema_version)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
            .run(id, roomId, room.event_seq, commandId, options.externalEventId ?? null, actor.id, actor.kind,
                actor.displayName, kind, json(recipientIds), options.assignmentId ?? null, options.causeEventId ?? null,
                json(payload), now, ROOM_SCHEMA_VERSION)
        return mapEvent(this.db.prepare('SELECT * FROM room_events WHERE id = ?').get(id) as EventRow)
    }

    private requireReferencedEvent(roomId: string, reference: string | null | undefined): string | null {
        if (!reference) return null
        const seqText = /^#?([1-9][0-9]*)$/.exec(reference)?.[1]
        const seq = seqText === undefined ? null : Number(seqText)
        if (seq !== null && !Number.isSafeInteger(seq)) throw new RoomValidationError('Referenced event is invalid or unavailable')
        const row = seq === null
            ? this.db.prepare('SELECT id, kind FROM room_events WHERE room_id=? AND id=?').get(roomId, reference) as Pick<EventRow, 'id' | 'kind'> | undefined
            : this.db.prepare('SELECT id, kind FROM room_events WHERE room_id=? AND seq=?').get(roomId, seq) as Pick<EventRow, 'id' | 'kind'> | undefined
        if (!row || !REFERENCEABLE_EVENT_KINDS.has(row.kind)) {
            throw new RoomValidationError('Referenced event is invalid or unavailable')
        }
        return row.id
    }

    private requireReferences(roomId: string, input: {replyToEventId?: string | null; referenceEventIds?: string[]}): string[] {
        if (input.referenceEventIds !== undefined) {
            if (input.replyToEventId || !input.referenceEventIds.length || input.referenceEventIds.length > 20)
                throw new RoomValidationError('Use up to 20 references or one reply, not both')
            return [...new Set(input.referenceEventIds.map(id => this.requireReferencedEvent(roomId,id)!))]
        }
        return []
    }

    hasRoomCreationCommand(namespace:string,userId:number,commandId:string):boolean {
        return Boolean(this.db.prepare(`SELECT 1 FROM room_events e JOIN room_rooms r ON r.id=e.room_id
            WHERE r.namespace=? AND r.owner_user_id=? AND e.command_id=? AND e.kind='room_created'`).get(namespace,userId,commandId))
    }

    createNativeRoomWithManager(namespace:string,userId:number,input:import('@hapi/protocol/rooms').RoomCreateRequest,
        machineId:string,assertOriginalIdle:()=>void, verifiedWorkspace?: VerifiedRoomWorkspace) {
        return this.db.transaction(()=>{
            const prior=this.db.prepare(`SELECT 1 FROM room_events e JOIN room_rooms r ON r.id=e.room_id
                WHERE r.namespace=? AND r.owner_user_id=? AND e.command_id=? AND e.kind='room_created'`)
                .get(namespace,userId,input.commandId)
            if (!prior && input.managerResume) assertOriginalIdle()
            const result=this.createRoom(namespace,userId,{...input,native:true})
            const digest=createHash('sha256').update('native-manager:'+input.commandId).digest('hex')
            const commandId=`${digest.slice(0,8)}-${digest.slice(8,12)}-4${digest.slice(13,16)}-a${digest.slice(17,20)}-${digest.slice(20,32)}`
            const manager=this.native.reservePermanentAgent(namespace,result.snapshot.room.id,userId,{
                commandId,role:'manager',displayName:'Manager',provider:input.managerProvider??'codex',
                workspace:input.directory,machineId,contextPolicy:{mode:'off'},
                ...(input.managerResume?{resume:input.managerResume}:{})},verifiedWorkspace)
            return {result,manager}
        })()
    }

    createRoom(namespace: string, userId: number, input: { commandId: string; name: string; directory: string; arrangement: string; native?: boolean }): { snapshot: RoomSnapshot; event: RoomEvent; inserted: boolean } {
        return this.db.transaction(() => {
            const prior = this.db.prepare(`SELECT e.* FROM room_events e JOIN room_rooms r ON r.id=e.room_id
                WHERE r.namespace=? AND r.owner_user_id=? AND e.command_id=? AND e.kind='room_created'`).get(namespace, userId, input.commandId) as EventRow | undefined
            if (prior) return { snapshot: this.getSnapshot(namespace, prior.room_id), event: mapEvent(prior), inserted: false }
            const now = Date.now(), roomId = crypto.randomUUID(), managerId = crypto.randomUUID()
            this.db.prepare(`INSERT INTO room_rooms
                (id, namespace, name, directory, owner_user_id, manager_member_id, arrangement, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
                .run(roomId, namespace, input.name, input.directory, userId, managerId, input.arrangement, now, now)
            this.db.prepare(`INSERT INTO room_members
                (id, room_id, kind, origin, execution_backend, display_name, role, provider, state, capabilities_json, created_at, updated_at)
                VALUES (?, ?, 'manager', 'owned', 'legacy-wt', 'Manager', 'Starting Web Terminal manager', 'system', 'offline', ?, ?, ?)`) 
                .run(managerId, roomId, json({ message: 'unavailable', interrupt: 'unavailable', resume: 'unavailable', takeover: 'unavailable' }), now, now)
            if(input.native) this.db.prepare("UPDATE room_members SET execution_backend='native-hapi',role=? WHERE id=?").run(NATIVE_MANAGER_PLACEHOLDER_ROLE, managerId)
            else {
            this.db.prepare(`INSERT INTO room_owned_tabs
                (member_id,room_id,integration_key,provider,permission_mode,generation,cleanup_state,created_at,updated_at)
                VALUES (?,? ,?,'codex','read-only',1,'active',?,?)`)
                .run(managerId, roomId, `agent-room-manager:${roomId}`, now, now)
            }
            this.db.prepare(`INSERT INTO room_instruction_revisions
                (room_id, revision, text, author_id, parent_revision, created_at) VALUES (?, 1, ?, ?, NULL, ?)`)
                .run(roomId, input.arrangement, humanActor(userId).id, now)
            const event = this.insertEvent(roomId, input.commandId, humanActor(userId), 'room_created', {
                name: input.name, directory: input.directory, arrangement: input.arrangement, arrangementRevision: 1, managerMemberId: managerId
            })
            // Persist the new native Room default using the settings format that
            // prior schema14 releases already understand. Existing Rooms stay unchanged.
            if (input.native) this.insertEvent(roomId, null, humanActor(userId), 'room_settings_updated',
                { autoSupervision: false, expectedRevision: 0, initial: true })
            this.db.prepare('INSERT INTO room_member_read_state(member_id, room_id, read_seq) VALUES (?, ?, ?)').run(managerId, roomId, event.seq)
            return { snapshot: this.getSnapshot(namespace, roomId), event, inserted: true }
        })()
    }

    listRooms(namespace: string): RoomRecord[] {
        return (this.db.prepare("SELECT * FROM room_rooms WHERE namespace = ? AND lifecycle_state='active' ORDER BY updated_at DESC").all(namespace) as RoomRow[]).map(mapRoom)
    }

    listDeletedRooms(namespace: string, userId: number): RoomRecord[] {
        return (this.db.prepare("SELECT * FROM room_rooms WHERE namespace=? AND owner_user_id=? AND lifecycle_state IN ('deleted','deleting','closed') ORDER BY deleted_at DESC")
            .all(namespace, userId) as RoomRow[]).map(mapRoom)
    }

    getSnapshot(namespace: string, roomId: string): RoomSnapshot {
        const room = mapRoom(this.requireRoom(namespace, roomId))
        const members = (this.db.prepare("SELECT * FROM room_members WHERE room_id = ? AND state!='removed' ORDER BY kind='manager' DESC, created_at, id").all(roomId) as MemberRow[]).map(row=>({...mapMember(row),archivedAt:this.native.getAgentProfile(namespace,roomId,row.id)?.archivedAt??null}))
        const pendingDeliveries = (this.db.prepare("SELECT * FROM room_deliveries WHERE room_id = ? AND state IN ('pending','sending','unknown','failed') ORDER BY created_at").all(roomId) as DeliveryRow[]).map(mapDelivery)
        const ownedCleanupPending = this.db.prepare(`SELECT m.id memberId, m.display_name displayName FROM room_owned_tabs t
            JOIN room_members m ON m.id=t.member_id WHERE t.room_id=? AND t.cleanup_state='deleting'`).all(roomId) as Array<{ memberId: string; displayName: string }>
        const historicalMembers=this.db.prepare("SELECT id,kind,provider,display_name displayName,created_at createdAt FROM room_members WHERE room_id=? AND state='removed' ORDER BY created_at,id").all(roomId) as NonNullable<RoomSnapshot['historicalMembers']>
        return { room, members, historicalMembers, pendingDeliveries, ownedCleanupPending }
    }

    /** Page backwards by indexed sequence, keeping the browser timeline in ascending order. */
    eventHistory(namespace: string, roomId: string, userId: number, beforeSeq: number | undefined, limit: number): RoomEventHistoryPage {
        const room = this.requireRoom(namespace, roomId)
        if (room.lifecycle_state !== 'active' && room.owner_user_id !== userId) throw new RoomNotFoundError('Room not found')
        const rows = this.db.prepare('SELECT * FROM room_events WHERE room_id=? AND seq<? ORDER BY seq DESC LIMIT ?')
            .all(roomId, beforeSeq ?? room.event_seq + 1, limit + 1) as EventRow[]
        const events = rows.slice(0, limit).reverse().map(mapEvent)
        return {
            events,
            nextBeforeSeq: rows.length > limit ? events[0]!.seq : null,
            nextAfterSeq: events.at(-1)?.seq ?? 0
        }
    }

    listEvents(namespace: string, roomId: string, afterSeq: number, limit: number): { events: RoomEvent[]; nextAfterSeq: number; hasMore: boolean } {
        this.requireRoom(namespace, roomId)
        const rows = this.db.prepare('SELECT * FROM room_events WHERE room_id = ? AND seq > ? ORDER BY seq LIMIT ?').all(roomId, afterSeq, limit + 1) as EventRow[]
        const hasMore = rows.length > limit
        const events = rows.slice(0, limit).map(mapEvent)
        return { events, nextAfterSeq: events.at(-1)?.seq ?? afterSeq, hasMore }
    }

    searchMessages(namespace: string, roomId: string, query: RoomMessageSearchQuery): RoomMessageSearchPage {
        const room = this.requireRoom(namespace, roomId)
        const actors=[...new Set([...(query.actorIds??[]),...(query.actorId?[query.actorId]:[])])]
        if(actors.length>50)throw new RoomValidationError('Choose at most 50 speakers')
        const actorClause = actors.length ? ` AND actor_id IN (${actors.map(()=>'?').join(',')})` : ''
        const read = this.db.prepare(`SELECT id, seq, actor_id, actor_kind, actor_display_name, payload_json, created_at
            FROM room_events WHERE room_id=? AND kind='message' AND seq<?${actorClause} ORDER BY seq DESC LIMIT 250`)
        const older = this.db.prepare(`SELECT 1 FROM room_events WHERE room_id=? AND kind='message' AND seq<?${actorClause} LIMIT 1`)
        const needle = query.q.toLowerCase()
        let cursor = query.beforeSeq ?? room.event_seq + 1
        let scannedCount = 0
        const results: RoomMessageSearchPage['results'] = []
        // Bound each request; the cursor lets rare keywords continue through older messages.
        while (scannedCount < 1_000 && results.length < query.limit) {
            const rows = read.all(roomId, cursor, ...actors) as Array<Pick<EventRow,
                'id' | 'seq' | 'actor_id' | 'actor_kind' | 'actor_display_name' | 'payload_json' | 'created_at'>>
            if (!rows.length) break
            for (const row of rows) {
                cursor = row.seq
                scannedCount++
                const payload = JSON.parse(row.payload_json) as Record<string, unknown>
                const body = typeof payload.text === 'string' ? payload.text : ''
                const index = needle ? body.toLowerCase().indexOf(needle) : 0
                if (index >= 0) {
                    const start = Math.max(0, index - 60)
                    const end = Math.min(body.length, start + 180)
                    const preview = body ? `${start ? '…' : ''}${body.slice(start, end).replace(/\s+/g, ' ').trim()}${end < body.length ? '…' : ''}` : 'Image message'
                    results.push({ eventId: row.id, seq: row.seq,
                        actor: { id: row.actor_id, kind: row.actor_kind, displayName: row.actor_display_name },
                        createdAt: row.created_at, preview,
                        hasImages: Array.isArray(payload.images) && payload.images.length > 0 })
                }
                if (results.length >= query.limit || scannedCount >= 1_000) break
            }
            if (rows.length < 250) break
        }
        const hasMore = Boolean(older.get(roomId, cursor, ...actors))
        return { results, nextBeforeSeq: hasMore ? cursor : null, hasMore, scannedCount }
    }

    listMessageSpeakers(namespace: string, roomId: string, query: RoomMessageSpeakersQuery): RoomMessageSpeakers {
        this.requireRoom(namespace, roomId)
        const rows = this.db.prepare(`SELECT e.actor_id id, e.actor_kind kind, e.actor_display_name displayName
            FROM room_events e JOIN (
                SELECT actor_id, MAX(seq) latest_seq FROM room_events
                WHERE room_id=? AND kind='message' AND actor_id>?
                GROUP BY actor_id ORDER BY actor_id LIMIT ?
            ) latest ON e.room_id=? AND e.seq=latest.latest_seq
            ORDER BY e.actor_id`).all(roomId, query.afterId ?? '', query.limit + 1, roomId) as RoomActor[]
        const speakers = rows.slice(0, query.limit)
        return { speakers, nextAfterId: rows.length > query.limit ? speakers.at(-1)!.id : null }
    }

    getRoomEvent(namespace: string, roomId: string, eventId: string): RoomEvent {
        this.requireRoom(namespace, roomId)
        if (/^#?[1-9][0-9]*$/.test(eventId)) eventId = this.requireReferencedEvent(roomId,eventId)!
        const row = this.db.prepare('SELECT * FROM room_events WHERE room_id=? AND id=?').get(roomId, eventId) as EventRow | undefined
        if (!row) throw new RoomNotFoundError('Room event not found')
        return mapEvent(row)
    }

    reportManagerAuthFailure(namespace: string, roomId: string, sourceSeq: number): { event: RoomEvent; inserted: boolean } {
        return this.db.transaction(() => {
            this.requireRoom(namespace, roomId)
            const commandId = `manager-auth-failure:${sourceSeq}`
            const prior = this.db.prepare('SELECT * FROM room_events WHERE room_id=? AND command_id=?').get(roomId, commandId) as EventRow | undefined
            if (prior) return { event: mapEvent(prior), inserted: false }
            const source = this.db.prepare('SELECT id FROM room_events WHERE room_id=? AND seq=?').get(roomId, sourceSeq) as { id: string } | undefined
            const event = this.insertEvent(roomId, commandId, { id: 'system:manager', kind: 'system', displayName: 'Manager status' }, 'attention_required',
                { text: `Manager could not process room event #${sourceSeq}: its Codex session returned authentication 401. The room message is saved. Open the Manager Web Terminal to sign in, then ask Manager to read the room again.` },
                [], { causeEventId: source?.id })
            return { event, inserted: true }
        })()
    }

    reportManagerOffline(namespace: string, roomId: string): { event: RoomEvent | null; inserted: boolean } {
        return this.db.transaction(() => {
            const room = this.requireRoom(namespace, roomId)
            const member = this.db.prepare('SELECT state FROM room_members WHERE id=? AND room_id=?').get(room.manager_member_id, roomId) as { state: string } | undefined
            if (!member) throw new RoomNotFoundError('Room manager not found')
            const previous = this.db.prepare(`SELECT * FROM room_events WHERE room_id=? AND command_id LIKE 'manager-offline:%'
                ORDER BY seq DESC LIMIT 1`).get(roomId) as EventRow | undefined
            if (member.state === 'offline' && previous) return { event: mapEvent(previous), inserted: false }
            if (member.state !== 'offline') {
                this.db.prepare("UPDATE room_members SET state='offline', updated_at=? WHERE id=?").run(Date.now(), room.manager_member_id)
                this.db.prepare('UPDATE room_rooms SET roster_version=roster_version+1 WHERE id=?').run(roomId)
            }
            const event = this.insertEvent(roomId, `manager-offline:${crypto.randomUUID()}`,
                { id: 'system:manager', kind: 'system', displayName: 'Manager status' }, 'attention_required',
                { text: 'Manager offline: its bound Codex tab is missing or no Codex process is running. Room messages are saved, but Manager was not woken. A human must explicitly start or restore the Manager session; Room will not start one automatically.' })
            return { event, inserted: true }
        })()
    }

    reportManagerAvailable(namespace: string, roomId: string): boolean {
        return this.db.transaction(() => {
            const room = this.requireActiveRoom(namespace, roomId)
            const updated = this.db.prepare("UPDATE room_members SET state='ready', updated_at=? WHERE id=? AND room_id=? AND state='offline'")
                .run(Date.now(), room.manager_member_id, roomId)
            if (updated.changes) this.db.prepare('UPDATE room_rooms SET roster_version=roster_version+1 WHERE id=?').run(roomId)
            return updated.changes > 0
        })()
    }

    reserveRoomImage(namespace: string, roomId: string, userId: number, input: { mimeType: 'image/png' | 'image/jpeg'; width: number; height: number; size: number; sha256: string; originalName: string }): RoomImage {
        if (process.env.AGENT_ROOM_MEDIA_ROOT) this.cleanupStaleRoomImageDrafts()
        return this.db.transaction(() => {
            const room = this.requireActiveRoom(namespace, roomId)
            if (room.owner_user_id !== userId) throw new RoomAuthorizationError('Only the room owner can upload images')
            if (!Number.isSafeInteger(input.size) || input.size < 1 || input.size > 10 * 1024 * 1024) throw new RoomValidationError('Image exceeds the 10 MiB limit')
            const sum = (sql: string, ...args: Array<string | number>) => (this.db.prepare(sql).get(...args) as { bytes: number }).bytes
            if (sum('SELECT COALESCE(SUM(size),0) bytes FROM room_images WHERE room_id=?', roomId) + input.size > IMAGE_ROOM_QUOTA ||
                sum('SELECT COALESCE(SUM(size),0) bytes FROM room_images WHERE namespace=? AND owner_user_id=?', namespace, userId) + input.size > IMAGE_USER_QUOTA ||
                sum('SELECT COALESCE(SUM(size),0) bytes FROM room_images') + input.size > IMAGE_TOTAL_QUOTA) {
                throw new RoomValidationError('Room image storage quota exceeded')
            }
            const id = crypto.randomUUID()
            this.db.prepare(`INSERT INTO room_images
                (id,room_id,namespace,owner_user_id,mime_type,width,height,size,sha256,original_name,state,created_at)
                VALUES (?,?,?,?,?,?,?,?,?,?,'pending',?)`)
                .run(id, roomId, namespace, userId, input.mimeType, input.width, input.height, input.size, input.sha256, input.originalName.slice(0, 120), Date.now())
            return mapImage(this.db.prepare('SELECT * FROM room_images WHERE id=?').get(id) as ImageRow)
        }).immediate()
    }

    finishRoomImage(namespace: string, roomId: string, userId: number, imageId: string): RoomImage {
        return this.db.transaction(() => {
            this.requireActiveRoom(namespace, roomId)
            const changed = this.db.prepare("UPDATE room_images SET state='ready' WHERE id=? AND room_id=? AND namespace=? AND owner_user_id=? AND state='pending'")
                .run(imageId, roomId, namespace, userId)
            if (!changed.changes) throw new RoomConflictError('Image upload reservation changed')
            return this.getRoomImage(namespace, roomId, imageId)
        }).immediate()
    }

    abortRoomImage(namespace: string, roomId: string, userId: number, imageId: string): void {
        this.db.prepare("DELETE FROM room_images WHERE id=? AND room_id=? AND namespace=? AND owner_user_id=? AND state='pending'")
            .run(imageId, roomId, namespace, userId)
    }

    beginDiscardRoomImage(namespace: string, roomId: string, userId: number, imageId: string): RoomImage {
        return this.db.transaction(() => {
            const row = this.db.prepare("SELECT * FROM room_images WHERE id=? AND room_id=? AND namespace=? AND owner_user_id=? AND state='ready'")
                .get(imageId, roomId, namespace, userId) as ImageRow | undefined
            if (!row) throw new RoomNotFoundError('Unattached Room image not found')
            const changed = this.db.prepare("UPDATE room_images SET state='deleting' WHERE id=? AND state='ready'").run(imageId)
            if (!changed.changes) throw new RoomConflictError('Image changed while removing it')
            return mapImage(row)
        }).immediate()
    }

    finishDiscardRoomImage(imageId: string): void {
        this.db.prepare("DELETE FROM room_images WHERE id=? AND state='deleting'").run(imageId)
    }

    interruptedRoomImages(): RoomImage[] {
        return (this.db.prepare("SELECT * FROM room_images WHERE state IN ('pending','deleting')").all() as ImageRow[]).map(mapImage)
    }

    getRoomImage(namespace: string, roomId: string, imageId: string): RoomImage {
        const row = this.db.prepare("SELECT * FROM room_images WHERE namespace=? AND room_id=? AND id=? AND state IN ('ready','attached')")
            .get(namespace, roomId, imageId) as ImageRow | undefined
        if (!row) throw new RoomNotFoundError('Room image not found')
        this.requireActiveRoom(namespace, roomId)
        return mapImage(row)
    }

    getAttachedRoomImage(namespace: string, roomId: string, imageId: string): RoomImage {
        const row = this.db.prepare("SELECT * FROM room_images WHERE namespace=? AND room_id=? AND id=? AND state='attached'")
            .get(namespace, roomId, imageId) as ImageRow | undefined
        if (!row) throw new RoomNotFoundError('Posted Room image not found')
        this.requireActiveRoom(namespace, roomId)
        return mapImage(row)
    }

    managerRoomImage(token: string, roomId: string, imageId: string): RoomImage {
        const { room, member } = this.resolveWorker(token)
        if (room.id !== roomId || (member.execution_backend !== 'native-hapi' && (member.kind !== 'manager' || member.id !== room.manager_member_id))) {
            throw new RoomAuthorizationError('Only an enrolled Room member can read this image')
        }
        return this.getAttachedRoomImage(room.namespace, roomId, imageId)
    }

    postHumanMessage(namespace: string, roomId: string, userId: number, input: { commandId: string; text: string; imageIds?: string[]; recipientIds: string[]; recipientSelectionRevision?: number; replyToEventId?: string | null; referenceEventIds?: string[] }): { event: RoomEvent; deliveries: RoomDelivery[]; inserted: boolean; warnings: string[] } {
        return this.db.transaction(() => {
            const accessibleRoom=this.requireRoom(namespace, roomId)
            if(accessibleRoom.owner_user_id!==userId)throw new RoomAuthorizationError('Only the room owner can send messages')
            const existing = this.db.prepare('SELECT * FROM room_events WHERE room_id=? AND command_id=?').get(roomId, input.commandId) as EventRow | undefined
            const references = this.requireReferences(roomId,input)
            if (existing) {
                const prior = parseJson<Record<string,unknown>>(existing.payload_json)
                if (existing.actor_id !== `human:${userId}` || existing.kind !== 'message' || (prior.composerText ?? prior.text) !== input.text
                    || (input.recipientSelectionRevision !== undefined && prior.recipientSelectionRevision !== input.recipientSelectionRevision)
                    || JSON.stringify(prior.referenceEventIds ?? []) !== JSON.stringify(references)
                    || existing.cause_event_id !== (references[0] ?? this.requireReferencedEvent(roomId,input.replyToEventId)))
                    throw new RoomConflictError('Room operation ID was used for a different message')
                return { event: mapEvent(existing), deliveries: this.listDeliveriesForEvent(existing.id), inserted: false, warnings: [] }
            }
            const room = this.requireActiveRoom(namespace, roomId)
            if (room.owner_user_id !== userId) throw new RoomAuthorizationError('Only the room owner can send image messages')
            const imageIds = input.imageIds ?? []
            if ((!input.text.trim() && !imageIds.length) || imageIds.length > 4 || new Set(imageIds).size !== imageIds.length) throw new RoomValidationError('Message needs text or up to four distinct images')
            const images = imageIds.map(id => this.db.prepare("SELECT * FROM room_images WHERE id=? AND room_id=? AND namespace=? AND owner_user_id=? AND state='ready'")
                .get(id, roomId, namespace, userId) as ImageRow | undefined)
            if (images.some(image => !image)) throw new RoomValidationError('Image is unavailable or already attached')
            const activeMembers = this.getSnapshot(namespace, roomId).members
            const warnings = requireKnownMentionHandles(input.text, activeMembers, this.formerMentionHandles(roomId))
            requireVisibleRecipientMentions(input.text, activeMembers, input.recipientIds)
            const explicit = roomMentionedMembers(input.text, activeMembers)
            const selection = this.messageRecipients(namespace, roomId, userId)
            if (!explicit.length && input.recipientSelectionRevision !== undefined && input.recipientSelectionRevision !== selection.revision)
                throw new RoomConflictError('Message recipients changed; review your selection before sending')
            const ids = [...new Set(explicit.length ? explicit.map(member => member.id) : selection.memberIds)]
            if (!ids.length) throw new RoomConflictError('Choose an Agent to receive this message')
            const members = ids.map(id => this.db.prepare("SELECT * FROM room_members WHERE id=? AND room_id=? AND state!='removed'").get(id, roomId) as MemberRow | undefined)
            if (members.some(member => !member)) throw new RoomValidationError('Every recipient must be an active member of this room')
            if (ids.some(id => this.db.prepare(
                'SELECT 1 FROM room_native_agent_profiles WHERE room_id=? AND member_id=? AND archived_at IS NOT NULL').get(roomId,id)))
                throw new RoomConflictError('Archived Agent cannot receive work; restore and resume its exact session first')
            const text = explicit.length ? input.text : ids.map(id => `@${roomMemberHandle(activeMembers.find(member => member.id === id)!)}`).join(' ') + (input.text ? `\n${input.text}` : '')
            if (text.length > ROOM_MESSAGE_MAX_LENGTH) throw new RoomValidationError('Message including recipients is too long')
            requireVisibleRecipientMentions(text, activeMembers, ids)
            const replyToEventId = references[0] ?? this.requireReferencedEvent(roomId, input.replyToEventId)
            const event = this.insertEvent(roomId, input.commandId, humanActor(userId), 'message', { text, ...(!explicit.length ? { composerText: input.text } : {}), imageIds,
                images: images.map(image => mapImage(image!)), replyToEventId, ...(references.length ? {referenceEventIds:references} : {}),
                processingStatus: 'received', processingVersion: 1, ...(!explicit.length ? { recipientSelectionRevision: selection.revision } : {}) }, ids, { causeEventId: replyToEventId ?? undefined })
            this.db.prepare(`INSERT INTO room_message_processing
                (event_id,room_id,state,version,updated_by_id,updated_by_kind,updated_by_name,reason,created_at,updated_at)
                VALUES (?,?,'received',1,?,'human','You','',?,?)`)
                .run(event.id, roomId, `human:${userId}`, event.createdAt, event.createdAt)
            for (const imageId of imageIds) this.db.prepare("UPDATE room_images SET state='attached',event_id=? WHERE id=? AND state='ready'").run(event.id, imageId)
            const now = Date.now()
            for (const member of members) {
                if (!member || (member.automation_held === 1 && member.execution_backend !== 'native-hapi') || (!member.session_id && !member.machine_id?.startsWith('web-terminal:'))) continue
                this.db.prepare(`INSERT INTO room_deliveries
                    (id, room_id, event_id, member_id, session_id, control_epoch, state, created_at, updated_at)
                    VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)`)
                    .run(crypto.randomUUID(), roomId, event.id, member.id, member.session_id ?? member.machine_id, member.control_epoch, now, now)
            }
            if (!/\[仅通知\]\s*$/.test(input.text)) this.ensureManagerSupervision(room, event)
            return { event, deliveries: this.listDeliveriesForEvent(event.id), inserted: true, warnings }
        })()
    }

    updateProcessingFromOwner(namespace: string, roomId: string, userId: number, input: RoomProcessingUpdateRequest): { namespace: string; event: RoomEvent; processing: RoomProcessingStatus; inserted: boolean } {
        return this.db.transaction(() => {
            const room = this.requireActiveRoom(namespace, roomId)
            if (room.owner_user_id !== userId) throw new RoomAuthorizationError('Only the room owner or current Manager can update processing status')
            return this.updateProcessing(room, humanActor(userId), input)
        })()
    }

    updateProcessingFromWorker(token: string, input: RoomProcessingUpdateRequest): { namespace: string; event: RoomEvent; processing: RoomProcessingStatus; inserted: boolean } {
        return this.db.transaction(() => {
            const { room, member } = this.resolveWorker(token)
            if (member.kind !== 'manager' || member.id !== room.manager_member_id) {
                throw new RoomAuthorizationError('Only the room owner or current Manager can update processing status')
            }
            this.requireActiveRoom(room.namespace, room.id)
            return this.updateProcessing(room, { id: member.id, kind: 'manager', displayName: member.display_name }, input)
        })()
    }

    private updateProcessing(room: RoomRow, actor: RoomActor, input: RoomProcessingUpdateRequest): { namespace: string; event: RoomEvent; processing: RoomProcessingStatus; inserted: boolean } {
        const reason = input.reason.trim()
        if (!reason || reason.length > 2_000) throw new RoomValidationError('A reason and a new processing state are required')
        const existing = this.db.prepare('SELECT * FROM room_events WHERE room_id=? AND command_id=?').get(room.id, input.commandId) as EventRow | undefined
        if (existing) {
            const payload = parseJson<Record<string, unknown>>(existing.payload_json)
            if (existing.kind !== 'processing_updated' || existing.actor_id !== actor.id || existing.cause_event_id !== input.eventId
                || payload.expectedVersion !== input.expectedVersion || payload.state !== input.state || payload.reason !== reason) {
                throw new RoomConflictError('Processing command ID was already used for a different action')
            }
            const original = this.db.prepare('SELECT created_at FROM room_message_processing WHERE event_id=? AND room_id=?')
                .get(input.eventId, room.id) as { created_at: number } | undefined
            if (!original) throw new RoomConflictError('Processing status is unavailable')
            return { namespace: room.namespace, event: mapEvent(existing), processing: {
                eventId: input.eventId, state: input.state, version: Number(payload.version),
                updatedBy: actor, reason, createdAt: original.created_at, updatedAt: existing.created_at
            }, inserted: false }
        }
        const source = this.db.prepare("SELECT id FROM room_events WHERE id=? AND room_id=? AND kind='message' AND actor_kind='human'")
            .get(input.eventId, room.id)
        const prior = this.db.prepare('SELECT * FROM room_message_processing WHERE event_id=? AND room_id=?')
            .get(input.eventId, room.id) as ProcessingRow | undefined
        if (!source || !prior) throw new RoomValidationError('Human message is unavailable or predates processing tracking')
        if (prior.version !== input.expectedVersion) throw new RoomConflictError('Processing version conflict')
        if (prior.state === input.state) throw new RoomConflictError('Processing state is already current')
        const now = Date.now(), nextVersion = prior.version + 1
        const changed = this.db.prepare(`UPDATE room_message_processing
            SET state=?,version=?,updated_by_id=?,updated_by_kind=?,updated_by_name=?,reason=?,updated_at=?
            WHERE event_id=? AND room_id=? AND version=?`)
            .run(input.state, nextVersion, actor.id, actor.kind, actor.displayName, reason, now, input.eventId, room.id, prior.version).changes
        if (changed !== 1) throw new RoomConflictError('Processing version conflict')
        const event = this.insertEvent(room.id, input.commandId, actor, 'processing_updated', {
            state: input.state, version: nextVersion, expectedVersion: prior.version,
            previousState: prior.state, reason, targetEventId: input.eventId
        }, [], { causeEventId: input.eventId })
        return { namespace: room.namespace, event, processing: {
            eventId: input.eventId, state: input.state, version: nextVersion, updatedBy: actor,
            reason, createdAt: prior.created_at, updatedAt: now
        }, inserted: true }
    }

    amendArrangement(namespace: string, roomId: string, userId: number, input: { commandId: string; expectedRevision: number; arrangement: string }): { snapshot: RoomSnapshot; event: RoomEvent; inserted: boolean } {
        return this.db.transaction(() => {
            const existing = this.db.prepare('SELECT * FROM room_events WHERE room_id=? AND command_id=?').get(roomId, input.commandId) as EventRow | undefined
            if (existing) return { snapshot: this.getSnapshot(namespace, roomId), event: mapEvent(existing), inserted: false }
            const room = this.requireActiveRoom(namespace, roomId)
            if (room.owner_user_id !== userId) throw new RoomAuthorizationError('Only the room owner can amend the arrangement')
            if (room.arrangement_revision !== input.expectedRevision) throw new RoomConflictError('Arrangement revision conflict', mapRoom(room))
            const revision = room.arrangement_revision + 1, now = Date.now()
            this.db.prepare('UPDATE room_rooms SET arrangement=?, arrangement_revision=?, decision_generation=decision_generation+1, updated_at=? WHERE id=?')
                .run(input.arrangement, revision, now, roomId)
            this.db.prepare(`INSERT INTO room_instruction_revisions
                (room_id, revision, text, author_id, parent_revision, created_at) VALUES (?, ?, ?, ?, ?, ?)`)
                .run(roomId, revision, input.arrangement, humanActor(userId).id, room.arrangement_revision, now)
            const event = this.insertEvent(roomId, input.commandId, humanActor(userId), 'arrangement_amended', { arrangement: input.arrangement, revision, parentRevision: room.arrangement_revision })
            return { snapshot: this.getSnapshot(namespace, roomId), event, inserted: true }
        })()
    }

    addMember(namespace: string, roomId: string, userId: number, input: RoomMemberCreate): { member: RoomMember; event: RoomEvent; inserted: boolean } {
        return this.db.transaction(() => {
            const prior = this.db.prepare('SELECT * FROM room_events WHERE room_id=? AND command_id=?').get(roomId, input.commandId) as EventRow | undefined
            if (prior) {
                const memberId = String(parseJson<Record<string, unknown>>(prior.payload_json).memberId)
                return { member: mapMember(this.db.prepare('SELECT * FROM room_members WHERE id=?').get(memberId) as MemberRow), event: mapEvent(prior), inserted: false }
            }
            const room = this.requireActiveRoom(namespace, roomId)
            if (room.owner_user_id !== userId) throw new RoomAuthorizationError('Only the room owner can add a coworker')
            const handle = roomMemberHandle({ displayName: input.displayName })
            const active = this.getSnapshot(namespace, roomId).members
            if (active.some(member => roomMemberHandle(member) === handle)) throw new RoomConflictError(`The handle @${handle} is already in this room`)
            const id = crypto.randomUUID(), now = Date.now()
            const executionBackend = input.machineId?.startsWith('web-terminal:') ? 'legacy-wt' :
                input.machineId || input.sessionId ? 'external-hapi' : 'unknown'
            try {
                this.db.prepare(`INSERT INTO room_members
                    (id, room_id, kind, execution_backend, display_name, role, provider, session_id, machine_id, state, capabilities_json, created_at, updated_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`) 
                    .run(id, roomId, input.kind, executionBackend, input.displayName, input.role, input.provider, input.sessionId ?? null,
                        input.machineId ?? null, input.state, json(input.capabilities), now, now)
            } catch (error) {
                if (String(error).includes('UNIQUE constraint failed')) throw new RoomConflictError('That native session already belongs to an active room')
                throw error
            }
            const event = this.insertEvent(roomId, input.commandId, humanActor(userId), 'member_added', { memberId: id, displayName: input.displayName })
            this.db.prepare('INSERT INTO room_member_read_state(member_id, room_id, read_seq) VALUES (?, ?, ?)').run(id, roomId, event.seq)
            this.db.prepare('UPDATE room_rooms SET roster_version=roster_version+1 WHERE id=?').run(roomId)
            return { member: mapMember(this.db.prepare('SELECT * FROM room_members WHERE id=?').get(id) as MemberRow), event, inserted: true }
        })()
    }

    /** Runs inside the native receipt transaction. A verified launch becomes
     * visible, but no message is queued until an exact credential is injected
     * and the member is explicitly enrolled with its HAPI session. */
    private materializeNativeTaskMember(reservation: RoomNativeTaskReservation): RoomEvent | null {
        if (reservation.state !== 'active' || !reservation.hapiSessionId || !reservation.machineId)
            throw new RoomConflictError('Native task has no verified active session')
        const roomIdentity = this.db.prepare('SELECT namespace FROM room_rooms WHERE id=?')
            .get(reservation.roomId) as { namespace: string } | undefined
        if (!roomIdentity) throw new RoomNotFoundError('Room not found')
        const room = this.requireActiveRoom(roomIdentity.namespace, reservation.roomId)
        const manager = this.db.prepare("SELECT display_name FROM room_members WHERE id=? AND room_id=? AND kind='manager'")
            .get(room.manager_member_id, reservation.roomId) as { display_name: string } | undefined
        if (!manager) throw new RoomConflictError('Native task Manager identity is missing')
        let displayName = reservation.displayName ?? `Task agent ${reservation.memberId.slice(0, 8)}`
        const handles = new Set(this.getSnapshot(room.namespace, reservation.roomId).members.filter(m => m.id !== reservation.memberId).map(roomMemberHandle))
        if (handles.has(roomMemberHandle({ displayName }))) displayName = `Task agent ${reservation.memberId}`
        if (handles.has(roomMemberHandle({ displayName })))
            throw new RoomConflictError('Native task handle is already in use')
        const now = Date.now()
        const caps = json({ message: 'unavailable', interrupt: 'unavailable', resume: 'unavailable', takeover: 'unavailable' })
        const existing=this.db.prepare('SELECT state,control_epoch,execution_backend,session_id,machine_id FROM room_members WHERE id=? AND room_id=?')
            .get(reservation.memberId,reservation.roomId) as {state:string;control_epoch:number;execution_backend:string;session_id:string|null;machine_id:string|null}|undefined
        const priorProfile = this.native.getAgentProfile(room.namespace, reservation.roomId, reservation.memberId)
        // A Manager placeholder has no Agent profile yet. Adopting an existing conversation (resume) must still
        // claim it as this provider's Manager; only an Agent materialized before is resumed in place. Taking the
        // resume path here left provider "system", which every owner/tool identity check reads as Codex.
        const claimsManagerPlaceholder = reservation.agentRole === 'manager' && !priorProfile
        const resumesExisting = existing?.execution_backend === 'native-hapi' &&
            !claimsManagerPlaceholder && (priorProfile || reservation.resume)
        if (resumesExisting) {
            if(existing.state!=='offline'||existing.control_epoch!==reservation.targetControlEpoch||!reservation.resume)
                throw new RoomConflictError('Existing native member is not safely resumable at this epoch')
            this.db.prepare("UPDATE room_members SET session_id=NULL,machine_id=NULL,automation_held=0,state='enrollment-needed',updated_at=? WHERE id=?").run(now,reservation.memberId)
        } else if (reservation.agentRole === 'manager') {
            if (!existing || existing.state !== 'offline' || existing.control_epoch !== reservation.targetControlEpoch || existing.session_id || existing.machine_id)
                throw new RoomConflictError('Manager placeholder is no longer empty at this epoch')
            const changed = this.db.prepare(`UPDATE room_members SET origin='owned',execution_backend='native-hapi',
                display_name=?,role='manager',provider=?,state='enrollment-needed',capabilities_json=?,updated_at=?
                WHERE id=? AND room_id=? AND kind='manager' AND session_id IS NULL AND machine_id IS NULL`)
                .run(displayName, reservation.provider, caps, now, reservation.memberId, reservation.roomId)
            if (changed.changes !== 1) throw new RoomConflictError('Manager identity changed during native launch')
        } else this.db.prepare(`INSERT INTO room_members
            (id,room_id,kind,origin,execution_backend,display_name,role,provider,state,capabilities_json,created_at,updated_at)
            VALUES (?,?,'worker','owned','native-hapi',?,?,?,'enrollment-needed',?,?,?)`)
            .run(reservation.memberId, reservation.roomId, displayName, reservation.agentRole,
                reservation.provider, caps, now, now)
        this.db.prepare(`INSERT INTO room_native_agent_profiles
            (member_id,room_id,lifecycle,context_policy_json,context_policy_revision,created_at,updated_at)
            VALUES (?,?,?,?,1,?,?) ON CONFLICT(member_id) DO NOTHING`)
            .run(reservation.memberId, reservation.roomId, reservation.lifecycle, json(reservation.contextPolicy), now, now)
        const event = this.insertEvent(reservation.roomId, reservation.commandId,
            { id: room.manager_member_id, kind: 'manager', displayName: manager.display_name },
            'member_added', { memberId: reservation.memberId, displayName, origin: 'owned',
                executionBackend: 'native-hapi', lifecycle: reservation.lifecycle, state: 'enrollment-needed' },
            [], { assignmentId: reservation.assignmentId ?? undefined })
        this.db.prepare('INSERT INTO room_member_read_state(member_id,room_id,read_seq) VALUES (?,?,?) ON CONFLICT(member_id) DO NOTHING')
            .run(reservation.memberId, reservation.roomId, event.seq)
        this.db.prepare('UPDATE room_rooms SET roster_version=roster_version+1 WHERE id=?')
            .run(reservation.roomId)
        return resumesExisting ? event : null
    }

    /** Stage a credential for one exact bound native task. A lost response is
     * intentionally not replayable: the owner must explicitly rotate it.
     * Until the Runner confirms possession, the member has no delivery target. */
    prepareNativeTaskEnrollment(namespace: string, roomId: string, commandId: string):
        { credentialId: string; token: string; memberId: string; hapiSessionId: string } {
        return this.db.transaction(() => {
            const room = this.requireActiveRoom(namespace, roomId)
            const reservation = this.native.assertActiveTaskAdmission(namespace, roomId, commandId)
            if (!reservation || reservation.state !== 'active' || !reservation.hapiSessionId ||
                !reservation.nativeSessionKey || !reservation.machineId || !reservation.runnerGeneration)
                throw new RoomConflictError('Native task has no active exact session binding')
            const member = this.db.prepare(`SELECT * FROM room_members WHERE id=? AND room_id=?
                AND origin='owned' AND execution_backend='native-hapi'`)
                .get(reservation.memberId, room.id) as MemberRow | undefined
            if (!member || member.state !== 'enrollment-needed' || member.automation_held ||
                member.session_id || member.machine_id)
                throw new RoomConflictError('Native task is not awaiting enrollment')
            const prior = this.db.prepare(`SELECT enrollment_credential_id FROM room_native_task_reservations
                WHERE room_id=? AND command_id=?`).get(roomId, commandId) as
                { enrollment_credential_id: string | null }
            if (prior.enrollment_credential_id)
                throw new RoomConflictError('Native enrollment credential was already issued; inspect or rotate explicitly')
            const token = `room_${randomBytes(32).toString('base64url')}`
            const credentialId = crypto.randomUUID()
            const now = Date.now()
            this.db.prepare(`INSERT INTO room_worker_credentials
                (id,room_id,member_id,token_hash,created_at) VALUES (?,?,?,?,?)`)
                .run(credentialId, roomId, member.id, createHash('sha256').update(token).digest('hex'), now)
            this.db.prepare(`UPDATE room_native_task_reservations SET enrollment_credential_id=?,
                enrollment_epoch=?,updated_at=? WHERE room_id=? AND command_id=?`)
                .run(credentialId, member.control_epoch, now, roomId, commandId)
            return { credentialId, token, memberId: member.id, hapiSessionId: reservation.hapiSessionId }
        })()
    }

    /** Recovery from a lost credential response is an explicit CAS rotation,
     * never another provider launch. The old secret is revoked atomically. */
    rotateNativeTaskEnrollment(namespace: string, roomId: string, commandId: string,
        expectedCredentialId: string): { credentialId: string; token: string; memberId: string; hapiSessionId: string } {
        return this.db.transaction(() => {
            const room = this.requireActiveRoom(namespace, roomId)
            const reservation = this.native.assertActiveTaskAdmission(namespace, roomId, commandId)
            const member = this.db.prepare(`SELECT * FROM room_members WHERE id=? AND room_id=?
                AND origin='owned' AND execution_backend='native-hapi'`)
                .get(reservation.memberId, room.id) as MemberRow | undefined
            const issued = this.db.prepare(`SELECT enrollment_credential_id,enrollment_epoch
                FROM room_native_task_reservations WHERE room_id=? AND command_id=?`)
                .get(roomId, commandId) as { enrollment_credential_id: string | null; enrollment_epoch: number | null }
            if (!member || member.state !== 'enrollment-needed' || member.automation_held ||
                member.session_id || member.machine_id || member.control_epoch !== issued.enrollment_epoch ||
                issued.enrollment_credential_id !== expectedCredentialId)
                throw new RoomConflictError('Native enrollment rotation identity changed')
            const old = this.db.prepare(`UPDATE room_worker_credentials SET revoked_at=? WHERE id=?
                AND room_id=? AND member_id=? AND revoked_at IS NULL`)
                .run(Date.now(), expectedCredentialId, roomId, member.id)
            if (old.changes !== 1) throw new RoomConflictError('Prior native enrollment credential is unavailable')
            const token = `room_${randomBytes(32).toString('base64url')}`
            const credentialId = crypto.randomUUID()
            const now = Date.now()
            this.db.prepare(`INSERT INTO room_worker_credentials
                (id,room_id,member_id,token_hash,created_at) VALUES (?,?,?,?,?)`)
                .run(credentialId, roomId, member.id, createHash('sha256').update(token).digest('hex'), now)
            this.db.prepare(`UPDATE room_native_task_reservations SET enrollment_credential_id=?,updated_at=?
                WHERE room_id=? AND command_id=? AND enrollment_credential_id=?`)
                .run(credentialId, now, roomId, commandId, expectedCredentialId)
            return { credentialId, token, memberId: member.id, hapiSessionId: reservation.hapiSessionId! }
        })()
    }

    nativeTaskEnrollmentInspection(namespace: string, roomId: string, commandId: string): RoomNativeEnrollmentInspectionRequest | null {
        this.requireActiveRoom(namespace, roomId)
        const reservation = this.native.assertActiveTaskAdmission(namespace, roomId, commandId)
        const issued = this.db.prepare(`SELECT enrollment_credential_id AS id FROM room_native_task_reservations
            WHERE room_id=? AND command_id=?`).get(roomId, commandId) as { id: string | null }
        if (!issued.id) return null
        const member = this.db.prepare(`SELECT * FROM room_members WHERE id=? AND room_id=?`)
            .get(reservation.memberId, roomId) as MemberRow | undefined
        const credential = this.db.prepare(`SELECT 1 FROM room_worker_credentials
            WHERE id=? AND room_id=? AND member_id=? AND revoked_at IS NULL`)
            .get(issued.id, roomId, reservation.memberId)
        if (!member || member.automation_held || !['ready', 'enrollment-needed'].includes(member.state) || !credential)
            throw new RoomConflictError('Native enrollment control or credential changed')
        return {
            binding: { namespace, roomId, commandId, memberId: reservation.memberId,
                launchNonce: reservation.launchNonce, provider: reservation.provider,
                workspace: reservation.workspace, machineId: reservation.machineId!,
                runnerGeneration: reservation.runnerGeneration!, ...(reservation.resume ? { resume: reservation.resume } : {}) },
            hapiSessionId: reservation.hapiSessionId!, nativeSessionKey: reservation.nativeSessionKey!,
            providerStoreFingerprint: reservation.providerStoreFingerprint!, credentialId: issued.id
        }
    }

    /** A secret-bearing acknowledgement or an exact live session inspection
     * can confirm enrollment. A database row alone never proves receipt. */
    activateNativeTaskEnrollment(namespace: string, roomId: string, commandId: string,
        credentialId: string, token: string, hapiSessionId: string, runnerGeneration: string): RoomMember {
        return this.confirmNativeTaskEnrollment(namespace, roomId, commandId,
            credentialId, hapiSessionId, runnerGeneration, token)
    }

    /** Only the trusted coordinator may call this after the exact session RPC
     * proves it holds the currently issued credential; no credential is resent. */
    activateInspectedNativeTaskEnrollment(namespace: string, roomId: string, commandId: string,
        credentialId: string, hapiSessionId: string, runnerGeneration: string): RoomMember {
        return this.confirmNativeTaskEnrollment(namespace, roomId, commandId,
            credentialId, hapiSessionId, runnerGeneration)
    }

    private confirmNativeTaskEnrollment(namespace: string, roomId: string, commandId: string,
        credentialId: string, hapiSessionId: string, runnerGeneration: string, token?: string): RoomMember {
        return this.db.transaction(() => {
            const room = this.requireActiveRoom(namespace, roomId)
            const reservation = this.native.assertActiveTaskAdmission(namespace, roomId, commandId)
            if (!reservation || reservation.state !== 'active' ||
                reservation.hapiSessionId !== hapiSessionId ||
                reservation.runnerGeneration !== runnerGeneration)
                throw new RoomConflictError('Native task session or Runner generation changed')
            const enrollment = this.db.prepare(`SELECT enrollment_credential_id,enrollment_epoch
                FROM room_native_task_reservations WHERE room_id=? AND command_id=?`)
                .get(roomId, commandId) as { enrollment_credential_id: string | null; enrollment_epoch: number | null }
            if (enrollment.enrollment_credential_id !== credentialId || enrollment.enrollment_epoch === null)
                throw new RoomConflictError('Native enrollment credential does not match')
            const credential = this.db.prepare(`SELECT 1 FROM room_worker_credentials WHERE id=?
                AND room_id=? AND member_id=? AND (? IS NULL OR token_hash=?) AND revoked_at IS NULL`)
                .get(credentialId, roomId, reservation.memberId,
                    token !== undefined ? createHash('sha256').update(token).digest('hex') : null,
                    token !== undefined ? createHash('sha256').update(token).digest('hex') : null)
            if (!credential) throw new RoomAuthorizationError('Native enrollment credential is invalid or revoked')
            const member = this.db.prepare(`SELECT * FROM room_members WHERE id=? AND room_id=?
                AND origin='owned' AND execution_backend='native-hapi'`)
                .get(reservation.memberId, room.id) as MemberRow | undefined
            if (!member || member.automation_held || member.control_epoch !== enrollment.enrollment_epoch)
                throw new RoomConflictError('Native member control identity changed')
            if (member.state === 'ready' && member.session_id === hapiSessionId &&
                member.machine_id === reservation.machineId) return mapMember(member)
            if (member.state !== 'enrollment-needed' || member.session_id || member.machine_id)
                throw new RoomConflictError('Native member was already enrolled differently')
            const now = Date.now()
            this.db.prepare(`UPDATE room_members SET session_id=?,machine_id=?,state='ready',
                capabilities_json=?,updated_at=? WHERE id=? AND room_id=? AND state='enrollment-needed'`)
                .run(hapiSessionId, reservation.machineId,
                    json({ message: 'exact', interrupt: 'unavailable', resume: 'unavailable', takeover: 'unavailable' }),
                    now, member.id, roomId)
            if (member.kind === 'manager' && room.manager_member_id === member.id) {
                const policyRevision = this.native.getDelegationPolicy(namespace, roomId).revision
                this.db.prepare(`INSERT INTO room_native_manager_leases
                    (room_id,member_id,credential_id,generation,control_epoch,policy_revision,state,updated_at)
                    VALUES (?,?,?,1,?,?,'active',?) ON CONFLICT(room_id) DO UPDATE SET member_id=excluded.member_id,credential_id=excluded.credential_id,generation=room_native_manager_leases.generation+1,control_epoch=excluded.control_epoch,policy_revision=excluded.policy_revision,state='active',updated_at=excluded.updated_at`)
                    .run(roomId, member.id, credentialId, member.control_epoch, policyRevision, now)
            }
            this.db.prepare('UPDATE room_rooms SET roster_version=roster_version+1 WHERE id=?').run(roomId)
            return mapMember(this.db.prepare('SELECT * FROM room_members WHERE id=?').get(member.id) as MemberRow)
        })()
    }

    setRoomDirectoryIfEmpty(namespace: string, roomId: string, userId: number, directory: string): RoomRecord {
        return this.db.transaction(() => {
            const room = this.requireActiveRoom(namespace, roomId)
            if (room.owner_user_id !== userId) throw new RoomAuthorizationError('Only the room owner can set its directory')
            if (room.directory && resolve(room.directory) !== resolve(directory)) {
                throw new RoomConflictError('Room already has a different directory', mapRoom(room))
            }
            if (!room.directory) this.db.prepare('UPDATE room_rooms SET directory=?, updated_at=? WHERE id=?').run(directory, Date.now(), roomId)
            return mapRoom(this.requireRoom(namespace, roomId))
        })()
    }

    reserveOwnedWorker(namespace: string, roomId: string, userId: number, input: RoomOwnedWorkerCreate, cwd: string):
        { worker: RoomOwnedWorker; event: RoomEvent; inserted: boolean } {
        return this.db.transaction(() => {
            const room = this.requireActiveRoom(namespace, roomId)
            if (room.owner_user_id !== userId) throw new RoomAuthorizationError('Only the room owner can start a worker')
            const prior = this.db.prepare("SELECT * FROM room_events WHERE room_id=? AND command_id=? AND kind='member_added'")
                .get(roomId, input.commandId) as EventRow | undefined
            if (prior) {
                const memberId = String(parseJson<Record<string, unknown>>(prior.payload_json).memberId)
                const worker = this.getOwnedWorker(namespace, roomId, memberId)
                if (!worker) throw new RoomConflictError('Owned worker reservation is incomplete')
                return { worker, event: mapEvent(prior), inserted: false }
            }
            const handle = roomMemberHandle({ displayName: input.displayName })
            if (this.getSnapshot(namespace, roomId).members.some(member => roomMemberHandle(member) === handle)) {
                throw new RoomConflictError(`The handle @${handle} is already in this room`)
            }
            const memberId = crypto.randomUUID(), now = Date.now()
            const key = `agent-room-worker:${roomId}:${memberId}`
            this.db.prepare(`INSERT INTO room_members
                (id, room_id, kind, origin, execution_backend, display_name, role, provider, state, capabilities_json, created_at, updated_at)
                VALUES (?, ?, 'worker', 'owned', 'legacy-wt', ?, ?, ?, 'invited', ?, ?, ?)`) 
                .run(memberId, roomId, input.displayName, input.role, input.provider,
                    json({ message: 'unavailable', interrupt: 'unavailable', resume: 'inferred', takeover: 'unavailable' }), now, now)
            this.db.prepare(`INSERT INTO room_owned_tabs
                (member_id, room_id, integration_key, provider, permission_mode, cwd, cleanup_state, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, 'provisioning', ?, ?)`)
                .run(memberId, roomId, key, input.provider, input.permissionMode, cwd, now, now)
            const event = this.insertEvent(roomId, input.commandId, humanActor(userId), 'member_added',
                { memberId, displayName: input.displayName, origin: 'owned', provider: input.provider })
            this.db.prepare('INSERT INTO room_member_read_state(member_id, room_id, read_seq) VALUES (?, ?, ?)').run(memberId, roomId, event.seq)
            this.db.prepare('UPDATE room_rooms SET roster_version=roster_version+1 WHERE id=?').run(roomId)
            return { worker: this.getOwnedWorker(namespace, roomId, memberId)!, event, inserted: true }
        })()
    }

    getOwnedWorker(namespace: string, roomId: string, memberId: string): RoomOwnedWorker | null {
        const room = this.requireRoom(namespace, roomId)
        const row = this.db.prepare('SELECT * FROM room_owned_tabs WHERE room_id=? AND member_id=?').get(roomId, memberId) as OwnedTabRow | undefined
        const member = row ? this.db.prepare('SELECT * FROM room_members WHERE id=?').get(memberId) as MemberRow | undefined : undefined
        return row && member ? { room: mapRoom(room), member: mapMember(member), integrationKey: row.integration_key,
            tabId: row.tab_id, provider: row.provider, permissionMode: row.permission_mode, cwd: row.cwd,
            generation: row.generation, cleanupState: row.cleanup_state } : null
    }

    listProvisioningOwnedWorkers(): RoomOwnedWorker[] {
        const rows = this.db.prepare(`SELECT t.room_id, t.member_id, r.namespace FROM room_owned_tabs t
            JOIN room_rooms r ON r.id=t.room_id WHERE t.cleanup_state='provisioning' AND r.lifecycle_state='active'`)
            .all() as Array<{ room_id: string; member_id: string; namespace: string }>
        return rows.flatMap(row => { const worker = this.getOwnedWorker(row.namespace, row.room_id, row.member_id); return worker ? [worker] : [] })
    }

    listOwnedWorkersNeedingOnboarding(): RoomOwnedWorker[] {
        const rows = this.db.prepare(`SELECT t.room_id, t.member_id, r.namespace FROM room_owned_tabs t
            JOIN room_rooms r ON r.id=t.room_id JOIN room_members m ON m.id=t.member_id
            WHERE t.cleanup_state='active' AND r.lifecycle_state='active' AND m.state!='removed'
            AND NOT EXISTS (SELECT 1 FROM room_events e WHERE e.room_id=t.room_id
                AND e.command_id='owned-onboarding:' || t.member_id)`)
            .all() as Array<{ room_id: string; member_id: string; namespace: string }>
        return rows.flatMap(row => { const worker = this.getOwnedWorker(row.namespace, row.room_id, row.member_id); return worker ? [worker] : [] })
    }

    listDeletingOwnedWorkers(): RoomOwnedWorker[] {
        const rows = this.db.prepare(`SELECT t.room_id, t.member_id, r.namespace FROM room_owned_tabs t
            JOIN room_rooms r ON r.id=t.room_id WHERE t.cleanup_state='deleting' AND r.lifecycle_state='active'`)
            .all() as Array<{ room_id: string; member_id: string; namespace: string }>
        return rows.flatMap(row => { const worker = this.getOwnedWorker(row.namespace, row.room_id, row.member_id); return worker ? [worker] : [] })
    }

    finishOwnedWorkerDeletion(namespace: string, roomId: string, memberId: string): void {
        this.db.transaction(() => {
            const worker = this.getOwnedWorker(namespace, roomId, memberId)
            if (!worker || worker.cleanupState !== 'deleting' || worker.member.state !== 'removed') {
                throw new RoomConflictError('Owned worker is not awaiting deletion')
            }
            this.db.prepare("UPDATE room_owned_tabs SET cleanup_state='deleted',updated_at=? WHERE member_id=? AND cleanup_state='deleting'")
                .run(Date.now(), memberId)
        })()
    }

    reserveOwnedWorkerRestart(namespace: string, roomId: string, memberId: string, userId: number,
        input: { commandId: string; expectedControlEpoch: number }): RoomOwnedWorker {
        return this.db.transaction(() => {
            const room = this.requireActiveRoom(namespace, roomId)
            if (room.owner_user_id !== userId) throw new RoomAuthorizationError('Only the room owner can restart a worker')
            const worker = this.getOwnedWorker(namespace, roomId, memberId)
            if (!worker || worker.member.kind !== 'worker' || !['active', 'provisioning'].includes(worker.cleanupState) || worker.member.state === 'removed') {
                throw new RoomConflictError('Only a Room-owned worker can be restarted')
            }
            if (worker.member.controlEpoch !== input.expectedControlEpoch) throw new RoomConflictError('Worker control changed; refresh before restarting')
            this.db.prepare("UPDATE room_owned_tabs SET cleanup_state='restarting',restart_command_id=?,restart_previous_state=?,updated_at=? WHERE member_id=? AND cleanup_state IN ('active','provisioning')")
                .run(input.commandId, worker.cleanupState, Date.now(), memberId)
            return this.getOwnedWorker(namespace, roomId, memberId)!
        })()
    }

    listOwnedWorkerRestartIntents(namespace: string, roomId: string, userId: number):
        Array<{ memberId: string; displayName: string; restartCommandId: string; generation: number; tabId: string | null }> {
        const room = this.requireRoom(namespace, roomId)
        if (room.owner_user_id !== userId) throw new RoomAuthorizationError('Only the room owner can inspect worker restart intents')
        return this.db.prepare(`SELECT t.member_id memberId,m.display_name displayName,
            t.restart_command_id restartCommandId,t.generation,t.tab_id tabId
            FROM room_owned_tabs t JOIN room_members m ON m.id=t.member_id
            WHERE t.room_id=? AND t.cleanup_state='restarting' ORDER BY t.updated_at`)
            .all(roomId) as Array<{ memberId: string; displayName: string; restartCommandId: string; generation: number; tabId: string | null }>
    }

    preflightOwnedWorkerRestartClear(namespace: string, roomId: string, memberId: string, userId: number,
        input: { commandId: string; expectedRestartCommandId: string; expectedGeneration: number }):
        { worker: RoomOwnedWorker; event: RoomEvent; inserted: false } | { worker: RoomOwnedWorker; event: null; inserted: true } {
        const room = this.requireActiveRoom(namespace, roomId)
        if (room.owner_user_id !== userId) throw new RoomAuthorizationError('Only the room owner can clear a worker restart intent')
        const prior = this.db.prepare('SELECT * FROM room_events WHERE room_id=? AND command_id=?').get(roomId, input.commandId) as EventRow | undefined
        const worker = this.getOwnedWorker(namespace, roomId, memberId)
        if (prior) {
            const payload = parseJson<Record<string, unknown>>(prior.payload_json)
            if (prior.kind !== 'member_controlled' || payload.action !== 'clear-restart-intent' ||
                payload.memberId !== memberId || payload.restartCommandId !== input.expectedRestartCommandId ||
                payload.generation !== input.expectedGeneration || !worker) throw new RoomConflictError('Command ID was already used for another room action')
            return { worker, event: mapEvent(prior), inserted: false }
        }
        if (!worker || worker.cleanupState !== 'restarting' || worker.member.state === 'removed' || !worker.tabId ||
            worker.generation !== input.expectedGeneration) throw new RoomConflictError('Worker restart intent changed; inspect the terminal again')
        const row = this.db.prepare('SELECT restart_command_id FROM room_owned_tabs WHERE member_id=?').get(memberId) as { restart_command_id: string }
        if (row.restart_command_id !== input.expectedRestartCommandId) throw new RoomConflictError('Worker restart intent changed; inspect the terminal again')
        if (this.db.prepare('SELECT 1 FROM room_terminal_control_leases WHERE tab_id=?').get(worker.tabId)) {
            throw new RoomConflictError('Terminal control is active or awaiting confirmation; release it before clearing restart')
        }
        return { worker, event: null, inserted: true }
    }

    clearOwnedWorkerRestartIntent(namespace: string, roomId: string, memberId: string, userId: number,
        input: { commandId: string; expectedRestartCommandId: string; expectedGeneration: number }):
        { worker: RoomOwnedWorker; event: RoomEvent; inserted: boolean } {
        return this.db.transaction(() => {
            const check = this.preflightOwnedWorkerRestartClear(namespace, roomId, memberId, userId, input)
            if (!check.inserted) return check as { worker: RoomOwnedWorker; event: RoomEvent; inserted: false }
            this.db.prepare(`UPDATE room_owned_tabs SET cleanup_state=restart_previous_state,generation=generation+1,
                restart_command_id=NULL,restart_previous_state=NULL,updated_at=?
                WHERE member_id=? AND cleanup_state='restarting' AND generation=? AND restart_command_id=?`)
                .run(Date.now(), memberId, input.expectedGeneration, input.expectedRestartCommandId)
            const event = this.insertEvent(roomId, input.commandId, humanActor(userId), 'member_controlled', {
                memberId, action: 'clear-restart-intent', restartCommandId: input.expectedRestartCommandId,
                generation: input.expectedGeneration, fencedGeneration: input.expectedGeneration + 1,
                result: 'Web Terminal fenced next generation; no agent running'
            })
            return { worker: this.getOwnedWorker(namespace, roomId, memberId)!, event, inserted: true }
        })()
    }

    releaseRejectedOwnedWorkerRestart(namespace: string, roomId: string, memberId: string, commandId: string): void {
        this.db.transaction(() => {
            this.requireActiveRoom(namespace, roomId)
            this.db.prepare("UPDATE room_owned_tabs SET cleanup_state=restart_previous_state,restart_command_id=NULL,restart_previous_state=NULL,updated_at=? WHERE member_id=? AND restart_command_id=? AND cleanup_state='restarting'")
                .run(Date.now(), memberId, commandId)
        })()
    }

    beginOwnedWorkerRestart(namespace: string, roomId: string, memberId: string, userId: number,
        input: { commandId: string; expectedControlEpoch: number }): { worker: RoomOwnedWorker; event: RoomEvent; inserted: boolean } {
        return this.db.transaction(() => {
            const room = this.requireActiveRoom(namespace, roomId)
            if (room.owner_user_id !== userId) throw new RoomAuthorizationError('Only the room owner can restart a worker')
            const prior = this.db.prepare('SELECT * FROM room_events WHERE room_id=? AND command_id=?').get(roomId, input.commandId) as EventRow | undefined
            if (prior) return { worker: this.getOwnedWorker(namespace, roomId, memberId)!, event: mapEvent(prior), inserted: false }
            const worker = this.getOwnedWorker(namespace, roomId, memberId)
            if (!worker || worker.member.kind !== 'worker' || worker.cleanupState !== 'restarting' || worker.member.state === 'removed') {
                throw new RoomConflictError('Only a Room-owned worker can be restarted')
            }
            const restartIntent = this.db.prepare('SELECT restart_command_id FROM room_owned_tabs WHERE member_id=?').get(memberId) as { restart_command_id: string | null }
            if (restartIntent.restart_command_id !== input.commandId) throw new RoomConflictError('Worker restart intent changed; inspect the terminal')
            if (worker.member.controlEpoch !== input.expectedControlEpoch) throw new RoomConflictError('Worker control changed; refresh before restarting')
            const now = Date.now()
            this.db.prepare("UPDATE room_worker_credentials SET revoked_at=? WHERE member_id=? AND revoked_at IS NULL").run(now, memberId)
            this.db.prepare("UPDATE room_deliveries SET state='canceled',last_error='Worker restarted by owner',updated_at=? WHERE member_id=? AND state='pending'")
                .run(now, memberId)
            this.db.prepare("UPDATE room_claude_questions SET state='expired',answer=NULL,updated_at=? WHERE member_id=? AND state IN ('pending','answered')")
                .run(now, memberId)
            this.db.prepare('DELETE FROM room_claude_bindings WHERE member_id=?').run(memberId)
            this.db.prepare("UPDATE room_owned_tabs SET tab_id=NULL,generation=generation+1,cleanup_state='provisioning',restart_command_id=NULL,restart_previous_state=NULL,updated_at=? WHERE member_id=?")
                .run(now, memberId)
            this.db.prepare("UPDATE room_members SET machine_id=NULL,state='invited',control_epoch=control_epoch+1,updated_at=? WHERE id=?")
                .run(now, memberId)
            const event = this.insertEvent(roomId, input.commandId, humanActor(userId), 'member_controlled',
                { memberId, action: 'restart', generation: worker.generation + 1 })
            this.db.prepare('UPDATE room_rooms SET roster_version=roster_version+1 WHERE id=?').run(roomId)
            return { worker: this.getOwnedWorker(namespace, roomId, memberId)!, event, inserted: true }
        })()
    }

    findOwnedWorkerRestart(namespace: string, roomId: string, memberId: string, commandId: string):
        { worker: RoomOwnedWorker; event: RoomEvent; inserted: false } | null {
        this.requireRoom(namespace, roomId)
        const row = this.db.prepare("SELECT * FROM room_events WHERE room_id=? AND command_id=? AND kind='member_controlled'")
            .get(roomId, commandId) as EventRow | undefined
        if (!row || parseJson<Record<string, unknown>>(row.payload_json).action !== 'restart' ||
            parseJson<Record<string, unknown>>(row.payload_json).memberId !== memberId) return null
        const worker = this.getOwnedWorker(namespace, roomId, memberId)
        return worker ? { worker, event: mapEvent(row), inserted: false } : null
    }

    createOwnedWorkerProvisioningCredential(namespace: string, roomId: string, memberId: string): string {
        return this.db.transaction(() => {
            this.requireActiveRoom(namespace, roomId)
            const worker = this.getOwnedWorker(namespace, roomId, memberId)
            if (!worker || worker.cleanupState !== 'provisioning' || worker.member.state === 'removed') {
                throw new RoomConflictError('Worker is not awaiting provisioning')
            }
            const token = `room_${randomBytes(32).toString('base64url')}`
            this.db.prepare('INSERT INTO room_worker_credentials(id, room_id, member_id, token_hash, created_at) VALUES (?, ?, ?, ?, ?)')
                .run(crypto.randomUUID(), roomId, memberId, createHash('sha256').update(token).digest('hex'), Date.now())
            return token
        })()
    }

    bindOwnedWorkerProvisioningTab(namespace: string, roomId: string, memberId: string, tabId: string): RoomOwnedWorker {
        return this.db.transaction(() => {
            this.requireActiveRoom(namespace, roomId)
            const worker = this.getOwnedWorker(namespace, roomId, memberId)
            if (!worker || worker.cleanupState !== 'provisioning' || worker.member.state === 'removed') {
                throw new RoomConflictError('Worker provisioning is no longer active')
            }
            if (!/^tab-[a-z0-9]{12}$/.test(tabId)) throw new RoomValidationError('Invalid Web Terminal tab ID')
            if (worker.tabId && worker.tabId !== tabId) throw new RoomConflictError('Web Terminal returned a different tab for the same worker')
            const now = Date.now(), machineId = `web-terminal:${tabId}`
            this.db.prepare("UPDATE room_owned_tabs SET tab_id=?,updated_at=? WHERE member_id=? AND cleanup_state='provisioning'")
                .run(tabId, now, memberId)
            this.db.prepare("UPDATE room_members SET machine_id=?,execution_backend='legacy-wt',updated_at=? WHERE id=? AND state!='removed'")
                .run(machineId, now, memberId)
            return this.getOwnedWorker(namespace, roomId, memberId)!
        })()
    }

    completeOwnedWorkerProvisioning(namespace: string, roomId: string, memberId: string, tabId: string): RoomOwnedWorker {
        return this.db.transaction(() => {
            this.requireActiveRoom(namespace, roomId)
            const worker = this.getOwnedWorker(namespace, roomId, memberId)
            if (!worker || worker.cleanupState !== 'provisioning' || worker.member.state === 'removed') {
                throw new RoomConflictError('Worker provisioning is no longer active')
            }
            if (!/^tab-[a-z0-9]{12}$/.test(tabId)) throw new RoomValidationError('Invalid Web Terminal tab ID')
            if (worker.tabId !== tabId || worker.member.machineId !== `web-terminal:${tabId}`) {
                throw new RoomConflictError('Worker tab was not bound before the TUI started')
            }
            const now = Date.now(), machineId = `web-terminal:${tabId}`
            this.db.prepare("UPDATE room_owned_tabs SET tab_id=?,cleanup_state='active',updated_at=? WHERE member_id=? AND cleanup_state='provisioning'")
                .run(tabId, now, memberId)
            this.db.prepare("UPDATE room_members SET machine_id=?,state='ready',capabilities_json=?,updated_at=? WHERE id=? AND state!='removed'")
                .run(machineId, json({ message: 'inferred', interrupt: 'unavailable', resume: 'exact', takeover: 'exact' }), now, memberId)
            this.db.prepare('UPDATE room_rooms SET roster_version=roster_version+1 WHERE id=?').run(roomId)
            return this.getOwnedWorker(namespace, roomId, memberId)!
        })()
    }

    removeMember(namespace: string, roomId: string, memberId: string, userId: number, input: RoomMemberRemove): { member: RoomMember; event: RoomEvent; inserted: boolean } {
        return this.db.transaction(() => {
            const prior = this.db.prepare('SELECT * FROM room_events WHERE room_id=? AND command_id=?').get(roomId, input.commandId) as EventRow | undefined
            if (prior) return { member: mapMember(this.db.prepare('SELECT * FROM room_members WHERE id=?').get(memberId) as MemberRow), event: mapEvent(prior), inserted: false }
            const room = this.requireActiveRoom(namespace, roomId)
            if (room.owner_user_id !== userId) throw new RoomAuthorizationError('Only the room owner can remove a coworker')
            const member = this.db.prepare("SELECT * FROM room_members WHERE id=? AND room_id=? AND kind='worker' AND state!='removed'").get(memberId, roomId) as MemberRow | undefined
            if (!member) throw new RoomNotFoundError('Room coworker not found')
            if (member.origin === 'owned' && member.execution_backend !== 'legacy-wt')
                throw new RoomConflictError('Native or unknown worker removal needs an exact backend stop transaction')
            if (this.db.prepare("SELECT 1 FROM room_owned_tabs WHERE member_id=? AND cleanup_state='restarting'").get(memberId)) {
                throw new RoomConflictError('Worker restart outcome is unresolved; clear it before removing the member')
            }
            const now = Date.now()
            this.db.prepare("UPDATE room_members SET state='removed', automation_held=1, control_epoch=control_epoch+1, updated_at=? WHERE id=?").run(now, memberId)
            if (member.origin === 'owned') {
                this.db.prepare("UPDATE room_owned_tabs SET cleanup_state='deleting',updated_at=? WHERE member_id=? AND cleanup_state IN ('provisioning','active')")
                    .run(now, memberId)
            }
            this.db.prepare('UPDATE room_worker_credentials SET revoked_at=? WHERE member_id=? AND revoked_at IS NULL').run(now, memberId)
            this.db.prepare("UPDATE room_deliveries SET state='canceled', last_error='Coworker removed from room', updated_at=? WHERE member_id=? AND state='pending'").run(now, memberId)
            this.db.prepare("UPDATE room_claude_questions SET state='expired', answer=NULL, updated_at=? WHERE member_id=? AND state IN ('pending','answered')").run(now, memberId)
            this.db.prepare("UPDATE room_native_prompts SET state='expired',decision=NULL,updated_at=? WHERE member_id=? AND state IN ('pending','answered')").run(now, memberId)
            this.db.prepare('DELETE FROM room_claude_bindings WHERE member_id=?').run(memberId)
            this.db.prepare('DELETE FROM room_codex_bindings WHERE member_id=?').run(memberId)
            this.db.prepare('DELETE FROM room_codex_enrollments WHERE member_id=?').run(memberId)
            this.db.prepare("UPDATE room_codex_questions SET state='expired',updated_at=? WHERE member_id=? AND state IN ('pending','submitting')").run(now, memberId)
            this.db.prepare("UPDATE room_native_prompts SET state='expired',decision=NULL,updated_at=? WHERE member_id=? AND state IN ('pending','answered')").run(now, memberId)
            const event = this.insertEvent(roomId, input.commandId, humanActor(userId), 'member_removed', { memberId, displayName: member.display_name })
            this.db.prepare('UPDATE room_rooms SET roster_version=roster_version+1 WHERE id=?').run(roomId)
            return { member: mapMember(this.db.prepare('SELECT * FROM room_members WHERE id=?').get(memberId) as MemberRow), event, inserted: true }
        })()
    }

    renameMember(namespace: string, roomId: string, memberId: string, userId: number, input: RoomMemberRename): { member: RoomMember; event: RoomEvent; inserted: boolean } {
        return this.db.transaction(() => {
            const prior = this.db.prepare('SELECT * FROM room_events WHERE room_id=? AND command_id=?').get(roomId, input.commandId) as EventRow | undefined
            if (prior) return { member: mapMember(this.db.prepare('SELECT * FROM room_members WHERE id=?').get(memberId) as MemberRow), event: mapEvent(prior), inserted: false }
            const room = this.requireRoom(namespace, roomId)
            if (room.owner_user_id !== userId) throw new RoomAuthorizationError('Only the room owner can rename a coworker')
            const member = this.db.prepare("SELECT * FROM room_members WHERE id=? AND room_id=? AND kind='worker' AND state!='removed'").get(memberId, roomId) as MemberRow | undefined
            if (!member) throw new RoomNotFoundError('Room coworker not found')
            const handle = roomMemberHandle({ displayName: input.displayName })
            if (this.getSnapshot(namespace, roomId).members.some(other => other.id !== memberId && roomMemberHandle(other) === handle)) {
                throw new RoomConflictError(`The handle @${handle} is already in this room`)
            }
            if (member.display_name === input.displayName) throw new RoomValidationError('The coworker already has that name')
            this.db.prepare('UPDATE room_members SET display_name=?, updated_at=? WHERE id=?').run(input.displayName, Date.now(), memberId)
            const event = this.insertEvent(roomId, input.commandId, humanActor(userId), 'member_renamed', { memberId, from: member.display_name, displayName: input.displayName })
            this.db.prepare('UPDATE room_rooms SET roster_version=roster_version+1 WHERE id=?').run(roomId)
            return { member: mapMember(this.db.prepare('SELECT * FROM room_members WHERE id=?').get(memberId) as MemberRow), event, inserted: true }
        })()
    }

    controlMember(namespace: string, roomId: string, memberId: string, userId: number, input: { commandId: string; expectedControlEpoch: number; action: 'hold' | 'takeover' | 'release' | 'interrupt' }): { member: RoomMember; event: RoomEvent; inserted: boolean } {
        return this.db.transaction(() => {
            const prior = this.db.prepare('SELECT * FROM room_events WHERE room_id=? AND command_id=?').get(roomId, input.commandId) as EventRow | undefined
            if (prior) return { member: mapMember(this.db.prepare('SELECT * FROM room_members WHERE id=?').get(memberId) as MemberRow), event: mapEvent(prior), inserted: false }
            const room = this.requireRoom(namespace, roomId)
            if (room.owner_user_id !== userId) throw new RoomAuthorizationError('Only the room owner can control a coworker')
            const member = this.db.prepare('SELECT * FROM room_members WHERE id=? AND room_id=?').get(memberId, roomId) as MemberRow | undefined
            if (!member) throw new RoomNotFoundError('Room member not found')
            if (member.control_epoch !== input.expectedControlEpoch) throw new RoomConflictError('Control epoch conflict', mapMember(member))
            const nextEpoch = member.control_epoch + 1, hold = input.action === 'hold' || input.action === 'takeover' ? 1 : input.action === 'release' ? 0 : member.automation_held
            const nextState = input.action === 'release' ? 'ready' : hold === 1 ? 'held' : member.state
            const now = Date.now()
            this.db.prepare('UPDATE room_members SET control_epoch=?, automation_held=?, state=?, updated_at=? WHERE id=?')
                .run(nextEpoch, hold, nextState, now, memberId)
            this.db.prepare('DELETE FROM room_codex_bindings WHERE member_id=?').run(memberId)
            this.db.prepare('DELETE FROM room_codex_enrollments WHERE member_id=?').run(memberId)
            this.db.prepare("UPDATE room_codex_questions SET state='expired',updated_at=? WHERE member_id=? AND state IN ('pending','submitting')").run(now, memberId)
            if (hold === 1) this.db.prepare("UPDATE room_deliveries SET state='canceled', last_error='Canceled by human control', updated_at=? WHERE member_id=? AND state='pending'").run(now, memberId)
            const event = this.insertEvent(roomId, input.commandId, humanActor(userId), 'member_controlled', { memberId, action: input.action, controlEpoch: nextEpoch })
            if (nextState !== member.state) this.db.prepare('UPDATE room_rooms SET roster_version=roster_version+1 WHERE id=?').run(roomId)
            return { member: mapMember(this.db.prepare('SELECT * FROM room_members WHERE id=?').get(memberId) as MemberRow), event, inserted: true }
        })()
    }

    createWorkerCredential(namespace: string, roomId: string, memberId: string, userId: number): { token: string; memberId: string; roomId: string } {
        return this.db.transaction(() => {
            const room = this.requireActiveRoom(namespace, roomId)
            if (room.owner_user_id !== userId) throw new RoomAuthorizationError('Only the room owner can create a worker credential')
            const member = this.db.prepare("SELECT id,execution_backend FROM room_members WHERE id=? AND room_id=? AND kind='worker' AND state!='removed'").get(memberId, roomId) as
                { id: string; execution_backend: string } | undefined
            if (!member) throw new RoomNotFoundError('Room worker not found')
            if (member.execution_backend === 'native-hapi')
                throw new RoomConflictError('Native worker credentials require exact session enrollment')
            const token = `room_${randomBytes(32).toString('base64url')}`
            this.db.prepare('UPDATE room_worker_credentials SET revoked_at=? WHERE member_id=? AND revoked_at IS NULL').run(Date.now(), memberId)
            this.db.prepare('INSERT INTO room_worker_credentials(id, room_id, member_id, token_hash, created_at) VALUES (?, ?, ?, ?, ?)')
                .run(crypto.randomUUID(), roomId, memberId, createHash('sha256').update(token).digest('hex'), Date.now())
            return { token, memberId, roomId }
        })()
    }

    createManagerCredential(namespace: string, roomId: string, preserveExisting = false,
        launchCommandId?: string): { id: string; token: string; memberId: string; roomId: string } {
        return this.db.transaction(() => {
            const room = this.requireActiveRoom(namespace, roomId)
            const member = this.db.prepare("SELECT id FROM room_members WHERE id=? AND room_id=? AND kind='manager' AND state!='removed'").get(room.manager_member_id, roomId) as { id: string } | undefined
            if (!member) throw new RoomNotFoundError('Room manager not found')
            const token = `room_${randomBytes(32).toString('base64url')}`
            const now = Date.now()
            const id = crypto.randomUUID()
            if (launchCommandId) {
                if (!preserveExisting) throw new RoomConflictError('Manager launch credential must preserve the prior credential until outcome is known')
                const changed = this.db.prepare(`UPDATE room_manager_launch_requests SET credential_id=?,updated_at=?
                    WHERE room_id=? AND command_id=? AND state='reserved' AND credential_id IS NULL`)
                    .run(id, now, roomId, launchCommandId)
                if (changed.changes !== 1) throw new RoomConflictError('Manager launch credential is already bound or no longer reserved')
            }
            if (!preserveExisting) this.db.prepare('UPDATE room_worker_credentials SET revoked_at=? WHERE member_id=? AND revoked_at IS NULL').run(now, member.id)
            this.db.prepare('INSERT INTO room_worker_credentials(id, room_id, member_id, token_hash, created_at) VALUES (?, ?, ?, ?, ?)')
                .run(id, roomId, member.id, createHash('sha256').update(token).digest('hex'), now)
            return { id, token, memberId: member.id, roomId }
        })()
    }

    activateManagerCredential(namespace: string, roomId: string, id: string): void {
        this.db.transaction(() => {
            const room = this.requireActiveRoom(namespace, roomId)
            const current = this.db.prepare('SELECT 1 FROM room_worker_credentials WHERE id=? AND room_id=? AND member_id=? AND revoked_at IS NULL')
                .get(id, roomId, room.manager_member_id)
            if (!current) throw new RoomConflictError('Manager credential is no longer current')
            this.db.prepare('UPDATE room_worker_credentials SET revoked_at=? WHERE room_id=? AND member_id=? AND id!=? AND revoked_at IS NULL')
                .run(Date.now(), roomId, room.manager_member_id, id)
        })()
    }

    revokeManagerLaunchCredential(namespace: string, roomId: string, id: string): void {
        const room = this.requireRoom(namespace, roomId)
        this.db.prepare('UPDATE room_worker_credentials SET revoked_at=? WHERE id=? AND room_id=? AND member_id=? AND revoked_at IS NULL')
            .run(Date.now(), id, roomId, room.manager_member_id)
    }

    reserveManagerLaunch(namespace: string, roomId: string, userId: number, commandId: string,
        action: 'start' | 'restart'): ManagerLaunch & { inserted: boolean } {
        return this.db.transaction(() => {
            const room = this.requireActiveRoom(namespace, roomId)
            if (room.owner_user_id !== userId) throw new RoomAuthorizationError('Only the room owner can start Manager')
            const prior = this.db.prepare('SELECT * FROM room_manager_launch_requests WHERE room_id=? AND command_id=?')
                .get(roomId, commandId) as ManagerLaunchRow | undefined
            if (prior) {
                if (prior.action !== action) throw new RoomConflictError('Manager launch command was used for a different action')
                return { ...mapManagerLaunch(prior), inserted: false }
            }
            const active = this.db.prepare("SELECT 1 FROM room_manager_launch_requests WHERE room_id=? AND state IN ('reserved','unknown')")
                .get(roomId)
            if (active) throw new RoomConflictError('An earlier Manager launch is unresolved; inspect Web Terminal before another paid start')
            const member = this.db.prepare('SELECT * FROM room_members WHERE id=? AND room_id=?').get(room.manager_member_id, roomId) as MemberRow | undefined
            if (!member) throw new RoomNotFoundError('Room manager not found')
            if (action === 'start' && member.machine_id) throw new RoomConflictError('Manager already has a terminal; use Restart after it is offline')
            if (action === 'restart' && (!member.machine_id?.startsWith('web-terminal:') || member.state !== 'offline')) {
                throw new RoomConflictError('Manager must be bound to an offline Web Terminal tab before restart')
            }
            const owned = this.db.prepare('SELECT generation,tab_id FROM room_owned_tabs WHERE room_id=? AND member_id=? AND integration_key=?')
                .get(roomId, member.id, `agent-room-manager:${roomId}`) as { generation: number; tab_id: string | null } | undefined
            if (!owned) throw new RoomConflictError('Manager ownership record is unavailable')
            const expectedTabId = action === 'restart' ? member.machine_id!.slice('web-terminal:'.length) : null
            if (action === 'restart' && owned.tab_id !== expectedTabId) throw new RoomConflictError('Manager tab ownership changed; inspect Web Terminal')
            const generation = action === 'restart' ? owned.generation + 1 : owned.generation
            const now = Date.now()
            this.db.prepare('UPDATE room_owned_tabs SET generation=?, updated_at=? WHERE room_id=? AND member_id=?')
                .run(generation, now, roomId, member.id)
            this.db.prepare(`INSERT INTO room_manager_launch_requests
                (room_id,command_id,action,generation,expected_tab_id,state,created_at,updated_at)
                VALUES (?,?,?,?,?,'reserved',?,?)`).run(roomId, commandId, action, generation, expectedTabId, now, now)
            return { commandId, action, generation, expectedTabId, state: 'reserved' as const, tabId: null, inserted: true }
        })()
    }

    finishManagerLaunch(namespace: string, roomId: string, commandId: string,
        state: 'launched' | 'failed' | 'unknown', tabId: string | null = null): ManagerLaunch {
        return this.db.transaction(() => {
            this.requireRoom(namespace, roomId)
            const changed = this.db.prepare(`UPDATE room_manager_launch_requests SET state=?,tab_id=?,updated_at=?
                WHERE room_id=? AND command_id=? AND state='reserved'`).run(state, tabId, Date.now(), roomId, commandId)
            if (changed.changes !== 1) throw new RoomConflictError('Manager launch is no longer reserved')
            const row = this.db.prepare('SELECT * FROM room_manager_launch_requests WHERE room_id=? AND command_id=?')
                .get(roomId, commandId) as ManagerLaunchRow
            return mapManagerLaunch(row)
        })()
    }

    unknownManagerLaunch(namespace: string, roomId: string, userId: number): ManagerLaunch | null {
        const room = this.requireRoom(namespace, roomId)
        if (room.owner_user_id !== userId) throw new RoomAuthorizationError('Only the owner can inspect Manager launch')
        const row = this.db.prepare("SELECT * FROM room_manager_launch_requests WHERE room_id=? AND state='unknown' ORDER BY updated_at DESC LIMIT 1")
            .get(roomId) as ManagerLaunchRow | undefined
        return row ? mapManagerLaunch(row) : null
    }

    replayedUnknownManagerResolution(namespace: string, roomId: string, userId: number,
        commandId: string): { state: 'launched' | 'failed'; tabId: string | null } | null {
        const room = this.requireRoom(namespace, roomId)
        if (room.owner_user_id !== userId) throw new RoomAuthorizationError('Only the owner can inspect Manager launch')
        const row = this.db.prepare('SELECT * FROM room_events WHERE room_id=? AND command_id=?')
            .get(roomId, commandId) as EventRow | undefined
        if (!row) return null
        const payload = parseJson<Record<string, unknown>>(row.payload_json)
        if (row.kind !== 'room_termination_updated' ||
            !['manager-launch-launched', 'manager-launch-failed'].includes(String(payload.state)))
            throw new RoomConflictError('Resolution command ID was used for another action')
        return { state: payload.state === 'manager-launch-launched' ? 'launched' : 'failed',
            tabId: typeof payload.tabId === 'string' ? payload.tabId : null }
    }

    resolveUnknownManagerLaunch(namespace: string, roomId: string, userId: number, launchCommandId: string,
        resolutionCommandId: string, state: 'launched' | 'failed', tabId: string | null): RoomEvent {
        return this.db.transaction(() => {
            const room = this.requireRoom(namespace, roomId)
            if (room.owner_user_id !== userId) throw new RoomAuthorizationError('Only the owner can resolve Manager launch')
            if (room.lifecycle_state !== 'active' && room.lifecycle_state !== 'deleted')
                throw new RoomConflictError('Manager launch cannot be resolved while Room cleanup is active')
            const prior = this.db.prepare('SELECT * FROM room_events WHERE room_id=? AND command_id=?')
                .get(roomId, resolutionCommandId) as EventRow | undefined
            if (prior) {
                const payload = parseJson<Record<string, unknown>>(prior.payload_json)
                if (prior.kind !== 'room_termination_updated' || payload.launchCommandId !== launchCommandId ||
                    payload.state !== `manager-launch-${state}` || payload.tabId !== tabId)
                    throw new RoomConflictError('Resolution command ID was used for another action')
                return mapEvent(prior)
            }
            const launch = this.db.prepare("SELECT * FROM room_manager_launch_requests WHERE room_id=? AND command_id=? AND state='unknown'")
                .get(roomId, launchCommandId) as ManagerLaunchRow | undefined
            if (!launch) throw new RoomConflictError('Manager launch is no longer unknown')
            const issued = launch.credential_id ? this.db.prepare(`SELECT id FROM room_worker_credentials
                WHERE id=? AND room_id=? AND member_id=? AND revoked_at IS NULL`)
                .get(launch.credential_id, roomId, room.manager_member_id) as { id: string } | undefined : undefined
            if (launch.credential_id && !issued)
                throw new RoomConflictError('Manager launch credential identity is uncertain')
            if (state === 'launched' && !issued)
                throw new RoomConflictError('Manager launch credential was never bound')
            if (state === 'launched') {
                if (!tabId || !/^tab-[a-z0-9]{12}$/.test(tabId) ||
                    (launch.action === 'restart' && launch.expected_tab_id !== tabId))
                    throw new RoomConflictError('Exact Manager tab identity was not proven')
                const collision = this.db.prepare("SELECT 1 FROM room_members WHERE machine_id=? AND id!=? AND state!='removed'")
                    .get(`web-terminal:${tabId}`, room.manager_member_id)
                if (collision) throw new RoomConflictError('Manager tab is bound to another member')
                const owned = this.db.prepare("UPDATE room_owned_tabs SET tab_id=?,cleanup_state='active',updated_at=? WHERE room_id=? AND member_id=? AND generation=?")
                    .run(tabId, Date.now(), roomId, room.manager_member_id, launch.generation)
                if (owned.changes !== 1) throw new RoomConflictError('Manager owned-tab generation changed')
                this.db.prepare("UPDATE room_members SET machine_id=?,execution_backend='legacy-wt',state='ready',updated_at=? WHERE id=? AND room_id=?")
                    .run(`web-terminal:${tabId}`, Date.now(), room.manager_member_id, roomId)
                this.db.prepare('UPDATE room_rooms SET roster_version=roster_version+1 WHERE id=?').run(roomId)
                this.db.prepare('UPDATE room_worker_credentials SET revoked_at=? WHERE room_id=? AND member_id=? AND id!=? AND revoked_at IS NULL')
                    .run(Date.now(), roomId, room.manager_member_id, issued!.id)
            } else if (issued) {
                this.db.prepare('UPDATE room_worker_credentials SET revoked_at=? WHERE id=? AND revoked_at IS NULL')
                    .run(Date.now(), issued.id)
            }
            const changed = this.db.prepare("UPDATE room_manager_launch_requests SET state=?,tab_id=?,updated_at=? WHERE room_id=? AND command_id=? AND state='unknown'")
                .run(state, tabId, Date.now(), roomId, launchCommandId)
            if (changed.changes !== 1) throw new RoomConflictError('Manager launch changed while resolving')
            return this.insertEvent(roomId, resolutionCommandId, humanActor(userId), 'room_termination_updated',
                { state: `manager-launch-${state}`, launchCommandId, tabId, processStopped: false })
        })()
    }

    attachManagerTerminal(namespace: string, roomId: string, machineId: string): RoomMember {
        return this.db.transaction(() => {
            const room = this.requireActiveRoom(namespace, roomId)
            if (!machineId.startsWith('web-terminal:')) throw new RoomValidationError('Manager terminal must be a Web Terminal tab')
            const collision = this.db.prepare("SELECT id FROM room_members WHERE machine_id=? AND id!=? AND state!='removed'").get(machineId, room.manager_member_id)
            if (collision) throw new RoomConflictError('That Web Terminal tab already belongs to another room member', collision)
            const now = Date.now()
            this.db.prepare(`UPDATE room_members SET display_name='Manager', role='Room coordinator in Web Terminal',
                provider='codex', machine_id=?, state='ready', capabilities_json=?, updated_at=? WHERE id=? AND room_id=?`)
                .run(machineId, json({ message: 'exact', interrupt: 'unavailable', resume: 'exact', takeover: 'unavailable' }), now, room.manager_member_id, roomId)
            this.db.prepare('UPDATE room_owned_tabs SET tab_id=?,updated_at=? WHERE room_id=? AND member_id=?')
                .run(machineId.slice('web-terminal:'.length), now, roomId, room.manager_member_id)
            this.db.prepare('UPDATE room_rooms SET roster_version=roster_version+1 WHERE id=?').run(roomId)
            return mapMember(this.db.prepare('SELECT * FROM room_members WHERE id=?').get(room.manager_member_id) as MemberRow)
        })()
    }

    listManagerRooms(): Array<{ namespace: string; roomId: string }> {
        return (this.db.prepare("SELECT namespace, id FROM room_rooms WHERE lifecycle_state='active' ORDER BY created_at").all() as Array<{ namespace: string; id: string }>)
            .map(row => ({ namespace: row.namespace, roomId: row.id }))
    }

    isManagerMachineId(machineId: string | null | undefined): boolean {
        if (!machineId) return false
        return Boolean(this.db.prepare("SELECT 1 FROM room_members WHERE kind='manager' AND machine_id=? AND state!='removed' LIMIT 1").get(machineId))
    }

    isMachineOccupied(machineId: string | null | undefined): boolean {
        if (!machineId) return false
        return Boolean(this.db.prepare("SELECT 1 FROM room_members WHERE machine_id=? AND state!='removed' LIMIT 1").get(machineId))
    }

    nativeSessionRoomOwner(namespace:string,sessionId:string):number|null {
        const row=this.db.prepare(`SELECT room.owner_user_id FROM room_native_task_reservations r
            JOIN room_rooms room ON room.id=r.room_id WHERE room.namespace=? AND r.hapi_session_id=? LIMIT 1`).get(namespace,sessionId) as {owner_user_id:number}|undefined
        return row?.owner_user_id??null
    }

    nativeSessionBelongsToMember(namespace:string,roomId:string,memberId:string,sessionId:string):boolean {
        return Boolean(this.db.prepare(`SELECT 1 FROM room_native_task_reservations r
            JOIN room_rooms room ON room.id=r.room_id
            WHERE room.namespace=? AND r.room_id=? AND r.member_id=? AND r.hapi_session_id=? LIMIT 1`)
            .get(namespace,roomId,memberId,sessionId))
    }

    transferManager(namespace: string, roomId: string, userId: number, raw: RoomManagerTransfer) {
        const input = RoomManagerTransferSchema.parse(raw)
        return this.db.transaction(() => {
            const room = this.requireActiveRoom(namespace, roomId)
            if (room.owner_user_id !== userId) throw new RoomAuthorizationError('Room owner required')
            const prior = this.db.prepare('SELECT * FROM room_events WHERE room_id=? AND command_id=?')
                .get(roomId, input.commandId) as EventRow | undefined
            if (prior) {
                const payload = parseJson<Record<string, unknown>>(prior.payload_json)
                if (prior.kind !== 'manager_transferred' || prior.actor_id !== `human:${userId}` ||
                    JSON.stringify(payload.request) !== JSON.stringify(input))
                    throw new RoomConflictError('Transfer command was already used for a different request')
                return { snapshot: this.getSnapshot(namespace, roomId), event: mapEvent(prior), inserted: false }
            }
            if (room.manager_member_id !== input.expectedManagerId || room.roster_version !== input.expectedRosterVersion)
                throw new RoomConflictError('Room members changed. Refresh before transferring Manager.')
            const old = this.db.prepare('SELECT * FROM room_members WHERE room_id=? AND id=?')
                .get(roomId, room.manager_member_id) as MemberRow
            const target = this.db.prepare('SELECT * FROM room_members WHERE room_id=? AND id=?')
                .get(roomId, input.memberId) as MemberRow | undefined
            const profile = target && this.native.getAgentProfile(namespace, roomId, target.id)
            if (!target || target.id === old.id || target.kind !== 'worker' || target.origin !== 'owned' ||
                target.execution_backend !== 'native-hapi' || profile?.lifecycle !== 'permanent' || profile.archivedAt)
                throw new RoomConflictError('Choose an existing standing Agent in this Room')
            if (target.control_epoch !== input.expectedControlEpoch || !this.nativeMemberBindingValid(namespace, target, undefined, true))
                throw new RoomConflictError('The selected Agent is not connected. Resume it before transferring Manager.')
            const credential = this.db.prepare(`SELECT c.id FROM room_worker_credentials c
                JOIN room_native_task_reservations t ON t.enrollment_credential_id=c.id
                WHERE c.room_id=? AND c.member_id=? AND c.revoked_at IS NULL AND t.state='active'
                AND t.enrollment_epoch=? AND t.hapi_session_id=?`)
                .get(roomId, target.id, target.control_epoch, target.session_id) as {id: string} | undefined
            if (!credential) throw new RoomConflictError('The selected Agent enrollment changed')
            const recipients = this.messageRecipients(namespace, roomId, userId)
            const now = Date.now()
            // The reserved @manager handle follows the role. Keep a readable,
            // unique name for the former default-named Manager.
            let oldName = old.display_name
            if (roomMemberHandle({displayName: oldName}) === 'manager') {
                oldName = 'Previous Manager'
                let suffix = 2
                while (this.getSnapshot(namespace, roomId).members.some(member =>
                    member.id !== old.id && roomMemberHandle({displayName: member.displayName}) === roomMemberHandle({displayName: oldName})))
                    oldName = `Previous Manager ${suffix++}`
                this.insertEvent(roomId, crypto.randomUUID(), humanActor(userId), 'member_renamed',
                    {memberId: old.id, from: old.display_name, displayName: oldName})
            }
            this.db.prepare("UPDATE room_members SET kind='worker',role='worker',display_name=?,updated_at=? WHERE id=? AND room_id=?")
                .run(oldName, now, old.id, roomId)
            this.db.prepare("UPDATE room_members SET kind='manager',role='manager',updated_at=? WHERE id=? AND room_id=?")
                .run(now, target.id, roomId)
            this.db.prepare('UPDATE room_rooms SET manager_member_id=?,roster_version=roster_version+1,updated_at=? WHERE id=?')
                .run(target.id, now, roomId)
            const policy = this.native.getDelegationPolicy(namespace, roomId)
            this.db.prepare(`INSERT INTO room_native_manager_leases
                (room_id,member_id,credential_id,generation,control_epoch,policy_revision,state,updated_at)
                VALUES (?,?,?,1,?,?,?,?) ON CONFLICT(room_id) DO UPDATE SET member_id=excluded.member_id,
                credential_id=excluded.credential_id,generation=room_native_manager_leases.generation+1,
                control_epoch=excluded.control_epoch,policy_revision=excluded.policy_revision,state=excluded.state,updated_at=excluded.updated_at`)
                .run(roomId, target.id, credential.id, target.control_epoch, policy.revision, target.automation_held ? 'held' : 'active', now)
            this.db.prepare("UPDATE room_manager_supervisions SET state='cancelled',updated_at=?,ended_at=?,ended_by=?,end_reason='Manager transferred' WHERE room_id=? AND state='active'")
                .run(now, now, `owner:${userId}`, roomId)
            if (recipients.memberIds.includes(old.id)) this.updateMessageRecipients(namespace, roomId, userId,
                {commandId: crypto.randomUUID(), expectedRevision: recipients.revision,
                    memberIds: [...new Set(recipients.memberIds.map(id => id === old.id ? target.id : id))]})
            const text = `${target.display_name} is now the Room Manager. @manager addresses the current Manager. ${oldName} is a standing Agent. ` +
                'Existing native sessions and queued deliveries are unchanged. Read room_read and room_members for the current roles and Room history; do not replay old instructions.'
            const event = this.insertEvent(roomId, input.commandId, humanActor(userId), 'manager_transferred',
                {request: input, previousManagerId: old.id, managerMemberId: target.id, displayName: target.display_name, text}, [old.id, target.id])
            for (const member of [old, target]) if (member.execution_backend === 'native-hapi' && ['ready','held'].includes(member.state) && member.session_id) {
                this.db.prepare(`INSERT INTO room_deliveries
                    (id,room_id,event_id,member_id,session_id,control_epoch,state,created_at,updated_at)
                    VALUES (?,?,?,?,?,?,'pending',?,?)`)
                    .run(crypto.randomUUID(), roomId, event.id, member.id, member.session_id, member.control_epoch, now, now)
            }
            return {snapshot: this.getSnapshot(namespace, roomId), event, inserted: true}
        })()
    }

    nativeManagerContext(token: string): { namespace: string; roomId: string; memberId: string; credentialId: string; machineId: string } {
        const { room, member } = this.resolveWorker(token)
        if (member.id !== room.manager_member_id || member.execution_backend !== 'native-hapi' || !member.machine_id)
            throw new RoomAuthorizationError('Only the enrolled native Manager may delegate or close tasks')
        const credential = this.db.prepare(`SELECT c.id FROM room_worker_credentials c
            JOIN room_native_manager_leases l ON l.credential_id=c.id AND l.room_id=c.room_id AND l.member_id=c.member_id
            WHERE c.token_hash=? AND c.revoked_at IS NULL AND l.state IN ('active','held') AND l.control_epoch=?`)
            .get(createHash('sha256').update(token).digest('hex'),member.control_epoch) as {id:string}|undefined
        if (!credential) throw new RoomAuthorizationError('Native Manager lease is inactive')
        return { namespace:room.namespace,roomId:room.id,memberId:member.id,credentialId:credential.id,machineId:member.machine_id }
    }

    createNativeAssignment(token: string, input: {commandId:string;objective:string;specPath:string;acceptance:string}) {
        return this.db.transaction(() => {
            const context = this.nativeManagerContext(token)
            const room = this.requireActiveRoom(context.namespace,context.roomId)
            const prior = this.db.prepare('SELECT * FROM room_events WHERE room_id=? AND command_id=?').get(room.id,input.commandId) as EventRow | undefined
            if (prior) {
                const payload = parseJson<Record<string,unknown>>(prior.payload_json)
                if (prior.kind !== 'assignment_created' || payload.objective !== input.objective || payload.specPath !== input.specPath || payload.acceptance !== input.acceptance)
                    throw new RoomConflictError('Task command ID has different content')
                return {namespace:room.namespace,event:mapEvent(prior),assignmentId:prior.assignment_id,inserted:false}
            }
            const id=crypto.randomUUID(),now=Date.now()
            this.db.prepare(`INSERT INTO room_assignments(id,room_id,owner_member_id,instruction_revision,status,created_at,updated_at)
                VALUES (?,?,?,?,'created',?,?)`).run(id,room.id,context.memberId,room.arrangement_revision,now,now)
            const manager=this.db.prepare('SELECT * FROM room_members WHERE id=?').get(context.memberId) as MemberRow
            const event=this.insertEvent(room.id,input.commandId,mapMember(manager),'assignment_created',
                {...input,assignmentId:id},[],{assignmentId:id})
            return {namespace:room.namespace,event,assignmentId:id,inserted:true}
        })()
    }

    prepareNativeTaskClose(token:string,input:{commandId:string;assignmentId:string;outcome:string}) {
        return this.db.transaction(()=> {
            const context=this.nativeManagerContext(token),room=this.requireActiveRoom(context.namespace,context.roomId)
            const task=this.db.prepare('SELECT * FROM room_assignments WHERE id=? AND room_id=?').get(input.assignmentId,room.id) as {status:string}|undefined
            if(!task)throw new RoomNotFoundError('Task not found in this Room')
            const prior=this.db.prepare('SELECT * FROM room_events WHERE room_id=? AND command_id=?').get(room.id,input.commandId) as EventRow|undefined
            if(prior) {
                const p=parseJson<Record<string,unknown>>(prior.payload_json)
                if(prior.kind!=='assignment_updated'||p.assignmentId!==input.assignmentId||p.outcome!==input.outcome)throw new RoomConflictError('Task-close command content changed')
            } else {
                if(task.status==='closed'||task.status==='closing')throw new RoomConflictError('Task already closing or closed; use its original command ID')
                const unsettled=this.db.prepare("SELECT 1 FROM room_native_task_reservations WHERE room_id=? AND assignment_id=? AND lifecycle='task' AND state NOT IN ('active','completed','failed')").get(room.id,input.assignmentId)
                if(unsettled)throw new RoomConflictError('A task launch is unsettled; inspect its exact receipt before closing')
                this.db.prepare("UPDATE room_assignments SET status='closing',outcome=?,updated_at=? WHERE id=?").run(input.outcome,Date.now(),input.assignmentId)
                const manager=this.db.prepare('SELECT * FROM room_members WHERE id=?').get(context.memberId) as MemberRow
                this.insertEvent(room.id,input.commandId,mapMember(manager),'assignment_updated',{...input,status:'closing'},[],{assignmentId:input.assignmentId})
            }
            const targets=this.db.prepare(`SELECT m.id,m.control_epoch FROM room_native_task_reservations t JOIN room_members m ON m.id=t.member_id
                JOIN room_native_agent_profiles p ON p.room_id=t.room_id AND p.member_id=t.member_id
                WHERE t.room_id=? AND t.assignment_id=? AND t.state='active' AND p.lifecycle='task' AND p.archived_at IS NULL
                AND m.kind!='manager'`).all(room.id,input.assignmentId) as Array<{id:string;control_epoch:number}>
            return {...context,ownerUserId:room.owner_user_id,targets,closed:task.status==='closed'}
        })()
    }

    finishNativeTaskClose(token:string,input:{commandId:string;assignmentId:string;outcome:string}) {
        return this.db.transaction(()=> {
            const c=this.prepareNativeTaskClose(token,input)
            if(!c.closed)for(const target of c.targets)this.native.archiveTaskAgent(c.namespace,c.roomId,c.ownerUserId,target.id,input.commandId+':'+target.id,target.control_epoch)
            this.db.prepare("UPDATE room_assignments SET status='closed',updated_at=? WHERE id=? AND room_id=? AND status='closing'").run(Date.now(),input.assignmentId,c.roomId)
            return {state:'closed',pendingMembers:[]}
        })()
    }

    private resolveWorker(token: string): { room: RoomRow; member: MemberRow } {
        const hash = createHash('sha256').update(token).digest('hex')
        const row = this.db.prepare(`SELECT id,room_id,member_id FROM room_worker_credentials
            WHERE token_hash=? AND revoked_at IS NULL`).get(hash) as
            { id: string; room_id: string; member_id: string } | undefined
        if (!row) throw new RoomAuthorizationError('Invalid or revoked room worker credential')
        const room = this.db.prepare('SELECT * FROM room_rooms WHERE id=?').get(row.room_id) as RoomRow
        const member = this.db.prepare("SELECT * FROM room_members WHERE id=? AND room_id=? AND state!='removed'").get(row.member_id, row.room_id) as MemberRow | undefined
        if (!member) throw new RoomAuthorizationError('Worker is no longer active in this room')
        if (member.execution_backend === 'native-hapi' &&
            !this.nativeMemberBindingValid(room.namespace, member, row.id, true))
            throw new RoomAuthorizationError('Native worker session is not enrolled or control changed')
        return { room, member }
    }

    /** Recheck the persisted HAPI/native identity on every native tool call
     * and immediately before queuing a claimed Room delivery. */
    private nativeMemberBindingValid(namespace: string, member: MemberRow,
        credentialId?: string, allowHeld=false): boolean {
        if(!allowHeld&&this.db.prepare('SELECT 1 FROM room_native_agent_profiles WHERE room_id=? AND member_id=? AND archived_at IS NOT NULL').get(member.room_id,member.id))return false
        if ((!allowHeld && (member.state !== 'ready' || member.automation_held)) || !['ready','held'].includes(member.state) || !member.session_id || !member.machine_id)
            return false
        // Owner control pauses incoming automation; it does not revoke tools.
        // A real lifecycle stop fences both even before a process exit is known.
        if (allowHeld && this.db.prepare("SELECT 1 FROM room_native_member_operations WHERE room_id=? AND member_id=? AND state!='stopped'")
            .get(member.room_id, member.id)) return false
        const row = this.db.prepare(`SELECT t.native_session_key,t.provider_store_fingerprint,
                s.metadata FROM room_native_task_reservations t
            JOIN room_worker_credentials c ON c.id=t.enrollment_credential_id
                AND c.room_id=t.room_id AND c.member_id=t.member_id AND c.revoked_at IS NULL
            JOIN sessions s ON s.id=t.hapi_session_id AND s.namespace=? AND s.machine_id=t.machine_id
            WHERE t.room_id=? AND t.member_id=? AND t.hapi_session_id=? AND t.machine_id=?
              AND t.enrollment_epoch=? AND t.state='active'
              AND (? IS NULL OR t.enrollment_credential_id=?)`)
            .get(namespace, member.room_id, member.id, member.session_id, member.machine_id,
                member.control_epoch, credentialId ?? null, credentialId ?? null) as
            { native_session_key: string; provider_store_fingerprint: string; metadata: string | null } | undefined
        if (!row?.metadata) return false
        try {
            const metadata = JSON.parse(row.metadata) as Record<string, unknown>
            const exact = member.provider === 'pi'
                ? metadata.piSessionId === row.native_session_key && metadata.piStoreFingerprint === row.provider_store_fingerprint && metadata.piNativeIdentitySource === 'rpc-get-state'
                : member.provider === 'agy'
                ? metadata.agySessionId === row.native_session_key &&
                    metadata.agyStoreFingerprint === row.provider_store_fingerprint &&
                    metadata.agyNativeIdentitySource === 'acp-session'
                : member.provider === 'claude'
                ? metadata.claudeSessionId === row.native_session_key &&
                    metadata.claudeStoreFingerprint === row.provider_store_fingerprint &&
                    metadata.claudeNativeIdentitySource === 'sdk-session-start'
                : metadata.codexSessionId === row.native_session_key &&
                    metadata.codexStoreFingerprint === row.provider_store_fingerprint &&
                    (metadata.capabilities as { concurrentClients?: unknown } | undefined)?.concurrentClients === true
            return metadata.startedBy === 'runner' && metadata.machineId === member.machine_id && exact
        } catch { return false }
    }

    nativeOwnerSession(namespace:string,roomId:string,userId:number,memberId:string,epoch:number) {
        const room=this.requireActiveRoom(namespace,roomId)
        if(room.owner_user_id!==userId)throw new RoomAuthorizationError('Room owner required')
        const member=this.db.prepare('SELECT * FROM room_members WHERE room_id=? AND id=?').get(roomId,memberId) as MemberRow|undefined
        if(!member||member.execution_backend!=='native-hapi'||member.control_epoch!==epoch||!this.nativeMemberBindingValid(namespace,member,undefined,true))
            throw new RoomConflictError('Native member session identity changed')
        if(this.db.prepare("SELECT 1 FROM room_native_member_operations WHERE room_id=? AND member_id=? AND state!='stopped'").get(roomId,memberId))throw new RoomConflictError('Stop is unsettled')
        const reservation=this.native.listReservations(namespace,roomId).find(r=>r.memberId===memberId&&r.state==='active')!
        const credential=this.db.prepare("SELECT enrollment_credential_id id FROM room_native_task_reservations WHERE room_id=? AND command_id=?").get(roomId,reservation.commandId) as {id:string}
        return {member:mapMember(member),reservation,credentialId:credential.id}
    }

    setNativeOwnerControl(namespace:string,roomId:string,userId:number,memberId:string,epoch:number,held:boolean,expectedControlUpdatedAt?:number) {
        return this.db.transaction(()=> {
            const target=this.nativeOwnerSession(namespace,roomId,userId,memberId,epoch)
            if(expectedControlUpdatedAt!==undefined&&(held||target.member.updatedAt!==expectedControlUpdatedAt))
                return {memberId,held:target.member.automationHeld,controlEpoch:epoch,controlUpdatedAt:target.member.updatedAt,stale:true}
            if(held&&this.db.prepare("SELECT 1 FROM room_deliveries WHERE room_id=? AND member_id=? AND state='sending'").get(roomId,memberId))
                throw new RoomConflictError('A Room delivery is settling; try control again after it settles')
            const now=Math.max(Date.now(),target.member.updatedAt+1)
            this.db.prepare("UPDATE room_members SET automation_held=?,state=?,updated_at=? WHERE id=?").run(held?1:0,held?'held':'ready',now,memberId)
            this.db.prepare('UPDATE room_native_manager_leases SET state=?,updated_at=? WHERE member_id=?').run(held?'held':'active',now,memberId)
            return {memberId,held,controlEpoch:epoch,controlUpdatedAt:now}
        })()
    }

    nativeDeliveryBindingValid(delivery: RoomDelivery): boolean {
        const member = this.db.prepare('SELECT * FROM room_members WHERE id=? AND room_id=?')
            .get(delivery.memberId, delivery.roomId) as MemberRow | undefined
        if (!member || member.session_id !== delivery.sessionId ||
            member.control_epoch !== delivery.controlEpoch || member.automation_held) return false
        if (member.execution_backend !== 'native-hapi') return true
        const room = this.db.prepare('SELECT namespace FROM room_rooms WHERE id=?')
            .get(delivery.roomId) as { namespace: string } | undefined
        return Boolean(room && this.nativeMemberBindingValid(room.namespace, member))
    }

    /** Nonsecret expected identity for a live process-vault proof. Null means
     * the delivery must remain pending, including after a control change. */
    nativeDeliveryRequiresInspection(delivery: RoomDelivery): boolean {
        const row = this.db.prepare('SELECT execution_backend FROM room_members WHERE id=? AND room_id=?')
            .get(delivery.memberId, delivery.roomId) as { execution_backend: string } | undefined
        return row?.execution_backend === 'native-hapi'
    }

    nativeDeliveryInspection(delivery: RoomDelivery): RoomNativeEnrollmentInspectionRequest | null {
        const row = this.db.prepare(`SELECT r.namespace,t.command_id,t.launch_nonce,t.provider,t.workspace,
                t.machine_id,t.runner_generation,t.native_session_key,t.provider_store_fingerprint,
                t.enrollment_credential_id,t.hapi_session_id,t.resume_session_id,t.resume_store_fingerprint
            FROM room_native_task_reservations t
            JOIN room_rooms r ON r.id=t.room_id
            WHERE t.room_id=? AND t.member_id=? AND t.hapi_session_id=?
              AND t.enrollment_epoch=? AND t.state='active'`)
            .get(delivery.roomId, delivery.memberId, delivery.sessionId, delivery.controlEpoch) as {
                namespace: string; command_id: string; launch_nonce: string; provider: 'codex' | 'claude' | 'pi' | 'agy';
                workspace: string; machine_id: string | null; runner_generation: string | null;
                native_session_key: string | null; provider_store_fingerprint: string | null;
                enrollment_credential_id: string | null; hapi_session_id: string | null;
                resume_session_id: string | null; resume_store_fingerprint: string | null
            } | undefined
        if (!row || !row.machine_id || !row.runner_generation || !row.native_session_key ||
            !row.provider_store_fingerprint || !row.enrollment_credential_id || !row.hapi_session_id ||
            !this.nativeDeliveryBindingValid(delivery)) return null
        return { binding: { namespace: row.namespace, roomId: delivery.roomId,
            commandId: row.command_id, memberId: delivery.memberId, launchNonce: row.launch_nonce,
            provider: row.provider, workspace: row.workspace, machineId: row.machine_id,
            runnerGeneration: row.runner_generation, ...(row.resume_session_id && row.resume_store_fingerprint ? {resume:{nativeSessionId:row.resume_session_id,providerStoreFingerprint:row.resume_store_fingerprint}} : {}) }, hapiSessionId: row.hapi_session_id,
            nativeSessionKey: row.native_session_key,
            providerStoreFingerprint: row.provider_store_fingerprint,
            credentialId: row.enrollment_credential_id }
    }

    roomToolCapabilities(token: string): { roomImage: boolean } {
        const { room, member } = this.resolveWorker(token)
        return { roomImage: room.lifecycle_state === 'active' && (member.execution_backend === 'native-hapi' || (member.kind === 'manager' && member.id === room.manager_member_id)) }
    }

    managerReadSeq(namespace: string, roomId: string): number {
        const room = this.requireRoom(namespace, roomId)
        const state = this.db.prepare('SELECT read_seq FROM room_member_read_state WHERE member_id=? AND room_id=?')
            .get(room.manager_member_id, roomId) as { read_seq: number } | undefined
        return state?.read_seq ?? 0
    }

    managerImageEventSeqs(namespace: string, roomId: string, afterSeq: number, throughSeq: number, limit = 20): { seqs: number[]; hasMore: boolean } {
        this.requireRoom(namespace, roomId)
        const rows = this.db.prepare(`SELECT seq FROM room_events WHERE room_id=? AND seq>? AND seq<=?
            AND json_array_length(json_extract(payload_json, '$.imageIds'))>0
            ORDER BY seq DESC LIMIT ?`).all(roomId, afterSeq, throughSeq, limit + 1) as Array<{ seq: number }>
        return { seqs: rows.slice(0, limit).map(row => row.seq).reverse(), hasMore: rows.length > limit }
    }

    private readerBinding(token: string) {
        const { room, member } = this.resolveWorker(token)
        if (room.lifecycle_state !== 'active' || member.execution_backend !== 'native-hapi')
            throw new RoomAuthorizationError('An active bound native member is required')
        const binding = this.db.prepare(`SELECT native_session_key FROM room_native_task_reservations
            WHERE room_id=? AND member_id=? AND hapi_session_id=? AND enrollment_epoch=? AND state='active'`)
            .get(room.id, member.id, member.session_id, member.control_epoch) as { native_session_key: string } | undefined
        if (!binding) throw new RoomAuthorizationError('Reader session changed')
        return { room, member, nativeSessionKey: binding.native_session_key }
    }

    createMessageReadProof(token: string, events: RoomEvent[], responseText: string): string | null {
        if (process.env.ROOM_MESSAGE_READS_DISABLED === '1') return null
        const context = this.resolveWorker(token)
        if (context.room.lifecycle_state !== 'active' || context.member.execution_backend !== 'native-hapi') return null
        const eventIds = events.filter(isRoomConversationMessage).map(event => event.id)
        if (!eventIds.length) return null
        const { room, member, nativeSessionKey } = this.readerBinding(token)
        const payload = Buffer.from(JSON.stringify({ roomId: room.id, memberId: member.id,
            sessionId: member.session_id, nativeSessionKey, epoch: member.control_epoch,
            eventIds, responseHash: createHash('sha256').update(responseText).digest('hex'), expires: Date.now() + 300_000 })).toString('base64url')
        return payload + '.' + createHmac('sha256', token).update(payload).digest('hex')
    }

    confirmMessageRead(token: string, input: { nativeSessionKey: string; proof?: string; responseHash?: string; deliveryIds?: string[] }): { marked: number; roomId: string; namespace: string } {
        return this.db.transaction(() => {
            const { room, member, nativeSessionKey } = this.readerBinding(token)
            if (nativeSessionKey !== input.nativeSessionKey) throw new RoomAuthorizationError('Reader provider session changed')
            if (process.env.ROOM_MESSAGE_READS_DISABLED === '1') return { marked: 0, roomId: room.id, namespace: room.namespace }
            let eventIds: string[], source: 'native-input' | 'mcp-result'
            if (input.proof) {
                const [payload, signature, extra] = input.proof.split('.')
                const actual = Buffer.from(signature ?? '', 'hex')
                const expected = createHmac('sha256', token).update(payload ?? '').digest()
                if (extra || actual.length !== expected.length || !timingSafeEqual(actual, expected))
                    throw new RoomAuthorizationError('Invalid reader proof')
                const p = JSON.parse(Buffer.from(payload, 'base64url').toString())
                if (p.expires < Date.now() || p.roomId !== room.id || p.memberId !== member.id || p.sessionId !== member.session_id
                    || p.nativeSessionKey !== nativeSessionKey || p.epoch !== member.control_epoch || p.responseHash !== input.responseHash)
                    throw new RoomAuthorizationError('Expired or changed reader proof')
                eventIds = p.eventIds; source = 'mcp-result'
            } else {
                if (!input.deliveryIds?.length || input.deliveryIds.length > 200) throw new RoomValidationError('Missing native input evidence')
                const expanded = new Set(input.deliveryIds);
                for (const id of input.deliveryIds) {
                    const included = this.db.prepare(`SELECT id FROM room_deliveries WHERE room_id=? AND member_id=? AND session_id=?
                        AND control_epoch=? AND native_receipt=? AND state IN ('sending','accepted','unknown')`)
                        .all(room.id,member.id,member.session_id,member.control_epoch,'notice-input:' + id) as {id:string}[];
                    for (const child of included) expanded.add(child.id);
                    // A direct owner native-chat input has no Room delivery row.
                    // It is only a carrier when server linkage names this exact
                    // bound reader; arbitrary HAPI IDs remain unauthorized.
                    if (included.length && !this.db.prepare('SELECT 1 FROM room_deliveries WHERE id=?').get(id)) expanded.delete(id);
                }
                if (expanded.size > 200) throw new RoomValidationError('Reader batch too large');
                eventIds = [...expanded].map(id => {
                    const delivery = this.db.prepare(`SELECT event_id FROM room_deliveries WHERE id=? AND room_id=? AND member_id=?
                        AND control_epoch=? AND session_id=? AND state IN ('sending','accepted','unknown')`)
                        .get(id, room.id, member.id, member.control_epoch, member.session_id) as { event_id: string } | undefined
                    if (!delivery) throw new RoomAuthorizationError('Delivery is not bound to this reader')
                    return delivery.event_id
                }); source = 'native-input'
            }
            if (!Array.isArray(eventIds) || eventIds.length > 200) throw new RoomValidationError('Reader batch too large')
            let marked = 0
            for (const eventId of eventIds) {
                const event = this.getRoomEvent(room.namespace, room.id, eventId)
                if (!isRoomConversationMessage(event) || event.actor.id === member.id) continue
                marked += this.db.prepare(`INSERT OR IGNORE INTO room_message_readers
                    (room_id,event_id,member_id,session_id,native_session_key,control_epoch,source,read_at) VALUES (?,?,?,?,?,?,?,?)`)
                    .run(room.id, event.id, member.id, member.session_id, nativeSessionKey, member.control_epoch, source, Date.now()).changes
            }
            return { marked, roomId: room.id, namespace: room.namespace }
        })()
    }

    /** Reconcile only authenticated native MCP call/result pairs already present
     * in the Room-bound HAPI transcript. Older running wrappers need no restart. */
    private reconcileProjectedReaders(namespace: string, roomId: string): void {
        if(!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='messages'").get())return
        const bindings=this.db.prepare(`SELECT m.id,m.session_id,m.control_epoch,r.native_session_key,
            r.provider_store_fingerprint,r.enrollment_credential_id,s.metadata FROM room_members m
            JOIN room_native_task_reservations r ON r.member_id=m.id AND r.room_id=m.room_id
            JOIN room_rooms room ON room.id=m.room_id JOIN sessions s ON s.id=m.session_id
            JOIN room_worker_credentials c ON c.id=r.enrollment_credential_id AND c.member_id=m.id AND c.revoked_at IS NULL
            WHERE m.room_id=? AND room.namespace=? AND room.lifecycle_state='active' AND s.namespace=?
            AND s.machine_id=m.machine_id AND r.machine_id=m.machine_id
            AND m.provider='codex' AND m.execution_backend='native-hapi' AND m.state IN ('ready','held')
            AND r.state='active' AND r.hapi_session_id=m.session_id AND r.enrollment_epoch=m.control_epoch
            AND NOT EXISTS (SELECT 1 FROM room_native_member_operations op WHERE op.room_id=m.room_id AND op.member_id=m.id AND op.state!='stopped')`)
            .all(roomId,namespace,namespace) as Array<{id:string;session_id:string;control_epoch:number;native_session_key:string;provider_store_fingerprint:string;enrollment_credential_id:string;metadata:string}>
        for(const b of bindings) {
            let metadata:Record<string,any>;try{metadata=JSON.parse(b.metadata)}catch{continue}
            if(metadata.startedBy!=='runner'||metadata.codexSessionId!==b.native_session_key||metadata.codexStoreFingerprint!==b.provider_store_fingerprint||metadata.capabilities?.concurrentClients!==true)continue
            const key=[roomId,b.id,b.session_id,b.native_session_key,b.control_epoch,b.enrollment_credential_id].join(':')
            const head=(this.db.prepare('SELECT MAX(seq) seq FROM messages WHERE session_id=?').get(b.session_id) as {seq:number|null}).seq??0
            const previous=this.projectedReaderHeads.get(key)
            if(previous===head)continue
            const rows=this.db.prepare(`SELECT content,local_id,created_at FROM messages WHERE session_id=? AND seq>?
                AND local_id LIKE ? ORDER BY seq DESC LIMIT 200`).all(b.session_id,previous??0,`codex:${b.native_session_key}:%:mcp_tool_call_end`) as Array<{content:string|Uint8Array;local_id:string;created_at:number}>
            this.db.transaction(()=>{for(const row of rows)for(const item of projectedRoomReadEvents(this.db,b.session_id,b.native_session_key,row.local_id,decodeMessageContent(row.content)) as Array<{event:RoomEvent;self?:RoomMember;room?:RoomRecord}>) {
                const e=item.event
                if(!e||e.roomId!==roomId||typeof e.id!=='string'||!isRoomConversationMessage(e))continue
                if(item.self&&(item.self.id!==b.id||item.self.roomId!==roomId||item.self.sessionId!==b.session_id||item.self.controlEpoch!==b.control_epoch))continue
                if(item.room&&(item.room.id!==roomId||item.room.namespace!==namespace))continue
                let actual:RoomEvent;try{actual=this.getRoomEvent(namespace,roomId,e.id)}catch{continue}
                if(actual.actor.id===b.id||actual.seq!==e.seq||actual.kind!==e.kind||actual.payload.text!==e.payload?.text||row.created_at<actual.createdAt)continue
                this.db.prepare(`INSERT OR IGNORE INTO room_message_readers
                    (room_id,event_id,member_id,session_id,native_session_key,control_epoch,source,read_at) VALUES (?,?,?,?,?,?,'mcp-result',?)`)
                    .run(roomId,e.id,b.id,b.session_id,b.native_session_key,b.control_epoch,Math.min(row.created_at,Date.now()))
            }})()
            this.projectedReaderHeads.set(key,head)
            while(this.projectedReaderHeads.size>200)this.projectedReaderHeads.delete(this.projectedReaderHeads.keys().next().value!)
        }
    }

    /** Display evidence only: reading through MCP does not consume a queued native input. */
    nativeMessageReads(namespace: string, roomId: string, memberId: string, sessionId: string,
        localIds: string[]): Map<string, { readAt: number; source: 'native-input' | 'mcp-result' }> {
        this.requireRoom(namespace, roomId)
        this.reconcileProjectedReaders(namespace, roomId)
        const result = new Map<string, { readAt: number; source: 'native-input' | 'mcp-result' }>()
        for (let offset = 0; offset < localIds.length; offset += 200) {
            const ids = localIds.slice(offset, offset + 200)
            const rows = this.db.prepare(`SELECT d.id localId,q.read_at readAt,q.source FROM room_deliveries d
                JOIN room_message_readers q ON q.room_id=d.room_id AND q.event_id=d.event_id
                    AND q.member_id=d.member_id AND q.session_id=d.session_id AND q.control_epoch=d.control_epoch
                JOIN room_native_task_reservations r ON r.room_id=q.room_id AND r.member_id=q.member_id
                    AND r.hapi_session_id=q.session_id AND r.native_session_key=q.native_session_key
                WHERE d.room_id=? AND d.member_id=? AND d.session_id=? AND d.id IN (${ids.map(() => '?').join(',')})`)
                .all(roomId, memberId, sessionId, ...ids) as Array<{ localId: string; readAt: number; source: 'native-input' | 'mcp-result' }>
            for (const row of rows) result.set(row.localId, { readAt: row.readAt, source: row.source })
        }
        return result
    }

    messageReaders(namespace: string, roomId: string, userId: number, eventIds: string[]): RoomMessageReader[] {
        const room = this.requireRoom(namespace, roomId)
        if (room.owner_user_id !== userId) throw new RoomAuthorizationError('Room owner required')
        if (!eventIds.length || eventIds.length > 200) throw new RoomValidationError('Reader query must contain 1-200 messages')
        if (process.env.ROOM_MESSAGE_READS_DISABLED === '1') return []
        this.reconcileProjectedReaders(namespace,roomId)
        const agents = this.db.prepare(`SELECT r.event_id eventId,r.member_id memberId,m.display_name displayName,m.provider,m.kind,
            r.read_at readAt,r.source FROM room_message_readers r JOIN room_members m ON m.id=r.member_id AND m.room_id=r.room_id
            JOIN room_events e ON e.id=r.event_id AND e.room_id=r.room_id
            WHERE r.room_id=? AND e.actor_id!=r.member_id AND r.event_id IN (${eventIds.map(() => '?').join(',')}) ORDER BY r.read_at,m.id`)
            .all(roomId, ...eventIds) as RoomMessageReader[]
        const owner = this.db.prepare(`SELECT r.event_id eventId,r.read_at readAt FROM room_owner_mention_reads r
            JOIN room_events e ON e.id=r.event_id AND e.room_id=r.room_id
            WHERE r.room_id=? AND r.user_id=? AND e.kind='message' AND e.actor_kind!='human'
              AND r.event_id IN (${eventIds.map(() => '?').join(',')})`)
            .all(roomId,userId,...eventIds) as Array<{eventId:string;readAt:number}>
        return [...agents,...owner.map(row => ({...row,memberId:`human:${userId}`,displayName:'You',provider:'human',
            kind:'human' as const,source:'owner-read' as const}))].sort((a,b)=>a.readAt-b.readAt||a.memberId.localeCompare(b.memberId))
    }

    readForWorker(token: string, afterSeq: number, limit: number, advanceManagerRead = false): { snapshot: RoomSnapshot; events: RoomEvent[]; nextAfterSeq: number; hasMore: boolean; self: RoomMember; taskDelegation?: ReturnType<RoomStore['native']['getDelegationPolicy']>; agentLifecycle?: typeof MANAGER_AGENT_LIFECYCLE } {
        return this.db.transaction(() => {
            const { room, member } = this.resolveWorker(token)
            const page = this.listEvents(room.namespace, room.id, afterSeq, limit)
            if (advanceManagerRead && member.kind === 'manager' && member.id === room.manager_member_id) {
                // Only an actual room_read advances this cursor; status and member probes do not.
                if (page.events.length > 0) this.db.prepare(`UPDATE room_member_read_state SET read_seq=MAX(read_seq, ?) WHERE member_id=? AND room_id=?`)
                    .run(page.nextAfterSeq, member.id, room.id)
            }
            return { snapshot: this.getSnapshot(room.namespace, room.id), self:mapMember(member), ...page,
                ...(member.id === room.manager_member_id && member.execution_backend === 'native-hapi' ? { taskDelegation: this.native.getDelegationPolicy(room.namespace, room.id), agentLifecycle: MANAGER_AGENT_LIFECYCLE } : {}) }
        })()
    }

    postWorkerMessage(token: string, input: RoomWorkerPost): { namespace: string; event: RoomEvent; deliveries: RoomDelivery[]; inserted: boolean; warnings: string[] } {
        return this.db.transaction(() => {
            const { room, member } = this.resolveWorker(token)
            return this.postMemberMessage(room, member, input)
        })()
    }

    postManagerMessage(namespace: string, roomId: string, input: RoomWorkerPost): { namespace: string; event: RoomEvent; deliveries: RoomDelivery[]; inserted: boolean; warnings: string[] } {
        return this.db.transaction(() => {
            const room = this.requireRoom(namespace, roomId)
            const member = this.db.prepare("SELECT * FROM room_members WHERE id=? AND room_id=? AND kind='manager' AND state!='removed'").get(room.manager_member_id, roomId) as MemberRow | undefined
            if (!member) throw new RoomNotFoundError('Room manager not found')
            return this.postMemberMessage(room, member, input)
        })()
    }

    readForLocalWorker(roomId: string, memberId: string, afterSeq: number, limit: number): { snapshot: RoomSnapshot; events: RoomEvent[]; nextAfterSeq: number; hasMore: boolean } {
        const { room } = this.resolveLocalWorker(roomId, memberId)
        const page = this.listEvents(room.namespace, room.id, afterSeq, limit)
        return { snapshot: this.getSnapshot(room.namespace, room.id), ...page }
    }

    readUnreadForLocalWorker(roomId: string, memberId: string, limit: number): { snapshot: RoomSnapshot; events: RoomEvent[]; nextAfterSeq: number; hasMore: boolean } {
        return this.db.transaction(() => {
            const { room } = this.resolveLocalWorker(roomId, memberId)
            const state = this.db.prepare('SELECT read_seq FROM room_member_read_state WHERE member_id=? AND room_id=?').get(memberId, roomId) as { read_seq: number } | undefined
            if (!state) throw new RoomAuthorizationError('Room read state is unavailable')
            const rows = this.db.prepare(`SELECT * FROM room_events WHERE room_id=? AND seq>?
                AND NOT (kind='delivery_updated' AND json_extract(payload_json, '$.state')='accepted')
                ORDER BY seq LIMIT ?`).all(roomId, state.read_seq, limit + 1) as EventRow[]
            const hasMore = rows.length > limit
            const events = rows.slice(0, limit).map(mapEvent)
            const nextAfterSeq = hasMore ? events.at(-1)!.seq : room.event_seq
            this.db.prepare('UPDATE room_member_read_state SET read_seq=? WHERE member_id=?').run(nextAfterSeq, memberId)
            return { snapshot: this.getSnapshot(room.namespace, room.id), events, nextAfterSeq, hasMore }
        })()
    }

    postLocalWorkerMessage(roomId: string, memberId: string, input: RoomWorkerPost): { namespace: string; event: RoomEvent; deliveries: RoomDelivery[]; inserted: boolean; warnings: string[] } {
        return this.db.transaction(() => {
            const { room, member } = this.resolveLocalWorker(roomId, memberId)
            return this.postMemberMessage(room, member, input)
        })()
    }

    private resolveLocalWorker(roomId: string, memberId: string): { room: RoomRow; member: MemberRow } {
        const room = this.db.prepare('SELECT * FROM room_rooms WHERE id=?').get(roomId) as RoomRow | undefined
        const member = this.db.prepare("SELECT * FROM room_members WHERE id=? AND room_id=? AND kind='worker' AND state!='removed'").get(memberId, roomId) as MemberRow | undefined
        if (!room || !member) throw new RoomAuthorizationError('Agent is not an active member of this room')
        if (!member.machine_id?.startsWith('web-terminal:')) throw new RoomAuthorizationError('Local room bridge is limited to Web Terminal agents')
        return { room, member }
    }

    claudeBindingTarget(roomId: string, memberId: string): { tabId: string; controlEpoch: number } {
        const { room, member } = this.resolveLocalWorker(roomId, memberId)
        if (room.lifecycle_state !== 'active') throw new RoomConflictError('Room is deleted')
        if (member.provider !== 'claude' || !member.machine_id?.startsWith('web-terminal:')) throw new RoomAuthorizationError('Only a Claude Web Terminal member can use Claude hooks')
        return { tabId: member.machine_id.slice('web-terminal:'.length), controlEpoch: member.control_epoch }
    }

    bindClaudeSession(roomId: string, memberId: string, input: { sessionId: string; socket: string; paneId: string; controlEpoch: number }): void {
        this.db.transaction(() => {
            const target = this.claudeBindingTarget(roomId, memberId)
            if (target.controlEpoch !== input.controlEpoch) throw new RoomConflictError('Claude member control changed')
            const now = Date.now()
            const previous = this.db.prepare('SELECT claude_session_id FROM room_claude_bindings WHERE member_id=?').get(memberId) as { claude_session_id: string } | undefined
            if (previous && previous.claude_session_id !== input.sessionId) {
                if (this.reachFallback && this.db.prepare('SELECT 1 FROM room_reach_limit_signals WHERE member_id=?').get(memberId))
                    throw new RoomConflictError('Reach fallback holds this member until reviewed recovery')
                this.db.prepare('DELETE FROM room_reach_limit_signals WHERE member_id=?').run(memberId)
                this.db.prepare("UPDATE room_claude_questions SET state='expired', updated_at=? WHERE member_id=? AND state IN ('pending','answered')").run(now, memberId)
                this.db.prepare("UPDATE room_native_prompts SET state='expired',decision=NULL,updated_at=? WHERE member_id=? AND provider='claude' AND state IN ('pending','answered')").run(now, memberId)
            }
            this.db.prepare(`INSERT INTO room_claude_bindings
                (member_id, room_id, claude_session_id, tmux_socket, pane_id, control_epoch, state, state_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, 'idle', ?, ?)
                ON CONFLICT(member_id) DO UPDATE SET claude_session_id=excluded.claude_session_id,
                tmux_socket=excluded.tmux_socket, pane_id=excluded.pane_id, control_epoch=excluded.control_epoch,
                state='idle', state_at=excluded.state_at, waiter_id=NULL, waiter_expires_at=NULL,
                waiter_heartbeat_at=NULL, wake_event_id=NULL, wake_ack_at=NULL,
                wake_turn_id=NULL,wake_context_claimed_at=NULL,updated_at=excluded.updated_at`)
                .run(memberId, roomId, input.sessionId, input.socket, input.paneId, input.controlEpoch, now, now)
        })()
    }

    private beginReachTurn(roomId: string, memberId: string, provider: 'claude' | 'codex', nativeSessionId: string,
        controlEpoch: number, turnId: string): void {
        if (this.reachFallback) throw new RoomConflictError('Reach evidence is paused in v10 fallback')
        const now = Date.now()
        this.db.prepare(`DELETE FROM room_reach_limit_signals WHERE member_id=? AND
            (room_id!=? OR provider!=? OR native_session_id!=? OR control_epoch!=?)`)
            .run(memberId, roomId, provider, nativeSessionId, controlEpoch)
        this.db.prepare(`INSERT INTO room_reach_limit_signals
            (member_id,room_id,provider,native_session_id,control_epoch,phase,turn_id,turn_state,updated_at)
            VALUES (?,?,?,?,?,'unknown',?,'started',?)
            ON CONFLICT(member_id) DO UPDATE SET turn_id=excluded.turn_id,
                turn_state='started',updated_at=excluded.updated_at`)
            .run(memberId, roomId, provider, nativeSessionId, controlEpoch, turnId, now)
    }

    beginClaudeReachTurn(roomId: string, memberId: string, sessionId: string, paneId: string, socket: string): string {
        if (this.reachFallback) throw new RoomConflictError('Reach evidence is paused in v10 fallback')
        return this.db.transaction(() => {
            const binding = this.requireClaudeBinding(roomId, memberId, sessionId, paneId, socket)
            if (binding.wake_turn_id && binding.wake_context_claimed_at === null) {
                const active = this.db.prepare(`SELECT 1 FROM room_reach_limit_signals WHERE member_id=? AND room_id=?
                    AND native_session_id=? AND control_epoch=? AND turn_id=? AND turn_state='started'`)
                    .get(memberId, roomId, sessionId, binding.control_epoch, binding.wake_turn_id)
                if (active) {
                    this.db.prepare('UPDATE room_claude_bindings SET wake_context_claimed_at=? WHERE member_id=? AND wake_turn_id=?')
                        .run(Date.now(), memberId, binding.wake_turn_id)
                    return binding.wake_turn_id
                }
            }
            this.db.prepare('UPDATE room_claude_bindings SET wake_turn_id=NULL,wake_context_claimed_at=NULL WHERE member_id=?')
                .run(memberId)
            const turnId = crypto.randomUUID()
            this.beginReachTurn(roomId, memberId, 'claude', sessionId, binding.control_epoch, turnId)
            return turnId
        })()
    }

    finishClaudeReachTurn(roomId: string, memberId: string, sessionId: string, paneId: string, socket: string,
        turnId: string, outcome: 'success' | 'rate_limit' | 'other_failure'): boolean {
        if (this.reachFallback) return false
        return this.db.transaction(() => {
            const binding = this.requireClaudeBinding(roomId, memberId, sessionId, paneId, socket)
            const boundWake = binding.wake_turn_id === turnId ? binding.wake_event_id : null
            const started = this.db.prepare(`SELECT 1 FROM room_reach_limit_signals WHERE member_id=? AND room_id=?
                AND native_session_id=? AND control_epoch=? AND turn_id=? AND turn_state='started'`)
                .get(memberId, roomId, sessionId, binding.control_epoch, turnId)
            const changed = this.finishReachTurn(roomId, memberId, 'claude', sessionId, binding.control_epoch, turnId, outcome)
            // An ACK only proves that the Hub wrote a receipt. A matching native
            // Stop/StopFailure proves the wake reached Claude; until then the
            // delivery stays unknown and cannot be replayed.
            let confirmed = false
            if (started && boundWake) {
                const row = this.db.prepare(`SELECT * FROM room_deliveries WHERE room_id=? AND member_id=?
                    AND event_id=? AND control_epoch=? AND state IN ('sending','unknown')`)
                    .get(roomId, memberId, boundWake, binding.control_epoch) as DeliveryRow | undefined
                if (row) {
                    const receipt = `claude-hook:${binding.waiter_id}:${turnId}`
                    confirmed = this.db.prepare(`UPDATE room_deliveries SET state='accepted',native_receipt=?,
                        uncertainty_reason=NULL,updated_at=? WHERE id=? AND state IN ('sending','unknown')`)
                        .run(receipt, Date.now(), row.id).changes === 1
                    if (confirmed) this.insertEvent(roomId, null, { id: 'system:delivery', kind: 'system', displayName: 'Delivery' },
                        'delivery_updated', { deliveryId: row.id, state: 'accepted', nativeReceipt: receipt },
                        [memberId], { causeEventId: boundWake })
                }
            }
            this.db.prepare(`UPDATE room_claude_bindings SET waiter_id=NULL,waiter_expires_at=NULL,
                waiter_heartbeat_at=NULL,wake_event_id=NULL,wake_ack_at=NULL,
                wake_turn_id=NULL,wake_context_claimed_at=NULL WHERE member_id=? AND wake_turn_id=?`)
                .run(memberId, turnId)
            return changed || confirmed
        })()
    }

    private finishReachTurn(roomId: string, memberId: string, provider: 'claude' | 'codex', nativeSessionId: string,
        controlEpoch: number, turnId: string, outcome: 'success' | 'rate_limit' | 'other_failure'): boolean {
        if (this.reachFallback) return false
        const row = this.db.prepare(`SELECT * FROM room_reach_limit_signals WHERE member_id=? AND room_id=?
            AND provider=? AND native_session_id=? AND control_epoch=? AND turn_id=? AND turn_state='started'`)
            .get(memberId, roomId, provider, nativeSessionId, controlEpoch, turnId) as ReachLimitRow | undefined
        if (!row) return false // Duplicate, delayed, cross-room or cross-generation evidence cannot move state.
        const now = Date.now()
        const phase = outcome === 'rate_limit' ? 'limited' : outcome === 'success' && row.phase === 'limited' ? 'recovered' : row.phase
        this.db.prepare(`UPDATE room_reach_limit_signals SET phase=?,turn_state=?,
            source=CASE WHEN ?='rate_limit' THEN ? ELSE source END,
            evidence_id=CASE WHEN ?='rate_limit' THEN ? ELSE evidence_id END,
            observed_at=CASE WHEN ?='rate_limit' THEN ? ELSE observed_at END,
            reset_at=CASE WHEN ?='rate_limit' THEN NULL ELSE reset_at END,
            recovered_at=CASE WHEN ?='success' AND phase='limited' THEN ? ELSE recovered_at END,
            updated_at=? WHERE member_id=? AND turn_id=? AND turn_state='started'`)
            .run(phase, outcome === 'success' ? 'succeeded' : 'failed', outcome, provider === 'claude' ? 'claude-stop-failure' : 'codex-turn-completed',
                outcome, turnId, outcome, now, outcome, outcome, now, now, memberId, turnId)
        return phase !== row.phase
    }

    beginCodexReachTurn(threadId: string, generation: string, turnId: string): boolean {
        if (this.reachFallback) return false
        return this.db.transaction(() => {
            // 0.157 identifies turns with UUIDv7. Its lexical ordering rejects a
            // delayed start from an earlier turn, including after reconnect.
            if (!/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(turnId)) return false
            const binding = this.db.prepare(`SELECT b.member_id,b.room_id,b.control_epoch FROM room_codex_bindings b
            JOIN room_members m ON m.id=b.member_id JOIN room_rooms r ON r.id=b.room_id
            WHERE b.thread_id=? AND b.server_generation=? AND m.control_epoch=b.control_epoch
            AND m.state!='removed' AND r.lifecycle_state='active' AND m.provider='codex'`)
                .get(threadId, generation) as { member_id: string; room_id: string; control_epoch: number } | undefined
            if (!binding) return false
            const previous = this.db.prepare('SELECT native_session_id,control_epoch,turn_id FROM room_reach_limit_signals WHERE member_id=?')
                .get(binding.member_id) as { native_session_id: string; control_epoch: number; turn_id: string | null } | undefined
            if (previous?.native_session_id === threadId && previous.control_epoch === binding.control_epoch &&
                previous.turn_id && turnId.toLowerCase() <= previous.turn_id.toLowerCase()) return false
            this.beginReachTurn(binding.room_id, binding.member_id, 'codex', threadId, binding.control_epoch, turnId)
            return true
        })()
    }

    finishCodexReachTurn(threadId: string, generation: string, turnId: string,
        outcome: 'success' | 'rate_limit' | 'other_failure'): boolean {
        if (this.reachFallback) return false
        return this.db.transaction(() => {
            const binding = this.db.prepare(`SELECT b.member_id,b.room_id,b.control_epoch FROM room_codex_bindings b
                JOIN room_members m ON m.id=b.member_id JOIN room_rooms r ON r.id=b.room_id
                WHERE b.thread_id=? AND b.server_generation=? AND m.control_epoch=b.control_epoch
                AND m.state!='removed' AND r.lifecycle_state='active' AND m.provider='codex'`)
                .get(threadId, generation) as { member_id: string; room_id: string; control_epoch: number } | undefined
            return binding ? this.finishReachTurn(binding.room_id, binding.member_id, 'codex', threadId,
                binding.control_epoch, turnId, outcome) : false
        })()
    }

    reachLimitStatuses(namespace: string, roomId: string, now = Date.now()): RoomReachLimitStatus[] {
        const room = this.requireRoom(namespace, roomId)
        if (room.lifecycle_state === 'closed') return []
        const members = this.db.prepare(`SELECT m.id,m.provider,m.control_epoch member_epoch,
            c.claude_session_id,c.control_epoch claude_epoch,
            x.thread_id,x.control_epoch codex_epoch,
            l.room_id signal_room_id,l.native_session_id,l.control_epoch signal_epoch,
            l.phase,l.source,l.observed_at,l.reset_at,l.recovered_at
            FROM room_members m LEFT JOIN room_claude_bindings c ON c.member_id=m.id
            LEFT JOIN room_codex_bindings x ON x.member_id=m.id
            LEFT JOIN room_reach_limit_signals l ON l.member_id=m.id
            WHERE m.room_id=? AND m.state!='removed' AND m.provider IN ('claude','codex')`)
            .all(roomId) as Array<{ id: string; provider: 'claude' | 'codex'; member_epoch: number; signal_epoch: number | null;
                claude_session_id: string | null; claude_epoch: number | null;
                thread_id: string | null; codex_epoch: number | null; signal_room_id: string | null;
                native_session_id: string | null; phase: ReachLimitRow['phase'] | null; source: ReachLimitRow['source'];
                observed_at: number | null; reset_at: number | null; recovered_at: number | null }>
        return members.map(row => {
            const bound = row.provider === 'claude' ? row.claude_session_id === row.native_session_id &&
                row.claude_epoch === row.member_epoch : row.thread_id === row.native_session_id &&
                row.codex_epoch === row.member_epoch
            const valid = bound && row.signal_epoch === row.member_epoch && row.signal_room_id === roomId && row.phase
            const phase = valid ? row.phase! : 'unknown'
            return { memberId: row.id, provider: row.provider,
                phase: phase === 'limited' && row.reset_at && now >= row.reset_at ? 'recheck_due' : phase,
                source: valid ? row.source ?? null : null, observedAt: valid ? row.observed_at ?? null : null,
                resetAt: valid ? row.reset_at ?? null : null, recoveredAt: valid ? row.recovered_at ?? null : null }
        })
    }

    private requireClaudeBinding(roomId: string, memberId: string, sessionId: string, paneId: string, socket: string): ClaudeBindingRow {
        const target = this.claudeBindingTarget(roomId, memberId)
        const binding = this.db.prepare('SELECT * FROM room_claude_bindings WHERE member_id=? AND room_id=?').get(memberId, roomId) as ClaudeBindingRow | undefined
        if (!binding || binding.claude_session_id !== sessionId || binding.pane_id !== paneId || binding.tmux_socket !== socket || binding.control_epoch !== target.controlEpoch) {
            throw new RoomAuthorizationError('Claude hook is not bound to the current member and terminal')
        }
        return binding
    }

    claudeNativeContext(roomId: string, memberId: string, sessionId: string, paneId: string, socket: string): { rosterVersion: number; roster: string[]; unread: Array<{ seq: number; id: string; kind: string; author: string }> } {
        this.requireClaudeBinding(roomId, memberId, sessionId, paneId, socket)
        const snapshot = this.getSnapshot(this.resolveLocalWorker(roomId, memberId).room.namespace, roomId)
        const state = this.db.prepare('SELECT read_seq FROM room_member_read_state WHERE member_id=?').get(memberId) as { read_seq: number }
        const rows = this.db.prepare(`SELECT * FROM room_events WHERE room_id=? AND seq>?
            AND NOT (kind='delivery_updated' AND json_extract(payload_json, '$.state')='accepted')
            ORDER BY seq LIMIT 10`).all(roomId, state.read_seq) as EventRow[]
        return {
            rosterVersion: snapshot.room.rosterVersion,
            roster: snapshot.members.map(member => `@${roomMemberHandle(member)} (${member.kind}, ${member.archivedAt?'archived':member.state})`),
            unread: rows.map(row => ({ seq: row.seq, id: row.id, kind: row.kind, author: row.actor_display_name }))
        }
    }

    setClaudeNativeState(roomId: string, memberId: string, sessionId: string, paneId: string, socket: string, state: 'running' | 'idle' | 'waiting_user' | 'waiting_approval' | 'offline'): void {
        this.requireClaudeBinding(roomId, memberId, sessionId, paneId, socket)
        const now = Date.now()
        this.db.prepare(`UPDATE room_claude_bindings SET state=?, state_at=?,
            waiter_id=CASE WHEN wake_ack_at IS NULL OR ?='offline' THEN NULL ELSE waiter_id END,
            waiter_expires_at=CASE WHEN wake_ack_at IS NULL OR ?='offline' THEN NULL ELSE waiter_expires_at END,
            waiter_heartbeat_at=CASE WHEN wake_ack_at IS NULL OR ?='offline' THEN NULL ELSE waiter_heartbeat_at END,
            wake_event_id=CASE WHEN wake_ack_at IS NULL OR ?='offline' THEN NULL ELSE wake_event_id END,
            wake_ack_at=CASE WHEN ?='offline' THEN NULL ELSE wake_ack_at END,
            wake_turn_id=CASE WHEN ?='offline' THEN NULL ELSE wake_turn_id END,
            wake_context_claimed_at=CASE WHEN ?='offline' THEN NULL ELSE wake_context_claimed_at END,
            updated_at=? WHERE member_id=?`).run(state, now, state, state, state, state, state, state, state, now, memberId)
        if (state === 'offline') {
            this.db.prepare("UPDATE room_claude_questions SET state='expired', answer=NULL, updated_at=? WHERE member_id=? AND state IN ('pending','answered')").run(now, memberId)
            this.db.prepare("UPDATE room_native_prompts SET state='expired',decision=NULL,updated_at=? WHERE member_id=? AND provider='claude' AND state IN ('pending','answered')").run(now, memberId)
        }
    }

    claudeNativeStates(roomId: string): Map<string, { state: string; since: number; sessionId: string; controlEpoch: number }> {
        const rows = this.db.prepare('SELECT * FROM room_claude_bindings WHERE room_id=?').all(roomId) as ClaudeBindingRow[]
        return new Map(rows.filter(row => Date.now() - Math.max(row.updated_at, row.waiter_heartbeat_at ?? 0) <= 90_000)
            .map(row => [row.member_id, { state: row.state, since: row.state_at, sessionId: row.claude_session_id, controlEpoch: row.control_epoch }]))
    }

    registerClaudeWaiter(roomId: string, memberId: string, sessionId: string, paneId: string, socket: string, waiterId: string, ttlMs = 55_000): { expiresAt: number } {
        if (this.reachFallback) throw new RoomConflictError('Claude native wakes are paused in v10 fallback')
        return this.db.transaction(() => {
            this.requireClaudeBinding(roomId, memberId, sessionId, paneId, socket)
            const now = Date.now(), expiresAt = now + ttlMs
            this.db.prepare(`UPDATE room_claude_bindings SET state='idle', state_at=?, waiter_id=?, waiter_expires_at=?,
                waiter_heartbeat_at=?, wake_event_id=NULL, wake_ack_at=NULL,
                wake_turn_id=NULL,wake_context_claimed_at=NULL,updated_at=? WHERE member_id=?`)
                .run(now, waiterId, expiresAt, now, now, memberId)
            return { expiresAt }
        })()
    }

    pollClaudeWaiter(roomId: string, memberId: string, sessionId: string, paneId: string, socket: string, waiterId: string): { state: 'waiting' | 'replaced' | 'expired' | 'wake'; eventId?: string; turnId?: string } {
        if (this.reachFallback) throw new RoomConflictError('Claude native wakes are paused in v10 fallback')
        return this.db.transaction((): { state: 'waiting' | 'replaced' | 'expired' | 'wake'; eventId?: string; turnId?: string } => {
            const binding = this.requireClaudeBinding(roomId, memberId, sessionId, paneId, socket)
            if (binding.waiter_id !== waiterId) return { state: 'replaced' }
            if (!binding.waiter_expires_at || binding.waiter_expires_at <= Date.now()) {
                this.closeClaudeWaiter(roomId, memberId, sessionId, paneId, socket, waiterId)
                return { state: 'expired' }
            }
            const now = Date.now()
            this.db.prepare('UPDATE room_claude_bindings SET waiter_heartbeat_at=? WHERE member_id=?').run(now, memberId)
            if (binding.wake_event_id) {
                const turnId = binding.wake_turn_id ?? crypto.randomUUID()
                if (!binding.wake_turn_id) {
                    this.beginReachTurn(roomId, memberId, 'claude', sessionId, binding.control_epoch, turnId)
                    this.db.prepare(`UPDATE room_claude_bindings SET wake_turn_id=? WHERE member_id=? AND waiter_id=?
                        AND wake_event_id=? AND wake_turn_id IS NULL`)
                        .run(turnId, memberId, waiterId, binding.wake_event_id)
                }
                const active = this.db.prepare(`SELECT 1 FROM room_reach_limit_signals WHERE member_id=? AND room_id=?
                    AND native_session_id=? AND control_epoch=? AND turn_id=? AND turn_state='started'`)
                    .get(memberId, roomId, sessionId, binding.control_epoch, turnId)
                if (!active) return { state: 'replaced' }
                return { state: 'wake', eventId: binding.wake_event_id, turnId }
            }
            return { state: 'waiting' }
        })()
    }

    acknowledgeClaudeWake(roomId: string, memberId: string, sessionId: string, paneId: string, socket: string,
        waiterId: string, eventId: string, turnId: string): boolean {
        if (this.reachFallback) return false
        return this.db.transaction(() => {
            const binding = this.requireClaudeBinding(roomId, memberId, sessionId, paneId, socket)
            if (binding.waiter_id !== waiterId || binding.wake_event_id !== eventId || binding.wake_turn_id !== turnId)
                return false
            const active = this.db.prepare(`SELECT 1 FROM room_reach_limit_signals WHERE member_id=? AND room_id=?
                AND native_session_id=? AND control_epoch=? AND turn_id=? AND turn_state='started'`)
                .get(memberId, roomId, sessionId, binding.control_epoch, turnId)
            if (!active) return false
            this.db.prepare(`UPDATE room_claude_bindings SET wake_ack_at=? WHERE member_id=? AND waiter_id=?
                AND wake_event_id=? AND wake_turn_id=? AND wake_ack_at IS NULL`)
                .run(Date.now(), memberId, waiterId, eventId, turnId)
            return true
        })()
    }

    closeClaudeWaiter(roomId: string, memberId: string, sessionId: string, paneId: string, socket: string, waiterId: string): void {
        this.requireClaudeBinding(roomId, memberId, sessionId, paneId, socket)
        this.db.prepare(`UPDATE room_claude_bindings SET waiter_id=NULL,waiter_expires_at=NULL,
            waiter_heartbeat_at=NULL,wake_event_id=NULL,wake_ack_at=NULL,
            wake_turn_id=NULL,wake_context_claimed_at=NULL WHERE member_id=? AND waiter_id=?`)
            .run(memberId, waiterId)
    }

    reserveClaudeWake(delivery: RoomDelivery): string | null {
        if (this.reachFallback) return null
        return this.db.transaction(() => {
            const binding = this.db.prepare('SELECT * FROM room_claude_bindings WHERE member_id=? AND room_id=?').get(delivery.memberId, delivery.roomId) as ClaudeBindingRow | undefined
            if (!binding || binding.control_epoch !== delivery.controlEpoch || binding.state !== 'idle' || !binding.waiter_id ||
                !binding.waiter_expires_at || binding.waiter_expires_at <= Date.now() + 3_000 || !binding.waiter_heartbeat_at || Date.now() - binding.waiter_heartbeat_at > 1_500 || binding.wake_event_id) return null
            const changed = this.db.prepare('UPDATE room_claude_bindings SET wake_event_id=?, wake_ack_at=NULL WHERE member_id=? AND waiter_id=? AND wake_event_id IS NULL')
                .run(delivery.eventId, delivery.memberId, binding.waiter_id).changes
            return changed ? binding.waiter_id : null
        })()
    }

    claudeWakeAcknowledged(memberId: string, waiterId: string, eventId: string): boolean {
        const row = this.db.prepare('SELECT wake_ack_at FROM room_claude_bindings WHERE member_id=? AND waiter_id=? AND wake_event_id=?')
            .get(memberId, waiterId, eventId) as { wake_ack_at: number | null } | undefined
        return Boolean(row?.wake_ack_at)
    }

    cancelUnacknowledgedClaudeWake(memberId: string, waiterId: string, eventId: string): boolean {
        return this.db.prepare('UPDATE room_claude_bindings SET wake_event_id=NULL WHERE member_id=? AND waiter_id=? AND wake_event_id=? AND wake_turn_id IS NULL AND wake_ack_at IS NULL')
            .run(memberId, waiterId, eventId).changes === 1
    }

    private mapNativePrompt(row: NativePromptRow): RoomNativePrompt {
        return { requestId: row.request_id, roomId: row.room_id, memberId: row.member_id, provider: row.provider,
            kind: row.kind, state: row.state, eventId: row.event_id, expiresAt: row.expires_at, createdAt: row.created_at }
    }

    listNativePrompts(namespace: string, roomId: string, userId: number): RoomNativePrompt[] {
        const room = this.requireActiveRoom(namespace, roomId)
        if (room.owner_user_id !== userId) throw new RoomAuthorizationError('Only the room owner may inspect native prompts')
        this.db.prepare("UPDATE room_native_prompts SET state='expired',decision=NULL,updated_at=? WHERE room_id=? AND expires_at<=? AND state IN ('pending','answered','fallback')")
            .run(Date.now(), roomId, Date.now())
        return (this.db.prepare('SELECT * FROM room_native_prompts WHERE room_id=? ORDER BY created_at DESC, rowid DESC LIMIT 100')
            .all(roomId) as NativePromptRow[]).map(row => this.mapNativePrompt(row))
    }

    nativePromptDetail(namespace: string, roomId: string, userId: number, requestId: string): RoomNativePromptDetail {
        const room = this.requireActiveRoom(namespace, roomId)
        if (room.owner_user_id !== userId) throw new RoomAuthorizationError('Only the room owner may inspect native prompts')
        this.db.prepare("UPDATE room_native_prompts SET state='expired',decision=NULL,updated_at=? WHERE room_id=? AND request_id=? AND expires_at<=? AND state IN ('pending','answered','fallback')")
            .run(Date.now(), roomId, requestId, Date.now())
        const row = this.db.prepare('SELECT * FROM room_native_prompts WHERE room_id=? AND request_id=?')
            .get(roomId, requestId) as NativePromptRow | undefined
        if (!row) throw new RoomNotFoundError('Native prompt not found')
        return { ...this.mapNativePrompt(row), detail: parseJson<Record<string, unknown>>(row.detail_json),
            availableDecisions: row.provider === 'claude' && row.state === 'pending' ? ['allow_once', 'deny'] : [] }
    }

    hasRecentClaudePermission(roomId: string, memberId: string, sessionId: string, paneId: string, socket: string): boolean {
        this.requireClaudeBinding(roomId, memberId, sessionId, paneId, socket)
        const room = this.db.prepare('SELECT lifecycle_state FROM room_rooms WHERE id=?').get(roomId) as { lifecycle_state: string } | undefined
        if (room?.lifecycle_state !== 'active') return false
        return !!this.db.prepare("SELECT 1 FROM room_native_prompts WHERE room_id=? AND member_id=? AND provider='claude' AND kind='permission' AND created_at>? LIMIT 1")
            .get(roomId, memberId, Date.now() - 90_000)
    }

    registerClaudePermission(roomId: string, memberId: string, sessionId: string, paneId: string, socket: string,
        input: { requestId: string; toolName: string; toolInput: Record<string, unknown>; cwd: string; expiresAt: number }):
        { namespace: string; event: RoomEvent; prompt: RoomNativePrompt; inserted: boolean } {
        return this.db.transaction(() => {
            const binding = this.requireClaudeBinding(roomId, memberId, sessionId, paneId, socket)
            const room = this.requireActiveRoom(this.resolveLocalWorker(roomId, memberId).room.namespace, roomId)
            const existing = this.db.prepare('SELECT * FROM room_native_prompts WHERE request_id=?').get(input.requestId) as NativePromptRow | undefined
            if (existing) {
                if (existing.room_id !== roomId || existing.member_id !== memberId || existing.session_id !== sessionId ||
                    existing.pane_id !== paneId || existing.socket !== socket || existing.control_epoch !== binding.control_epoch ||
                    existing.detail_json !== json({ toolName: input.toolName, toolInput: input.toolInput, cwd: input.cwd }))
                    throw new RoomConflictError('Native request ID belongs to another session')
                return { namespace: room.namespace, event: mapEvent(this.db.prepare('SELECT * FROM room_events WHERE id=?').get(existing.event_id) as EventRow),
                    prompt: this.mapNativePrompt(existing), inserted: false }
            }
            const now = Date.now()
            const actionable = completeClaudePermissionInput(input.toolName, input.toolInput, input.cwd)
            this.db.prepare("UPDATE room_native_prompts SET state='expired',decision=NULL,updated_at=? WHERE member_id=? AND provider='claude' AND state IN ('pending','answered')")
                .run(now, memberId)
            const member = this.db.prepare('SELECT * FROM room_members WHERE id=?').get(memberId) as MemberRow
            const text = `Claude permission request from @${roomMemberHandle(mapMember(member))} [requestId: ${input.requestId}]. Full provider input is visible only in the owner's authenticated card. ${actionable ? 'The owner may decide once in Room.' : 'Exact change details are unavailable; use the native terminal.'} Manager and agents must not approve it.`
            const event = this.insertEvent(roomId, input.requestId, { id: memberId, kind: 'worker', displayName: member.display_name },
                'attention_required', { text, nativePromptRequestId: input.requestId, nativeProvider: 'claude' }, [])
            this.db.prepare(`INSERT INTO room_native_prompts(request_id,room_id,member_id,provider,kind,session_id,pane_id,socket,control_epoch,
                detail_json,state,event_id,expires_at,created_at,updated_at) VALUES (?,?,?,'claude','permission',?,?,?,?,?,?,?,?,?,?)`)
                .run(input.requestId, roomId, memberId, sessionId, paneId, socket, binding.control_epoch,
                    json({ toolName: input.toolName, toolInput: input.toolInput, cwd: input.cwd }), actionable ? 'pending' : 'fallback', event.id, input.expiresAt, now, now)
            return { namespace: room.namespace, event, prompt: this.mapNativePrompt(this.db.prepare('SELECT * FROM room_native_prompts WHERE request_id=?').get(input.requestId) as NativePromptRow), inserted: true }
        })()
    }

    pollClaudePermission(roomId: string, memberId: string, sessionId: string, paneId: string, socket: string,
        requestId: string): { state: RoomNativePrompt['state']; decision: 'allow_once' | 'deny' | null } {
        return this.db.transaction((): { state: RoomNativePrompt['state']; decision: 'allow_once' | 'deny' | null } => {
            const room = this.db.prepare('SELECT lifecycle_state FROM room_rooms WHERE id=?').get(roomId) as { lifecycle_state: string } | undefined
            if (room?.lifecycle_state !== 'active') return { state: 'expired', decision: null }
            const binding = this.requireClaudeBinding(roomId, memberId, sessionId, paneId, socket)
            const row = this.db.prepare('SELECT * FROM room_native_prompts WHERE request_id=? AND room_id=? AND member_id=?')
                .get(requestId, roomId, memberId) as NativePromptRow | undefined
            if (!row || row.provider !== 'claude' || row.session_id !== sessionId || row.pane_id !== paneId || row.socket !== socket || row.control_epoch !== binding.control_epoch)
                throw new RoomNotFoundError('Claude permission request not found for this binding')
            const now = Date.now()
            if (row.expires_at <= now && ['pending', 'answered'].includes(row.state)) {
                this.db.prepare("UPDATE room_native_prompts SET state='expired',decision=NULL,updated_at=? WHERE request_id=?").run(now, requestId)
                return { state: 'expired', decision: null }
            }
            if (row.state === 'answered') {
                const changed = this.db.prepare("UPDATE room_native_prompts SET state='consumed',updated_at=? WHERE request_id=? AND state='answered'")
                    .run(now, requestId).changes
                return { state: changed ? 'consumed' : 'expired', decision: changed ? row.decision as 'allow_once' | 'deny' : null }
            }
            if (row.state === 'pending') this.db.prepare('UPDATE room_native_prompts SET last_poll_at=?,updated_at=? WHERE request_id=?').run(now, now, requestId)
            return { state: row.state, decision: null }
        })()
    }

    decideClaudePermission(namespace: string, roomId: string, userId: number, requestId: string,
        decision: 'allow_once' | 'deny'): { namespace: string; event: RoomEvent; prompt: RoomNativePrompt } {
        return this.db.transaction(() => {
            const room = this.requireActiveRoom(namespace, roomId)
            if (room.owner_user_id !== userId) throw new RoomAuthorizationError('Only the room owner may decide permissions')
            const row = this.db.prepare('SELECT * FROM room_native_prompts WHERE request_id=? AND room_id=?')
                .get(requestId, roomId) as NativePromptRow | undefined
            if (!row || row.provider !== 'claude' || row.kind !== 'permission') throw new RoomNotFoundError('Claude permission request not found')
            const now = Date.now()
            const binding = this.db.prepare('SELECT * FROM room_claude_bindings WHERE member_id=?').get(row.member_id) as ClaudeBindingRow | undefined
            const member = this.db.prepare("SELECT * FROM room_members WHERE id=? AND state!='removed'").get(row.member_id) as MemberRow | undefined
            if (row.state !== 'pending' || row.expires_at <= now || !row.last_poll_at || now - row.last_poll_at > 2_500 ||
                !member || !binding || binding.claude_session_id !== row.session_id || binding.pane_id !== row.pane_id ||
                binding.tmux_socket !== row.socket || binding.control_epoch !== row.control_epoch || member.control_epoch !== row.control_epoch)
                throw new RoomConflictError('Native permission request is stale; answer in the terminal')
            if (this.db.prepare("UPDATE room_native_prompts SET state='answered',decision=?,updated_at=? WHERE request_id=? AND state='pending' AND expires_at>?")
                .run(decision, now, requestId, now).changes !== 1) throw new RoomConflictError('Permission was already decided')
            const event = this.insertEvent(roomId, `native-permission-decision:${requestId}`, humanActor(userId), 'message',
                { text: `Owner ${decision === 'allow_once' ? 'allowed once' : 'denied'} Claude permission request ${requestId}. Raw command and path remain owner-only.`, nativePromptRequestId: requestId },
                [], { causeEventId: row.event_id })
            return { namespace, event, prompt: this.mapNativePrompt(this.db.prepare('SELECT * FROM room_native_prompts WHERE request_id=?').get(requestId) as NativePromptRow) }
        })()
    }

    handClaudePermissionToTerminal(namespace: string, roomId: string, userId: number, requestId: string):
        { namespace: string; event: RoomEvent; prompt: RoomNativePrompt } {
        return this.db.transaction(() => {
            const room = this.requireActiveRoom(namespace, roomId)
            if (room.owner_user_id !== userId) throw new RoomAuthorizationError('Only the room owner may return a permission request to the terminal')
            const row = this.db.prepare('SELECT * FROM room_native_prompts WHERE request_id=? AND room_id=?')
                .get(requestId, roomId) as NativePromptRow | undefined
            if (!row || row.provider !== 'claude' || row.kind !== 'permission') throw new RoomNotFoundError('Claude permission request not found')
            const binding = this.db.prepare('SELECT * FROM room_claude_bindings WHERE member_id=?').get(row.member_id) as ClaudeBindingRow | undefined
            const member = this.db.prepare("SELECT * FROM room_members WHERE id=? AND state!='removed'").get(row.member_id) as MemberRow | undefined
            const now = Date.now()
            if (row.state !== 'pending' || row.expires_at <= now || !row.last_poll_at || now - row.last_poll_at > 2_500 || !binding || !member ||
                binding.claude_session_id !== row.session_id || binding.pane_id !== row.pane_id ||
                binding.tmux_socket !== row.socket || binding.control_epoch !== row.control_epoch || member.control_epoch !== row.control_epoch)
                throw new RoomConflictError('Native permission request changed; inspect the terminal')
            if (this.db.prepare("UPDATE room_native_prompts SET state='terminal_takeover',decision=NULL,updated_at=? WHERE request_id=? AND state='pending' AND expires_at>?")
                .run(now, requestId, now).changes !== 1) throw new RoomConflictError('Permission request was already handled')
            const event = this.insertEvent(roomId, `native-permission-terminal:${requestId}`, humanActor(userId), 'message',
                { text: `Owner returned Claude permission request ${requestId} to the native terminal. No Room decision was submitted.`, nativePromptRequestId: requestId },
                [], { causeEventId: row.event_id })
            return { namespace, event, prompt: this.mapNativePrompt(this.db.prepare('SELECT * FROM room_native_prompts WHERE request_id=?').get(requestId) as NativePromptRow) }
        })()
    }

    registerClaudeQuestion(roomId: string, memberId: string, sessionId: string, paneId: string, socket: string, input: { toolUseId: string; question: string; options: string[]; expiresAt: number }): { namespace: string; event: RoomEvent; question: RoomClaudeQuestion; inserted: boolean } {
        return this.db.transaction(() => {
            const binding = this.requireClaudeBinding(roomId, memberId, sessionId, paneId, socket)
            const room = this.requireRoom(this.resolveLocalWorker(roomId, memberId).room.namespace, roomId)
            const existing = this.db.prepare('SELECT * FROM room_claude_questions WHERE member_id=? AND claude_session_id=? AND tool_use_id=?').get(memberId, sessionId, input.toolUseId) as ClaudeQuestionRow | undefined
            if (existing) return { namespace: room.namespace, event: mapEvent(this.db.prepare('SELECT * FROM room_events WHERE id=?').get(existing.event_id) as EventRow), question: this.mapClaudeQuestion(existing), inserted: false }
            const member = this.db.prepare('SELECT * FROM room_members WHERE id=?').get(memberId) as MemberRow
            const requestId = crypto.randomUUID(), now = Date.now()
            const manager = this.db.prepare('SELECT * FROM room_members WHERE id=?').get(room.manager_member_id) as MemberRow
            const humanOnly = claudeChoiceNeedsHuman(input.question, input.options)
            const text = humanOnly
                ? `Claude question from @${roomMemberHandle(mapMember(member))} [requestId: ${requestId}] requires a human in the native terminal. Details and options are withheld from the public room. Manager must not answer.`
                : `@${roomMemberHandle(mapMember(manager))} Claude question from @${roomMemberHandle(mapMember(member))} [requestId: ${requestId}]: ${input.question}\nOptions: ${input.options.join(' | ')}. Manager reply deadline: ${new Date(input.expiresAt).toISOString()}. The human can return this question to the native terminal at any time. For a safe, reversible choice, use room_answer_question with this requestId. If that tool is unavailable in your existing session, call room_post once with recipientIds=["${memberId}"] and exact text "@${roomMemberHandle(mapMember(member))} /answer-question ${requestId} <listed option>". Leave uncertain choices to the human.`
            const event = this.insertEvent(roomId, requestId, { id: member.id, kind: 'worker', displayName: member.display_name }, 'message', { text, nativeQuestionRequestId: requestId, humanOnly, expiresAt: input.expiresAt }, [manager.id])
            this.db.prepare(`INSERT INTO room_claude_questions
                (request_id, room_id, member_id, claude_session_id, tool_use_id, control_epoch, question,
                 options_json, state, event_id, expires_at, created_at, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(requestId, roomId, memberId, sessionId, input.toolUseId, binding.control_epoch, input.question, json(input.options), humanOnly ? 'expired' : 'pending', event.id, input.expiresAt, now, now)
            this.setClaudeNativeState(roomId, memberId, sessionId, paneId, socket, 'waiting_user')
            return { namespace: room.namespace, event, question: this.mapClaudeQuestion(this.db.prepare('SELECT * FROM room_claude_questions WHERE request_id=?').get(requestId) as ClaudeQuestionRow), inserted: true }
        })()
    }

    private mapClaudeQuestion(row: ClaudeQuestionRow): RoomClaudeQuestion {
        return { requestId: row.request_id, roomId: row.room_id, memberId: row.member_id, eventId: row.event_id,
            question: row.question, options: parseJson<string[]>(row.options_json), state: row.state,
            expiresAt: row.expires_at, answer: row.answer }
    }

    listClaudeQuestions(namespace: string, roomId: string, userId: number): RoomClaudeQuestion[] {
        const room = this.requireRoom(namespace, roomId)
        if (room.owner_user_id !== userId) throw new RoomAuthorizationError('Only the room owner can inspect Claude questions')
        this.expireClaudeQuestions()
        const rows = this.db.prepare("SELECT * FROM room_claude_questions WHERE room_id=? AND state IN ('pending','answered') ORDER BY created_at DESC LIMIT 100").all(roomId) as ClaudeQuestionRow[]
        return rows.map(row => this.mapClaudeQuestion(row))
    }

    handClaudeQuestionToHuman(namespace: string, roomId: string, userId: number, requestId: string): { event: RoomEvent; question: RoomClaudeQuestion } {
        return this.db.transaction(() => {
            const room = this.requireRoom(namespace, roomId)
            if (room.owner_user_id !== userId) throw new RoomAuthorizationError('Only the room owner can take over a Claude question')
            const row = this.db.prepare('SELECT * FROM room_claude_questions WHERE request_id=? AND room_id=?').get(requestId, roomId) as ClaudeQuestionRow | undefined
            if (!row) throw new RoomNotFoundError('Claude question not found')
            const now = Date.now()
            const changed = this.db.prepare("UPDATE room_claude_questions SET state='expired', answer=NULL, updated_at=? WHERE request_id=? AND state IN ('pending','answered') AND expires_at>?")
                .run(now, requestId, now).changes
            if (!changed) throw new RoomConflictError('Claude question already expired or consumed; inspect the native terminal')
            const target = this.db.prepare('SELECT * FROM room_members WHERE id=?').get(row.member_id) as MemberRow | undefined
            const handle = target ? `@${roomMemberHandle(mapMember(target))}` : 'Claude agent'
            const event = this.insertEvent(roomId, `claude-human-takeover:${requestId}`, humanActor(userId), 'message',
                { text: `${handle} I will answer Claude question [requestId: ${requestId}] in the native terminal. Manager answer is canceled.`, replyToEventId: row.event_id, nativeQuestionRequestId: requestId },
                row.member_id ? [row.member_id] : [], { causeEventId: row.event_id })
            return { event, question: this.mapClaudeQuestion(this.db.prepare('SELECT * FROM room_claude_questions WHERE request_id=?').get(requestId) as ClaudeQuestionRow) }
        })()
    }

    expireClaudeQuestions(now = Date.now()): number {
        return this.db.prepare("UPDATE room_claude_questions SET state='expired', answer=NULL, updated_at=? WHERE expires_at<=? AND state IN ('pending','answered')")
            .run(now, now).changes
    }

    reportClaudeAttention(roomId: string, memberId: string, sessionId: string, paneId: string, socket: string,
        type: 'permission_prompt' | 'elicitation_dialog' | 'elicitation_url_dialog' | 'agent_needs_input' | 'quota_auto_resume_stale' | 'quota_auto_resume_disabled'): { namespace: string; event: RoomEvent; inserted: boolean } {
        return this.db.transaction(() => {
            this.requireClaudeBinding(roomId, memberId, sessionId, paneId, socket)
            const { room, member } = this.resolveLocalWorker(roomId, memberId)
            const bucket = Math.floor(Date.now() / 300_000)
            const commandId = `claude-attention:${memberId}:${sessionId}:${type}:${bucket}`
            const existing = this.db.prepare('SELECT * FROM room_events WHERE room_id=? AND command_id=?').get(roomId, commandId) as EventRow | undefined
            const state = type === 'permission_prompt' || type === 'elicitation_url_dialog' ? 'waiting_approval' : 'waiting_user'
            if (existing) {
                this.setClaudeNativeState(roomId, memberId, sessionId, paneId, socket, state)
                return { namespace: room.namespace, event: mapEvent(existing), inserted: false }
            }
            const text = `@manager @${roomMemberHandle(mapMember(member))} needs human attention in Claude Web Terminal (${type}). Open that terminal to inspect the native prompt. No option or permission has been selected automatically.`
            const event = this.insertEvent(roomId, commandId, { id: memberId, kind: 'system', displayName: 'Claude status' }, 'attention_required',
                { text, nativeType: type, memberId }, [room.manager_member_id])
            this.setClaudeNativeState(roomId, memberId, sessionId, paneId, socket, state)
            return { namespace: room.namespace, event, inserted: true }
        })()
    }

    consumeClaudeQuestion(roomId: string, memberId: string, sessionId: string, paneId: string, socket: string, requestId: string): { state: RoomClaudeQuestion['state']; answer: string | null } {
        return this.db.transaction((): { state: RoomClaudeQuestion['state']; answer: string | null } => {
            this.requireClaudeBinding(roomId, memberId, sessionId, paneId, socket)
            const row = this.db.prepare('SELECT * FROM room_claude_questions WHERE request_id=? AND room_id=? AND member_id=? AND claude_session_id=?').get(requestId, roomId, memberId, sessionId) as ClaudeQuestionRow | undefined
            if (!row) throw new RoomNotFoundError('Claude question not found')
            if (row.expires_at <= Date.now() && row.state !== 'consumed') {
                this.db.prepare("UPDATE room_claude_questions SET state='expired', answer=NULL, updated_at=? WHERE request_id=? AND state IN ('pending','answered')").run(Date.now(), requestId)
                return { state: 'expired', answer: null }
            }
            if (row.state === 'answered') {
                const changed = this.db.prepare("UPDATE room_claude_questions SET state='consumed', updated_at=? WHERE request_id=? AND state='answered'").run(Date.now(), requestId).changes
                if (changed) this.setClaudeNativeState(roomId, memberId, sessionId, paneId, socket, 'running')
                return changed ? { state: 'consumed', answer: row.answer } : { state: 'consumed', answer: null }
            }
            if (row.state === 'pending') this.db.prepare('UPDATE room_claude_questions SET last_poll_at=? WHERE request_id=?').run(Date.now(), requestId)
            return { state: row.state, answer: null }
        })()
    }

    answerClaudeQuestion(managerToken: string, input: { requestId: string; answer: string; commandId: string; expectedMemberId?: string }): { namespace: string; event: RoomEvent; question: RoomClaudeQuestion } {
        this.db.prepare("UPDATE room_claude_questions SET state='expired', answer=NULL, updated_at=? WHERE request_id=? AND expires_at<=? AND state IN ('pending','answered')")
            .run(Date.now(), input.requestId, Date.now())
        return this.db.transaction(() => {
            const { room, member } = this.resolveWorker(managerToken)
            if (member.kind !== 'manager') throw new RoomAuthorizationError('Only the room Manager may answer Claude questions')
            const row = this.db.prepare('SELECT * FROM room_claude_questions WHERE request_id=? AND room_id=?').get(input.requestId, room.id) as ClaudeQuestionRow | undefined
            if (!row) throw new RoomNotFoundError('Claude question not found')
            if (input.expectedMemberId && row.member_id !== input.expectedMemberId) throw new RoomValidationError('Answer recipient does not match the Claude question')
            if (row.expires_at <= Date.now()) throw new RoomConflictError('Claude question expired; use the native terminal')
            if (row.state !== 'pending') throw new RoomConflictError('Claude question is no longer waiting for Manager; use the native terminal')
            const target = this.db.prepare("SELECT * FROM room_members WHERE id=? AND room_id=? AND state!='removed'").get(row.member_id, room.id) as MemberRow | undefined
            const binding = this.db.prepare('SELECT * FROM room_claude_bindings WHERE member_id=?').get(row.member_id) as ClaudeBindingRow | undefined
            if (!target || !binding || binding.control_epoch !== row.control_epoch || binding.claude_session_id !== row.claude_session_id) throw new RoomConflictError('Claude question no longer belongs to the current session')
            if (claudeChoiceNeedsHuman(row.question, parseJson<string[]>(row.options_json))) throw new RoomAuthorizationError('This Claude choice requires the human in the native terminal')
            if (!row.last_poll_at || Date.now() - row.last_poll_at > 2_500) throw new RoomConflictError('Claude question hook is no longer confirmed to be waiting')
            if (!parseJson<string[]>(row.options_json).includes(input.answer)) throw new RoomValidationError('Answer must match one listed option exactly')
            const changed = this.db.prepare("UPDATE room_claude_questions SET state='answered', answer=?, updated_at=? WHERE request_id=? AND state='pending'").run(input.answer, Date.now(), row.request_id).changes
            if (!changed) throw new RoomConflictError('Claude question has already been answered or expired')
            const text = `@${roomMemberHandle(mapMember(target))} Answer to Claude question [requestId: ${row.request_id}]: ${input.answer}`
            const event = this.insertEvent(room.id, input.commandId, { id: member.id, kind: 'manager', displayName: member.display_name }, 'message',
                { text, replyToEventId: row.event_id, nativeQuestionRequestId: row.request_id, nativeAnswer: input.answer }, [target.id], { causeEventId: row.event_id })
            this.db.prepare('UPDATE room_claude_questions SET reply_event_id=? WHERE request_id=?').run(event.id, row.request_id)
            return { namespace: room.namespace, event, question: this.mapClaudeQuestion(this.db.prepare('SELECT * FROM room_claude_questions WHERE request_id=?').get(row.request_id) as ClaudeQuestionRow) }
        })()
    }

    archiveTaskAgentForManager(credential: string, input: { commandId: string; agent: string; expectedControlEpoch?: number }) {
        return this.db.transaction(() => {
            const context = this.nativeManagerContext(credential)
            const snapshot = this.getSnapshot(context.namespace, context.roomId)
            const target = snapshot.members.find(member => roomMemberHandle(member) === input.agent.replace(/^@/, ''))
            if (!target) throw new RoomNotFoundError('Agent handle not found in this Room')
            const result = this.native.archiveTaskAgent(context.namespace, context.roomId, snapshot.room.ownerUserId,
                target.id, input.commandId, input.expectedControlEpoch ?? target.controlEpoch)
            const row = this.db.prepare('SELECT * FROM room_events WHERE room_id=? AND command_id=?')
                .get(context.roomId, input.commandId) as EventRow
            return { ...result, namespace: context.namespace, event: mapEvent(row), inserted: result.archived }
        })()
    }

    managedAgentContext(credential:string,agent:string,delegatedOnly=true) {
        const context=this.nativeManagerContext(credential)
        const snapshot=this.getSnapshot(context.namespace,context.roomId)
        const reservation=this.native.managedAgent(context.namespace,context.roomId,context.memberId,agent,delegatedOnly)
        return {context,owner:snapshot.room.ownerUserId,reservation,
            member:snapshot.members.find(m=>m.id===reservation.memberId),
            removed:snapshot.historicalMembers?.some(m=>m.id===reservation.memberId)??false}
    }

    reserveManagerAgentAction(credential:string,input:{commandId:string;agent:string;action:string;expectedControlEpoch?:number;expectedArchivedAt?:number}) {
        return this.db.transaction(()=>{
            const target=this.managedAgentContext(credential,input.agent,input.action==='delete')
            const {context,reservation:r}=target
            const hash=createHash('sha256').update(json([input.agent,input.action,input.expectedControlEpoch??null,input.expectedArchivedAt??null])).digest('hex')
            const prior=this.db.prepare('SELECT * FROM room_native_agent_actions WHERE room_id=? AND command_id=?').get(context.roomId,input.commandId) as {manager_id:string;member_id:string;request_hash:string;expected_epoch:number;result_json:string|null}|undefined
            if(prior) {
                if(prior.member_id!==r.memberId||prior.request_hash!==hash)
                    throw new RoomConflictError('Agent lifecycle command was used for a different request')
                return {...target,epoch:prior.expected_epoch,result:prior.result_json?JSON.parse(prior.result_json):null}
            }
            if(this.db.prepare('SELECT 1 FROM room_events WHERE room_id=? AND command_id=?').get(context.roomId,input.commandId)||
                this.native.memberOperation(context.namespace,context.roomId,input.commandId))
                throw new RoomConflictError('Agent lifecycle command belongs to an earlier operation')
            const epoch=input.expectedControlEpoch??target.member?.controlEpoch??r.targetControlEpoch
            this.db.prepare('INSERT INTO room_native_agent_actions VALUES (?,?,?,?,?,?,NULL)')
                .run(context.roomId,input.commandId,context.memberId,r.memberId,hash,epoch)
            return {...target,epoch,result:null}
        })()
    }

    finishManagerAgentAction(namespace:string,roomId:string,commandId:string,result:Record<string,unknown>) {
        this.requireRoom(namespace,roomId)
        this.db.prepare('UPDATE room_native_agent_actions SET result_json=COALESCE(result_json,?) WHERE room_id=? AND command_id=?')
            .run(json(result),roomId,commandId)
    }

    nativeAgentActionEvent(namespace:string,roomId:string,commandId:string) {
        this.requireRoom(namespace,roomId)
        const row=this.db.prepare("SELECT * FROM room_events WHERE room_id=? AND command_id=? AND kind='member_controlled'").get(roomId,commandId) as EventRow|undefined
        return row?mapEvent(row):null
    }

    restoreTaskAgentForManager(credential: string, input: { commandId: string; agent: string; expectedControlEpoch?: number; expectedArchivedAt?: number }) {
        return this.db.transaction(() => {
            const context = this.nativeManagerContext(credential)
            const snapshot = this.getSnapshot(context.namespace, context.roomId)
            const handle = input.agent.replace(/^@/, '').toLocaleLowerCase()
            const target = snapshot.members.find(member => roomMemberHandle(member) === handle)
            if (!target) throw new RoomNotFoundError('Agent handle not found in this Room')
            const profile = this.native.getAgentProfile(context.namespace, context.roomId, target.id)
            if (target.kind === 'manager' || target.origin !== 'owned' || profile?.lifecycle !== 'task')
                throw new RoomAuthorizationError('Manager may restore only delegated Agents in this Room')
            const prior = this.db.prepare('SELECT * FROM room_events WHERE room_id=? AND command_id=?')
                .get(context.roomId, input.commandId) as EventRow | undefined
            const payload = prior ? parseJson<Record<string, unknown>>(prior.payload_json) : null
            const expectedArchivedAt = input.expectedArchivedAt ?? (prior ? Number(payload?.archivedAt) : profile.archivedAt ?? undefined)
            const result = this.native.restoreArchivedAgent(context.namespace, context.roomId, snapshot.room.ownerUserId,
                target.id, input.commandId, input.expectedControlEpoch ?? target.controlEpoch, expectedArchivedAt)
            const row = this.db.prepare('SELECT * FROM room_events WHERE room_id=? AND command_id=?')
                .get(context.roomId, input.commandId) as EventRow
            return { ...result, memberId: target.id, handle: roomMemberHandle(target),
                nextAction: target.state==='offline'?'resume_agent' as const:'inspect_status_then_send_followup' as const,
                namespace: context.namespace, event: mapEvent(row), inserted: result.restored }
        })()
    }

    taskHandoffStatus(credential: string, commandId: string) {
        const context = this.nativeManagerContext(credential)
        const reservation = this.native.getReservation(context.namespace, context.roomId, commandId)
        if (!reservation) throw new RoomValidationError('Task launch does not belong to this Room')
        const member = this.getSnapshot(context.namespace, context.roomId).members.find(m => m.id === reservation.memberId)
        const delivery = this.db.prepare(`SELECT e.id AS eventId,e.seq,d.state AS deliveryState,d.control_epoch AS controlEpoch,d.session_id AS sessionId FROM room_deliveries d
            JOIN room_events e ON e.id=d.event_id WHERE d.room_id=? AND d.member_id=? AND (e.assignment_id=? OR e.assignment_id IS NULL)
            ORDER BY e.seq DESC,d.created_at DESC,d.id DESC LIMIT 1`)
            .get(context.roomId,reservation.memberId,reservation.assignmentId) as {eventId:string;seq:number;deliveryState:string;controlEpoch:number;sessionId:string} | null
        return { startupTaskInput: 'not-sent' as const,
            memberId: reservation.memberId, handle: member ? roomMemberHandle(member) : null,
            roomHandoff: delivery ? {...delivery, currentBinding:delivery.controlEpoch === member?.controlEpoch && delivery.sessionId === member?.sessionId} : null,
            nextAction: delivery ? 'inspect_existing_handoff' : reservation.state === 'active' ? 'send_handoff' : 'inspect_enrollment' }
    }

    private postMemberMessage(room: RoomRow, member: MemberRow, input: RoomWorkerPost): { namespace: string; event: RoomEvent; deliveries: RoomDelivery[]; inserted: boolean; warnings: string[] } {
            if (member.execution_backend === 'native-hapi' && !/\[(需处理|仅通知)\]\s*$/.test(input.text))
                throw new RoomValidationError('Native Room messages must end with [需处理] or [仅通知]')
            if (input.text.startsWith('ROOM_STATUS_V1')) throw new RoomValidationError('ROOM_STATUS_V1 is reserved for the current Manager')
            if (input.text.startsWith('ROOM_SUPERVISION_V1')) throw new RoomValidationError('ROOM_SUPERVISION_V1 is handled only by the Manager room_post tool')
            const references = this.requireReferences(room.id,input)
            const existing = this.db.prepare('SELECT * FROM room_events WHERE room_id=? AND command_id=?').get(room.id, input.commandId) as EventRow | undefined
            if (existing) {
                const prior=parseJson<Record<string,unknown>>(existing.payload_json)
                if(existing.actor_id!==member.id||existing.kind!=='message'||(prior.text!==input.text && !(prior.ownerAddressAdded === true && prior.text === '@owner ' + input.text))
                    ||existing.cause_event_id!==(references[0] ?? this.requireReferencedEvent(room.id,input.replyToEventId))
                    ||JSON.stringify(prior.referenceEventIds??[])!==JSON.stringify(references)
                    ||(existing.assignment_id??null)!==(input.assignmentId??null))
                    throw new RoomConflictError('Room operation ID was used for a different message')
                return {namespace:room.namespace,event:mapEvent(existing),deliveries:this.listDeliveriesForEvent(existing.id),inserted:false,warnings:[]}
            }
            if(this.native.getAgentProfile(room.namespace,room.id,member.id)?.archivedAt)throw new RoomConflictError('This Agent is archived and is not participating in the Room')
            const activeMembers = this.getSnapshot(room.namespace, room.id).members
            const warnings = requireKnownMentionHandles(input.text, activeMembers, this.formerMentionHandles(room.id))
            requireVisibleRecipientMentions(input.text, activeMembers, input.recipientIds)
            const text = member.kind === 'manager' && !input.recipientIds.length
                && !roomMentionHandles(input.text, [...activeMembers.map(roomMemberHandle), 'owner', '房主']).length
                ? '@owner ' + input.text : input.text
            const recipients = [...new Set(roomMentionedMembers(text, activeMembers).filter(recipient => recipient.id !== member.id).map(recipient => recipient.id))]
            for (const id of recipients) {
                if (!this.db.prepare("SELECT 1 FROM room_members WHERE id=? AND room_id=? AND state!='removed'").get(id, room.id)) {
                    throw new RoomValidationError('Every recipient must be an active member of this room')
                }
            }
            if (recipients.some(id => this.db.prepare(
                'SELECT 1 FROM room_native_agent_profiles WHERE room_id=? AND member_id=? AND archived_at IS NOT NULL').get(room.id,id)))
                throw new RoomConflictError('Archived Agent cannot receive work; restore and resume its exact session first')
            if (input.assignmentId && !this.db.prepare('SELECT 1 FROM room_assignments WHERE id=? AND room_id=?').get(input.assignmentId,room.id))
                throw new RoomValidationError('Assignment is not in this Room')
            const replyToEventId = references[0] ?? this.requireReferencedEvent(room.id, input.replyToEventId)
            const event = this.insertEvent(room.id, input.commandId, { id: member.id, kind: member.kind === 'manager' ? 'manager' : 'worker', displayName: member.display_name }, 'message',
                { text, ...(text !== input.text ? { ownerAddressAdded: true } : {}), replyToEventId, ...(references.length ? {referenceEventIds:references} : {}) }, recipients, { externalEventId: input.externalEventId, assignmentId: input.assignmentId ?? undefined, causeEventId: replyToEventId ?? undefined })
            const now = Date.now()
            for (const recipientId of recipients) {
                const recipient = this.db.prepare("SELECT * FROM room_members WHERE id=? AND room_id=? AND state!='removed'").get(recipientId, room.id) as MemberRow | undefined
                if (!recipient || (recipient.automation_held === 1 && recipient.execution_backend !== 'native-hapi') || (!recipient.session_id && !recipient.machine_id?.startsWith('web-terminal:'))) continue
                this.db.prepare(`INSERT INTO room_deliveries
                    (id, room_id, event_id, member_id, session_id, control_epoch, state, created_at, updated_at)
                    VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)`)
                    .run(crypto.randomUUID(), room.id, event.id, recipient.id, recipient.session_id ?? recipient.machine_id, recipient.control_epoch, now, now)
            }
            return { namespace: room.namespace, event, deliveries: this.listDeliveriesForEvent(event.id), inserted: true, warnings }
    }

    completeWorkerAssignment(token: string, input: RoomCompletionRequest): { namespace: string; event: RoomEvent; inserted: boolean } {
        return this.db.transaction(() => {
            const { room, member } = this.resolveWorker(token)
            const existing = this.db.prepare('SELECT * FROM room_events WHERE room_id=? AND command_id=?').get(room.id, input.commandId) as EventRow | undefined
            if (existing) return { namespace: room.namespace, event: mapEvent(existing), inserted: false }
            if(this.native.getAgentProfile(room.namespace,room.id,member.id)?.archivedAt)throw new RoomConflictError('This Agent is archived; its task report cannot be changed')
            const assignment = this.db.prepare(`SELECT id,status FROM room_assignments WHERE id=? AND room_id=? AND (owner_member_id=? OR EXISTS (SELECT 1 FROM room_native_task_reservations t WHERE t.assignment_id=room_assignments.id AND t.member_id=? AND t.state='active'))`).get(input.assignmentId, room.id, member.id,member.id) as { id: string; status: string } | undefined
            if (!assignment) throw new RoomValidationError('Assignment does not belong to this worker')
            if(['closed','closing'].includes(assignment.status))throw new RoomConflictError('This task is closed; its report cannot be changed')
            for (const artifactId of input.artifactIds) {
                if (!this.db.prepare('SELECT 1 FROM room_artifacts WHERE id=? AND room_id=?').get(artifactId, room.id)) {
                    throw new RoomValidationError('Completion references an artifact outside this room')
                }
            }
            // The tool caller is not an authority for provider turn identity.
            // Claude hook IDs are Room accounting IDs, not native provider turns.
            const turn = member.execution_backend === 'native-hapi' && member.provider === 'codex'
                ? this.db.prepare(`SELECT l.turn_id FROM room_reach_limit_signals l
                    JOIN room_codex_bindings b ON b.member_id=l.member_id
                    WHERE l.room_id=? AND l.member_id=? AND l.provider='codex'
                    AND b.room_id=l.room_id AND b.thread_id=l.native_session_id
                    AND b.control_epoch=l.control_epoch AND l.control_epoch=?
                    AND b.server_generation IS NOT NULL AND l.turn_state='started'`)
                    .get(room.id, member.id, member.control_epoch) as { turn_id: string | null } | undefined
                : undefined
            const nativeTurnId = turn?.turn_id ?? null
            const now = Date.now()
            this.db.prepare(`UPDATE room_assignments SET status=?, native_turn_id=?, outcome=?, artifact_ids_json=?, updated_at=? WHERE id=?`)
                .run(member.execution_backend === 'native-hapi' ? 'reported' : input.status, nativeTurnId, input.outcome, json(input.artifactIds), now, input.assignmentId)
            const event = this.insertEvent(room.id, input.commandId, { id: member.id, kind: 'worker', displayName: member.display_name }, 'completion_reported', {
                assignmentId: input.assignmentId, nativeTurnId: nativeTurnId, status: input.status,
                outcome: input.outcome, artifactIds: input.artifactIds, nextOwnerId: input.nextOwnerId ?? null
            }, input.nextOwnerId ? [input.nextOwnerId] : [], { assignmentId: input.assignmentId })
            return { namespace: room.namespace, event, inserted: true }
        })()
    }

    submitArtifactRecord(token: string, input: { commandId: string; assignmentId?: string | null; contentHash: string; displayPath: string; originalPath: string; snapshotPath: string; mimeType: string; size: number }): { namespace: string; artifact: RoomArtifact; event: RoomEvent; inserted: boolean } {
        return this.db.transaction(() => {
            const { room, member } = this.resolveWorker(token)
            const existing = this.db.prepare('SELECT * FROM room_events WHERE room_id=? AND command_id=?').get(room.id, input.commandId) as EventRow | undefined
            if (existing) {
                const artifactId = String(parseJson<Record<string, unknown>>(existing.payload_json).artifactId)
                return { namespace: room.namespace, artifact: mapArtifact(this.db.prepare('SELECT * FROM room_artifacts WHERE id=?').get(artifactId) as ArtifactRow), event: mapEvent(existing), inserted: false }
            }
            if(this.native.getAgentProfile(room.namespace,room.id,member.id)?.archivedAt)throw new RoomConflictError('This Agent is archived and cannot submit new Room artifacts')
            if (input.assignmentId && !this.db.prepare('SELECT 1 FROM room_assignments WHERE id=? AND room_id=? AND (owner_member_id=? OR EXISTS (SELECT 1 FROM room_native_task_reservations t WHERE t.assignment_id=room_assignments.id AND t.member_id=? AND t.state="active"))').get(input.assignmentId, room.id, member.id,member.id)) {
                throw new RoomValidationError('Artifact assignment does not belong to this worker')
            }
            // The snapshot bytes are supplied by this authenticated member, not
            // read from originalPath by the Hub. A Room's optional project path
            // is only a default for *new* workers; attached members may work in
            // any directory. Treat originalPath as unverified provenance text.
            if (!isAbsolute(input.originalPath) || input.originalPath.includes('\0')) {
                throw new RoomValidationError('Artifact source path must be absolute')
            }
            const artifactId = crypto.randomUUID(), now = Date.now()
            this.db.prepare(`INSERT INTO room_artifacts
                (id, room_id, assignment_id, content_hash, display_path, original_path, snapshot_path, mime_type, size, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
                .run(artifactId, room.id, input.assignmentId ?? null, input.contentHash, input.displayPath, input.originalPath, input.snapshotPath, input.mimeType, input.size, now)
            const event = this.insertEvent(room.id, input.commandId, { id: member.id, kind: 'worker', displayName: member.display_name }, 'artifact_submitted', {
                artifactId, assignmentId: input.assignmentId ?? null, displayPath: input.displayPath,
                contentHash: input.contentHash, mimeType: input.mimeType, size: input.size
            }, [], { assignmentId: input.assignmentId ?? undefined })
            return { namespace: room.namespace, artifact: mapArtifact(this.db.prepare('SELECT * FROM room_artifacts WHERE id=?').get(artifactId) as ArtifactRow), event, inserted: true }
        })()
    }

    getArtifact(namespace: string, roomId: string, artifactId: string): RoomArtifact {
        this.requireRoom(namespace, roomId)
        const row = this.db.prepare('SELECT * FROM room_artifacts WHERE id=? AND room_id=?').get(artifactId, roomId) as ArtifactRow | undefined
        if (!row) throw new RoomNotFoundError('Artifact not found')
        return mapArtifact(row)
    }

    /**
     * Manager supervision timing (#2362). Supervision has no end of its own: it lasts until the
     * Manager or owner cancels it, or the room is archived. Only a single round is bounded.
     */
    supervisionConfig = {
        firstDelayMs: Number(process.env.AGENT_ROOM_SUPERVISION_FIRST_DELAY_MS ?? 120_000),
        intervalMs: Number(process.env.AGENT_ROOM_SUPERVISION_INTERVAL_MS ?? 600_000),
        maxBackoffMs: Number(process.env.AGENT_ROOM_SUPERVISION_MAX_BACKOFF_MS ?? 3_600_000)
    }

    /** A human message starts Manager supervision unless one is already active in the room. */
    private ensureManagerSupervision(room: RoomRow, source: RoomEvent): void {
        if (!this.readRoomSettings(room.id).autoSupervision) return
        const now = Date.now()
        const { firstDelayMs, intervalMs } = this.supervisionConfig
        // The partial unique index keeps this to one active supervision per room, even under races.
        // The first round follows shortly after the ordinary Manager wake for this same message.
        this.db.prepare(`INSERT OR IGNORE INTO room_manager_supervisions
            (id, room_id, state, source_event_id, cycle, interval_ms, next_wake_at, created_at, updated_at)
            VALUES (?, ?, 'active', ?, 0, ?, ?, ?, ?)`)
            .run(crypto.randomUUID(), room.id, source.id, intervalMs, now + firstDelayMs, now, now)
    }

    messageRecipients(namespace: string, roomId: string, userId: number): { memberIds: string[]; revision: number } {
        const room = this.requireRoom(namespace, roomId)
        if (room.owner_user_id !== userId) throw new RoomAuthorizationError('Only the room owner can view message recipients')
        const row = this.db.prepare("SELECT seq,payload_json FROM room_events WHERE room_id=? AND kind='room_recipients_updated' ORDER BY seq DESC LIMIT 1")
            .get(roomId) as { seq: number; payload_json: string } | undefined
        const ids = row ? parseJson<{ memberIds: string[] }>(row.payload_json).memberIds : [room.manager_member_id].filter(Boolean) as string[]
        const members = this.getSnapshot(namespace, roomId).members
        return { memberIds: ids.filter(id => members.some(member => member.id === id && member.state !== 'removed' && !member.archivedAt)), revision: row?.seq ?? 0 }
    }

    updateMessageRecipients(namespace: string, roomId: string, userId: number,
        input: { commandId: string; expectedRevision: number; memberIds: string[] }):
        { recipients: { memberIds: string[]; revision: number }; namespace: string; event: RoomEvent; inserted: boolean } {
        return this.db.transaction(() => {
            const room = this.requireActiveRoom(namespace, roomId)
            if (room.owner_user_id !== userId) throw new RoomAuthorizationError('Only the room owner can change message recipients')
            const prior = this.db.prepare('SELECT * FROM room_events WHERE room_id=? AND command_id=?').get(roomId, input.commandId) as EventRow | undefined
            if (prior) {
                const payload = parseJson<Record<string, unknown>>(prior.payload_json)
                if (prior.kind !== 'room_recipients_updated' || prior.actor_id !== `human:${userId}` || payload.expectedRevision !== input.expectedRevision
                    || JSON.stringify(payload.memberIds) !== JSON.stringify(input.memberIds)) throw new RoomConflictError('Command ID was already used for a different request')
                return { recipients: this.messageRecipients(namespace, roomId, userId), namespace: room.namespace, event: mapEvent(prior), inserted: false }
            }
            if (this.messageRecipients(namespace, roomId, userId).revision !== input.expectedRevision)
                throw new RoomConflictError('Message recipients changed; refresh and try again')
            const members = this.getSnapshot(namespace, roomId).members
            if (!input.memberIds.length || input.memberIds.length > 32 || new Set(input.memberIds).size !== input.memberIds.length
                || input.memberIds.some(id => !members.some(member => member.id === id && member.state !== 'removed' && !member.archivedAt)))
                throw new RoomValidationError('Choose up to 32 active Agents from this Room')
            const event = this.insertEvent(roomId, input.commandId, humanActor(userId), 'room_recipients_updated',
                { memberIds: input.memberIds, expectedRevision: input.expectedRevision })
            return { recipients: { memberIds: input.memberIds, revision: event.seq }, namespace: room.namespace, event, inserted: true }
        })()
    }

    private readRoomSettings(roomId: string): { autoSupervision: boolean; revision: number } {
        // Settings are durable, owner-authored events in the existing Room journal.
        // No new table/schema or native Agent configuration is required.
        const row = this.db.prepare("SELECT seq,payload_json FROM room_events WHERE room_id=? AND kind='room_settings_updated' ORDER BY seq DESC LIMIT 1")
            .get(roomId) as { seq: number; payload_json: string } | undefined
        return row ? { autoSupervision: parseJson<{ autoSupervision: boolean }>(row.payload_json).autoSupervision, revision: row.seq }
            : { autoSupervision: true, revision: 0 }
    }

    roomSettings(namespace: string, roomId: string, userId: number): { autoSupervision: boolean; revision: number } {
        const room = this.requireRoom(namespace, roomId)
        if (room.owner_user_id !== userId) throw new RoomAuthorizationError('Only the room owner can view Room settings')
        return this.readRoomSettings(roomId)
    }

    updateRoomSettings(namespace: string, roomId: string, userId: number,
        input: { commandId: string; expectedRevision: number; autoSupervision: boolean }):
        { settings: { autoSupervision: boolean; revision: number }; namespace: string; event: RoomEvent; inserted: boolean } {
        return this.db.transaction(() => {
            const room = this.requireActiveRoom(namespace, roomId)
            if (room.owner_user_id !== userId) throw new RoomAuthorizationError('Only the room owner can change Room settings')
            const prior = this.db.prepare('SELECT * FROM room_events WHERE room_id=? AND command_id=?').get(roomId, input.commandId) as EventRow | undefined
            if (prior) {
                const payload = parseJson<Record<string, unknown>>(prior.payload_json)
                if (prior.kind !== 'room_settings_updated' || payload.autoSupervision !== input.autoSupervision || payload.expectedRevision !== input.expectedRevision) {
                    throw new RoomConflictError('Command ID was already used for a different request')
                }
                return { settings: this.readRoomSettings(roomId), namespace: room.namespace, event: mapEvent(prior), inserted: false }
            }
            if (this.readRoomSettings(roomId).revision !== input.expectedRevision) throw new RoomConflictError('Room settings changed; refresh and try again')
            const now = Date.now()
            if (!input.autoSupervision) {
                // Only unsent supervision wakes can be canceled. Ordinary input and
                // sending/unknown/accepted deliveries remain intact and never replay.
                this.db.prepare(`UPDATE room_deliveries SET state='canceled',updated_at=?,last_error='Automatic supervision disabled'
                    WHERE room_id=? AND state='pending' AND event_id IN
                    (SELECT event_id FROM room_reminder_receipts WHERE room_id=? AND provider='room-supervision')`)
                    .run(now, roomId, roomId)
                this.db.prepare(`UPDATE room_manager_supervisions SET state='cancelled',ended_by=?,
                    end_reason='automatic supervision disabled',ended_at=?,updated_at=? WHERE room_id=? AND state='active'`)
                    .run(`human:${userId}`, now, now, roomId)
            }
            const event = this.insertEvent(roomId, input.commandId, humanActor(userId), 'room_settings_updated',
                { autoSupervision: input.autoSupervision, expectedRevision: input.expectedRevision })
            return { settings: { autoSupervision: input.autoSupervision, revision: event.seq }, namespace: room.namespace, event, inserted: true }
        })()
    }

    activeManagerSupervision(namespace: string, roomId: string, userId: number): { id: string; cycle: number; nextWakeAt: number; sourceEventId: string } | null {
        const room = this.requireRoom(namespace, roomId)
        if (room.owner_user_id !== userId) throw new RoomAuthorizationError('Only the room owner can view Manager supervision')
        const row = this.db.prepare("SELECT * FROM room_manager_supervisions WHERE room_id=? AND state='active'").get(roomId) as SupervisionRow | undefined
        return row ? { id: row.id, cycle: row.cycle, nextWakeAt: row.next_wake_at, sourceEventId: row.source_event_id } : null
    }

    /** One durable task, even if its most recent round was delivered or the task was cancelled. */
    latestManagerSupervision(namespace: string, roomId: string, userId: number): RoomManagerSupervisionSummary | null {
        const room = this.requireRoom(namespace, roomId)
        if (room.owner_user_id !== userId) throw new RoomAuthorizationError('Only the room owner can view Manager supervision')
        const row = this.db.prepare(`SELECT s.id, s.state, s.cycle, s.next_wake_at, s.ended_at, s.end_reason,
                e.created_at AS last_round_at, json_extract(e.payload_json, '$.wakeState') AS last_wake_state,
                (SELECT d.state FROM room_deliveries d
                    WHERE d.event_id=e.id AND d.member_id=room.manager_member_id
                    ORDER BY d.control_epoch DESC, d.created_at DESC, d.id DESC LIMIT 1) AS last_delivery_state
            FROM room_manager_supervisions s
            JOIN room_rooms room ON room.id=s.room_id
            LEFT JOIN room_reminder_receipts rr ON rr.provider='room-supervision' AND rr.reminder_id=s.id
                AND rr.cycle_id=CAST(s.cycle AS TEXT)
            LEFT JOIN room_events e ON e.id=rr.event_id
            WHERE s.room_id=?
            ORDER BY CASE WHEN s.state='active' THEN 0 ELSE 1 END, s.created_at DESC, s.id DESC LIMIT 1`)
            .get(roomId) as { id: string; state: RoomManagerSupervisionSummary['state']; cycle: number;
                next_wake_at: number; ended_at: number | null; end_reason: string | null;
                last_round_at: number | null; last_wake_state: RoomManagerSupervisionSummary['lastWakeState']; last_delivery_state: string | null } | undefined
        return row ? { id: row.id, state: row.state, cycle: row.cycle,
            nextWakeAt: row.state === 'active' ? row.next_wake_at : null,
            lastRoundAt: row.last_round_at, lastWakeState: row.last_wake_state,
            lastDeliveryState: row.last_delivery_state, endedAt: row.ended_at, endReason: row.end_reason } : null
    }

    private supervisionStatusLines(room: RoomRow, now: number): string[] {
        const members = this.db.prepare("SELECT * FROM room_members WHERE room_id=? AND state!='removed' ORDER BY kind DESC, created_at").all(room.id) as MemberRow[]
        const reachLimits = new Map(this.reachLimitStatuses(room.namespace, room.id, now).map(item => [item.memberId, item]))
        return members.map(member => {
            const last = this.db.prepare("SELECT seq, created_at FROM room_events WHERE room_id=? AND actor_id=? AND kind='message' ORDER BY seq DESC LIMIT 1")
                .get(room.id, member.id) as { seq: number; created_at: number } | undefined
            const deliveries = this.db.prepare(`SELECT
                COALESCE(SUM(CASE WHEN state='pending' THEN 1 ELSE 0 END), 0) AS pending,
                COALESCE(SUM(CASE WHEN state='sending' THEN 1 ELSE 0 END), 0) AS sending,
                COALESCE(SUM(CASE WHEN state='unknown' THEN 1 ELSE 0 END), 0) AS unknown
                FROM room_deliveries WHERE room_id=? AND member_id=?`).get(room.id, member.id) as { pending: number; sending: number; unknown: number }
            const spoke = last ? `last Room message #${last.seq} ${Math.max(0, Math.round((now - last.created_at) / 60_000))} min ago` : 'no Room message recorded'
            const reach = reachLimits.get(member.id)
            const limit = reach ? `; bound native session limit ${reach.phase}${reach.resetAt ? ` (provider reset hint ${new Date(reach.resetAt).toISOString()}, not proof of recovery)` : ''}` : ''
            return `- @${roomMemberHandle(mapMember(member))} (${member.kind}): Room member state ${member.state}${member.automation_held ? ', automation held by owner' : ''}; ${spoke}; deliveries pending ${deliveries.pending}, sending ${deliveries.sending}, unknown ${deliveries.unknown}${limit}`
        })
    }

    /**
     * Records every due round for the whole Room, but delivers only to the current Manager when safe.
     * The round is claimed by compare-and-swap and recorded as a reminder receipt, so concurrent Hubs,
     * repeated calls or a restart never duplicate a record or wake; missed rounds are not replayed.
     * A held, detached or offline Manager, or one still owing an earlier wake, gets no new delivery
     * and the next round backs off. Rooms that are no longer active
     * stop their supervision; nothing else ends it but a cancel.
     */
    claimDueSupervisionWakes(now = Date.now()): Array<{ namespace: string; event: RoomEvent; deliveries: RoomDelivery[] }> {
        const due = this.db.prepare("SELECT * FROM room_manager_supervisions WHERE state='active' AND next_wake_at<=? ORDER BY next_wake_at LIMIT 50").all(now) as SupervisionRow[]
        const posted: Array<{ namespace: string; event: RoomEvent; deliveries: RoomDelivery[] }> = []
        for (const row of due) {
            const result = this.db.transaction(() => {
                const room = this.db.prepare('SELECT * FROM room_rooms WHERE id=?').get(row.room_id) as RoomRow | undefined
                if (!room || room.lifecycle_state !== 'active' || !this.readRoomSettings(room.id).autoSupervision) {
                    this.db.prepare("UPDATE room_manager_supervisions SET state='stopped', end_reason='room is not active', ended_at=?, updated_at=? WHERE id=? AND state='active'").run(now, now, row.id)
                    return null
                }
                const actor = { id: 'reminder:room-supervision', kind: 'reminder' as const, displayName: 'Supervision' }
                const manager = this.db.prepare("SELECT * FROM room_members WHERE id=? AND room_id=? AND kind='manager'").get(room.manager_member_id, room.id) as MemberRow | undefined
                const reachable = Boolean(manager && (manager.state === 'ready' || manager.state === 'busy') && manager.automation_held === 0 && manager.execution_backend === 'native-hapi' && manager.session_id && this.nativeMemberBindingValid(room.namespace,manager))
                // A wake that has not reached the Manager yet is not stacked on: one outstanding wake at most.
                const outstanding = this.db.prepare(`SELECT 1 FROM room_deliveries d JOIN room_reminder_receipts r ON r.event_id=d.event_id
                    WHERE r.provider='room-supervision' AND r.reminder_id=? AND d.state IN ('pending','sending','unknown') LIMIT 1`).get(row.id)
                const deliver = reachable && !outstanding
                const idle = deliver ? 0 : row.idle_rounds + 1
                const delay = deliver ? row.interval_ms : Math.min(row.interval_ms * 2 ** Math.min(idle - 1, 10), this.supervisionConfig.maxBackoffMs)
                const cycle = row.cycle + 1
                const claimed = this.db.prepare("UPDATE room_manager_supervisions SET cycle=?, idle_rounds=?, next_wake_at=?, updated_at=? WHERE id=? AND state='active' AND cycle=?")
                    .run(cycle, idle, now + delay, now, row.id, row.cycle)
                if (claimed.changes !== 1) return null
                const receipt = this.db.prepare("SELECT 1 FROM room_reminder_receipts WHERE provider='room-supervision' AND reminder_id=? AND cycle_id=?").get(row.id, String(cycle))
                if (receipt) return null
                const source = this.db.prepare('SELECT seq FROM room_events WHERE id=?').get(row.source_event_id) as { seq: number } | undefined
                const text = [
                    `${deliver ? '@manager ' : ''}[Supervision round ${cycle}] Owner message #${source?.seq ?? '?'} is under supervision until you cancel it.`,
                    `Manager wake: ${deliver ? 'queued for the current Manager' : outstanding ? 'deferred; prior supervision delivery is pending, sending or unknown' : 'deferred; Manager is unavailable or automation is held'}.`,
                    'Agent status from Room records (not native turn state, task progress or proof of completion):',
                    ...this.supervisionStatusLines(room, now),
                    'Read room_read and room_status, report each agent\'s actual state to the owner, and decide the next step. Do not approve permissions or answer questions on the owner\'s behalf.',
                    `When no further supervision is needed, post exactly: ROOM_SUPERVISION_V1 {"action":"cancel","supervisionId":"${row.id}"}`
                ].join('\n')
                const event = this.insertEvent(room.id, `supervision:${row.id}:${cycle}`, actor, 'reminder_received', {
                    provider: 'room-supervision', supervisionId: row.id, cycle, text, memberId: room.manager_member_id,
                    wakeState: deliver ? 'queued' : 'deferred'
                }, [])
                this.db.prepare('INSERT INTO room_reminder_receipts(provider, reminder_id, cycle_id, room_id, event_id, created_at) VALUES (?, ?, ?, ?, ?, ?)')
                    .run('room-supervision', row.id, String(cycle), room.id, event.id, now)
                if (deliver && manager) this.db.prepare(`INSERT INTO room_deliveries
                    (id, room_id, event_id, member_id, session_id, control_epoch, state, created_at, updated_at)
                    VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)`).run(crypto.randomUUID(), room.id, event.id, manager.id, manager.session_id, manager.control_epoch, now, now)
                return { namespace: room.namespace, event, deliveries: this.listDeliveriesForEvent(event.id) }
            })()
            if (result) posted.push(result)
        }
        return posted
    }

    private cancelSupervision(room: RoomRow, supervisionId: string, commandId: string, actor: RoomActor, endedBy: string): { namespace: string; event: RoomEvent; inserted: boolean } {
        const prior = this.db.prepare('SELECT * FROM room_events WHERE room_id=? AND command_id=?').get(room.id, commandId) as EventRow | undefined
        if (prior) {
            const payload = parseJson<Record<string, unknown>>(prior.payload_json)
            if (prior.kind !== 'reminder_received' || payload.action !== 'cancelled' || payload.supervisionId !== supervisionId) {
                throw new RoomConflictError('Command ID was already used for a different request')
            }
            return { namespace: room.namespace, event: mapEvent(prior), inserted: false }
        }
        const now = Date.now()
        const cancelled = this.db.prepare("UPDATE room_manager_supervisions SET state='cancelled', ended_by=?, end_reason='cancelled', ended_at=?, updated_at=? WHERE id=? AND room_id=? AND state='active'")
            .run(endedBy, now, now, supervisionId, room.id)
        if (cancelled.changes !== 1) throw new RoomConflictError('That supervision is not active in this room')
        const event = this.insertEvent(room.id, commandId, actor, 'reminder_received', {
            provider: 'room-supervision', supervisionId, action: 'cancelled',
            text: `Manager supervision ${supervisionId} was cancelled by ${actor.displayName}.${this.readRoomSettings(room.id).autoSupervision ? ' The next owner message starts a new one.' : ''}`
        })
        return { namespace: room.namespace, event, inserted: true }
    }

    /** The current Manager cancels supervision with its own room_post credential (#2368). */
    cancelSupervisionFromWorker(token: string, input: { commandId: string; supervisionId: string }): { namespace: string; event: RoomEvent; inserted: boolean } {
        return this.db.transaction(() => {
            const { room, member } = this.resolveWorker(token)
            if (room.lifecycle_state !== 'active') throw new RoomConflictError('Room is deleted')
            if (member.kind !== 'manager' || member.id !== room.manager_member_id) throw new RoomAuthorizationError('Only the current Manager can cancel Manager supervision')
            return this.cancelSupervision(room, input.supervisionId, input.commandId, { id: member.id, kind: 'manager', displayName: member.display_name }, `manager:${member.id}`)
        })()
    }

    cancelSupervisionFromOwner(namespace: string, roomId: string, userId: number, input: { commandId: string; supervisionId: string }): { namespace: string; event: RoomEvent; inserted: boolean } {
        return this.db.transaction(() => {
            const room = this.requireActiveRoom(namespace, roomId)
            if (room.owner_user_id !== userId) throw new RoomAuthorizationError('Only the room owner can cancel Manager supervision')
            return this.cancelSupervision(room, input.supervisionId, input.commandId, humanActor(userId), `human:${userId}`)
        })()
    }

    /** Owner-only, monotonic dismissal journal; unrelated read/delivery/task state is untouched. */
    ownerReplyDismissals(namespace: string, roomId: string, userId: number): string[] {
        const room = this.requireRoom(namespace, roomId)
        if (room.owner_user_id !== userId) throw new RoomAuthorizationError('Only the room owner can clear reply requests')
        const rows = this.db.prepare("SELECT payload_json FROM room_events WHERE room_id=? AND kind='owner_reply_dismissed' AND actor_id=? ORDER BY seq")
            .all(roomId, `human:${userId}`) as Array<{payload_json:string}>
        return [...new Set(rows.flatMap(row => parseJson<{eventIds:string[]}>(row.payload_json).eventIds))]
    }

    dismissOwnerReplies(namespace: string, roomId: string, userId: number, input: {commandId:string;eventIds:string[]}): {eventIds:string[];event:RoomEvent;inserted:boolean} {
        return this.db.transaction(() => {
            this.ownerReplyDismissals(namespace, roomId, userId)
            if (!input.eventIds.length || input.eventIds.length > 200 || new Set(input.eventIds).size !== input.eventIds.length)
                throw new RoomValidationError('Choose 1-200 distinct reply requests')
            const existing = this.db.prepare('SELECT * FROM room_events WHERE room_id=? AND command_id=?').get(roomId, input.commandId) as EventRow | undefined
            if (existing) {
                if (existing.kind !== 'owner_reply_dismissed' || existing.actor_id !== `human:${userId}` ||
                    JSON.stringify(parseJson<{eventIds:string[]}>(existing.payload_json).eventIds) !== JSON.stringify(input.eventIds))
                    throw new RoomConflictError('Room operation ID was used for a different reply dismissal')
                return {eventIds:this.ownerReplyDismissals(namespace,roomId,userId),event:mapEvent(existing),inserted:false}
            }
            for (const id of input.eventIds) {
                const row = this.db.prepare("SELECT payload_json FROM room_events WHERE id=? AND room_id=? AND kind='message' AND actor_kind NOT IN ('human','system')")
                    .get(id,roomId) as {payload_json:string}|undefined
                if (!row || !requestsRoomOwnerReply(String(parseJson<{text?:unknown}>(row.payload_json).text ?? '')))
                    throw new RoomValidationError('Reply request is unavailable in this Room')
            }
            const event = this.insertEvent(roomId,input.commandId,humanActor(userId),'owner_reply_dismissed',{eventIds:input.eventIds},[])
            return {eventIds:this.ownerReplyDismissals(namespace,roomId,userId),event,inserted:true}
        })()
    }

    /** Event IDs of @owner mentions this owner has already seen in this room. */
    ownerMentionReads(namespace: string, roomId: string, userId: number): string[] {
        const room = this.requireRoom(namespace, roomId)
        if (room.owner_user_id !== userId) throw new RoomAuthorizationError('Only the room owner has mention read state')
        return (this.db.prepare('SELECT event_id FROM room_owner_mention_reads WHERE room_id=? AND user_id=? ORDER BY read_at')
            .all(roomId, userId) as Array<{ event_id: string }>).map(row => row.event_id)
    }

    /** Keep the sidebar independent of the timeline window. Match the full message before clipping. */
    ownerInbox(namespace: string, roomId: string, userId: number): RoomInboxMessage[] {
        const room = this.requireRoom(namespace, roomId)
        if (room.owner_user_id !== userId) throw new RoomAuthorizationError('Only the room owner has an inbox')
        const rows = this.db.prepare(`SELECT e.id, e.seq, e.created_at, e.actor_display_name, e.payload_json
            FROM room_events e
            LEFT JOIN room_owner_mention_reads r ON r.room_id=e.room_id AND r.user_id=? AND r.event_id=e.id
            LEFT JOIN room_owner_message_stars s ON s.room_id=e.room_id AND s.user_id=? AND s.event_id=e.id
            WHERE e.room_id=? AND e.kind='message' AND e.actor_kind!='human'
              AND (r.event_id IS NULL OR s.event_id IS NOT NULL) AND instr(e.payload_json, '@')>0
            ORDER BY e.seq`).all(userId, userId, roomId) as Pick<EventRow, 'id' | 'seq' | 'created_at' | 'actor_display_name' | 'payload_json'>[]
        const inbox: RoomInboxMessage[] = []
        for (const row of rows) {
            const text = parseJson<{ text?: unknown }>(row.payload_json).text
            if (typeof text !== 'string' || !mentionsRoomOwner(text)) continue
            inbox.push({ id: row.id, seq: row.seq, createdAt: row.created_at,
                actor: { displayName: row.actor_display_name }, payload: { text: text.slice(0, 320) } })
        }
        return inbox
    }

    ownerMessageStars(namespace: string, roomId: string, userId: number): string[] {
        const room = this.requireRoom(namespace, roomId)
        if (room.owner_user_id !== userId) throw new RoomAuthorizationError('Only the room owner has message stars')
        return (this.db.prepare(`SELECT event_id FROM room_owner_message_stars
            WHERE room_id=? AND user_id=? ORDER BY starred_at DESC, rowid DESC`)
            .all(roomId, userId) as Array<{ event_id: string }>).map(row => row.event_id)
    }

    setOwnerMessageStar(namespace: string, roomId: string, userId: number, eventId: string, starred: boolean): string[] {
        return this.db.transaction(() => {
            const room = this.requireActiveRoom(namespace, roomId)
            if (room.owner_user_id !== userId) throw new RoomAuthorizationError('Only the room owner has message stars')
            const row = this.db.prepare(`SELECT payload_json FROM room_events
                WHERE id=? AND room_id=? AND kind='message' AND actor_kind!='human'`)
                .get(eventId, roomId) as { payload_json: string } | undefined
            const value = row ? parseJson<{ text?: unknown }>(row.payload_json).text : undefined
            if (typeof value !== 'string' || !mentionsRoomOwner(value)) {
                throw new RoomValidationError('Only messages addressed to the room owner can be starred')
            }
            if (starred) {
                this.db.prepare(`INSERT OR IGNORE INTO room_owner_message_stars(room_id, user_id, event_id, starred_at)
                    VALUES (?, ?, ?, ?)`).run(roomId, userId, eventId, Date.now())
            } else {
                this.db.prepare('DELETE FROM room_owner_message_stars WHERE room_id=? AND user_id=? AND event_id=?')
                    .run(roomId, userId, eventId)
            }
            return this.ownerMessageStars(namespace, roomId, userId)
        })()
    }

    /** Human read confirmation covers only visible messages addressed to this owner. */
    markMessagesRead(namespace: string, roomId: string, userId: number, eventIds?: string[]): { marked: number } {
        return eventIds ? this.markOwnerMentionsRead(namespace, roomId, userId, eventIds)
            : this.markAllOwnerMentionsRead(namespace, roomId, userId)
    }

    /** Idempotently marks @owner mention events as seen. Anything that is not such an event in this room is ignored. */
    markOwnerMentionsRead(namespace: string, roomId: string, userId: number, eventIds: string[]): { marked: number } {
        return this.db.transaction(() => {
            const room = this.requireRoom(namespace, roomId)
            if (room.owner_user_id !== userId) throw new RoomAuthorizationError('Only the room owner has mention read state')
            const now = Date.now()
            let marked = 0
            for (const eventId of new Set(eventIds)) {
                const row = this.db.prepare("SELECT payload_json FROM room_events WHERE id=? AND room_id=? AND kind='message' AND actor_kind!='human'")
                    .get(eventId, roomId) as { payload_json: string } | undefined
                const text = row ? parseJson<{ text?: unknown }>(row.payload_json).text : undefined
                if (typeof text !== 'string' || !mentionsRoomOwner(text)) continue
                marked += this.db.prepare('INSERT OR IGNORE INTO room_owner_mention_reads(room_id, user_id, event_id, read_at) VALUES (?, ?, ?, ?)')
                    .run(roomId, userId, eventId, now).changes
            }
            return { marked }
        })()
    }

    /** Marks every existing agent @owner mention in this room as read, including unloaded history. */
    markAllOwnerMentionsRead(namespace: string, roomId: string, userId: number): { marked: number } {
        return this.db.transaction(() => {
            const room = this.requireRoom(namespace, roomId)
            if (room.owner_user_id !== userId) throw new RoomAuthorizationError('Only the room owner has mention read state')
            const candidates = this.db.prepare(`
                SELECT e.id, e.payload_json FROM room_events e
                LEFT JOIN room_owner_mention_reads r ON r.room_id=e.room_id AND r.user_id=? AND r.event_id=e.id
                WHERE e.room_id=? AND e.kind='message' AND e.actor_kind!='human'
                  AND r.event_id IS NULL AND instr(e.payload_json, '@')>0
            `).all(userId, roomId) as Array<{ id: string; payload_json: string }>
            const insert = this.db.prepare('INSERT OR IGNORE INTO room_owner_mention_reads(room_id, user_id, event_id, read_at) VALUES (?, ?, ?, ?)')
            const now = Date.now()
            let marked = 0
            for (const candidate of candidates) {
                const text = parseJson<{ text?: unknown }>(candidate.payload_json).text
                if (typeof text === 'string' && mentionsRoomOwner(text)) {
                    marked += insert.run(roomId, userId, candidate.id, now).changes
                }
            }
            return { marked }
        })()
    }

    createReminderCredential(namespace: string, roomId: string, userId: number): { token: string; roomId: string } {
        return this.db.transaction(() => {
            const room = this.requireActiveRoom(namespace, roomId)
            if (room.owner_user_id !== userId) throw new RoomAuthorizationError('Only the room owner can create a reminder credential')
            const token = `reminder_${randomBytes(32).toString('base64url')}`, now = Date.now()
            this.db.prepare('UPDATE room_reminder_credentials SET revoked_at=? WHERE room_id=? AND revoked_at IS NULL').run(now, roomId)
            this.db.prepare('INSERT INTO room_reminder_credentials(id, room_id, token_hash, created_at) VALUES (?, ?, ?, ?)')
                .run(crypto.randomUUID(), roomId, createHash('sha256').update(token).digest('hex'), now)
            return { token, roomId }
        })()
    }

    receiveReminder(token: string, input: RoomReminderEvent): { namespace: string; event: RoomEvent; inserted: boolean } {
        return this.db.transaction(() => {
            const hash = createHash('sha256').update(token).digest('hex')
            const credential = this.db.prepare('SELECT room_id FROM room_reminder_credentials WHERE token_hash=? AND revoked_at IS NULL').get(hash) as { room_id: string } | undefined
            if (!credential) throw new RoomAuthorizationError('Invalid or revoked reminder credential')
            const room = this.db.prepare('SELECT * FROM room_rooms WHERE id=?').get(credential.room_id) as RoomRow | undefined
            if (!room) throw new RoomNotFoundError('Room not found')
            this.requireActiveRoom(room.namespace, room.id)
            const existing = this.db.prepare(`SELECT e.* FROM room_reminder_receipts r JOIN room_events e ON e.id=r.event_id
                WHERE r.provider=? AND r.reminder_id=? AND r.cycle_id=?`).get(input.provider, input.reminderId, input.cycleId) as EventRow | undefined
            if (existing) {
                if (existing.room_id !== room.id) throw new RoomConflictError('Reminder cycle belongs to another room')
                return { namespace: room.namespace, event: mapEvent(existing), inserted: false }
            }
            const event = this.insertEvent(room.id, input.commandId, { id: `reminder:${input.provider}`, kind: 'reminder', displayName: 'Reminder' }, 'reminder_received', {
                provider: input.provider, reminderId: input.reminderId, cycleId: input.cycleId, text: input.text
            })
            this.db.prepare('INSERT INTO room_reminder_receipts(provider, reminder_id, cycle_id, room_id, event_id, created_at) VALUES (?, ?, ?, ?, ?, ?)')
                .run(input.provider, input.reminderId, input.cycleId, room.id, event.id, Date.now())
            return { namespace: room.namespace, event, inserted: true }
        })()
    }

    /**
     * A reminder may target an active Web Terminal worker, or this room's current Manager. The
     * Monitor token authenticates the reminder, so this resolver is deliberately independent of the
     * member-tools bridge rules (resolveLocalWorker), which govern a member speaking for itself.
     */
    private resolveLocalReminderTarget(roomId: string, memberId: string): { room: RoomRow; member: MemberRow } {
        const room = this.db.prepare('SELECT * FROM room_rooms WHERE id=?').get(roomId) as RoomRow | undefined
        if (!room) throw new RoomAuthorizationError('Agent is not an active member of this room')
        this.requireActiveRoom(room.namespace, room.id)
        const member = this.db.prepare("SELECT * FROM room_members WHERE id=? AND room_id=? AND state!='removed'").get(memberId, roomId) as MemberRow | undefined
        if (!member || !(member.kind === 'worker' || (member.kind === 'manager' && member.id === room.manager_member_id))) {
            throw new RoomAuthorizationError('Agent is not an active member of this room')
        }
        if (this.native.getAgentProfile(room.namespace, room.id, member.id)?.archivedAt) throw new RoomConflictError('Archived Agent cannot receive reminders')
        if (member.execution_backend !== 'native-hapi' || !member.session_id || !this.nativeMemberBindingValid(room.namespace, member, undefined, true)) throw new RoomAuthorizationError('Reminder target has no exact native session')
        return { room, member }
    }

    receiveLocalReminder(roomId: string, memberId: string, input: RoomReminderEvent): { namespace: string; event: RoomEvent; inserted: boolean; text: string } {
        return this.db.transaction(() => {
            const { room, member } = this.resolveLocalReminderTarget(roomId, memberId)
            const existing = this.db.prepare(`SELECT e.* FROM room_reminder_receipts r JOIN room_events e ON e.id=r.event_id
                WHERE r.provider=? AND r.reminder_id=? AND r.cycle_id=?`).get(input.provider, input.reminderId, input.cycleId) as EventRow | undefined
            if (existing) {
                if (existing.room_id !== room.id) throw new RoomConflictError('Reminder cycle belongs to another room')
                return { namespace: room.namespace, event: mapEvent(existing), inserted: false, text: String(parseJson<Record<string, unknown>>(existing.payload_json).text ?? '') }
            }
            const text = `@${roomMemberHandle(mapMember(member))} [Reminder] ${input.text}`
            const event = this.insertEvent(room.id, input.commandId, { id: `reminder:${input.provider}`, kind: 'reminder', displayName: 'Monitor' }, 'reminder_received', {
                provider: input.provider, reminderId: input.reminderId, cycleId: input.cycleId, text, memberId
            }, [memberId])
            this.db.prepare('INSERT INTO room_reminder_receipts(provider, reminder_id, cycle_id, room_id, event_id, created_at) VALUES (?, ?, ?, ?, ?, ?)')
                .run(input.provider, input.reminderId, input.cycleId, room.id, event.id, Date.now())
            if (member.execution_backend === 'native-hapi' && member.session_id) {
                const now = Date.now()
                this.db.prepare(`INSERT INTO room_deliveries
                    (id, room_id, event_id, member_id, session_id, control_epoch, state, created_at, updated_at)
                    VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)`).run(crypto.randomUUID(), room.id, event.id, member.id, member.session_id, member.control_epoch, now, now)
            }
            return { namespace: room.namespace, event, inserted: true, text }
        })()
    }

    localReminderDelivery(roomId: string, reminderId: string, now = Date.now()): { eventId: string; state: RoomDelivery['state'] | 'unavailable'; uncertaintyReason: string | null;
        attention: RoomReminder['terminal_delivery_attention'] } | null {
        const row = this.db.prepare(`SELECT r.event_id AS event_id, d.member_id AS member_id, d.session_id AS session_id,
            d.control_epoch AS control_epoch, d.updated_at AS updated_at, d.state AS state,
            d.uncertainty_reason AS uncertainty_reason
            FROM room_reminder_receipts r LEFT JOIN room_deliveries d ON d.event_id=r.event_id
            WHERE r.room_id=? AND r.provider='monitor-reminders' AND r.reminder_id=?
            ORDER BY r.created_at DESC LIMIT 1`).get(roomId, reminderId) as {
                event_id: string; member_id: string | null; session_id: string | null; control_epoch: number | null;
                updated_at: number | null; state: RoomDelivery['state'] | null; uncertainty_reason: string | null
            } | undefined
        if (!row) return null
        const attention = this.claudeAwaitingDeliveryAttention(roomId, row, now)
        return { eventId: row.event_id, state: row.state ?? 'unavailable',
            uncertaintyReason: row.uncertainty_reason, attention }
    }

    listDeliveryAttention(namespace: string, roomId: string, userId: number, deliveryIds: string[], now = Date.now()):
        Record<string, RoomReminder['terminal_delivery_attention']> {
        const room = this.requireRoom(namespace, roomId)
        if (room.owner_user_id !== userId) throw new RoomAuthorizationError('Only the room owner may inspect delivery attention')
        if (deliveryIds.length > 500) throw new RoomValidationError('Too many deliveries')
        const read = this.db.prepare(`SELECT id,event_id,member_id,session_id,control_epoch,updated_at,state,uncertainty_reason
            FROM room_deliveries WHERE room_id=? AND id=?`)
        const attention: Record<string, RoomReminder['terminal_delivery_attention']> = {}
        for (const id of new Set(deliveryIds)) {
            const row = read.get(roomId, id) as (Pick<DeliveryRow, 'event_id' | 'member_id' | 'session_id' | 'control_epoch' |
                'updated_at' | 'state' | 'uncertainty_reason'> & { id: string }) | undefined
            if (row) attention[id] = this.claudeAwaitingDeliveryAttention(roomId, row, now)
        }
        return attention
    }

    private claudeAwaitingDeliveryAttention(roomId: string, row: {
        event_id: string; member_id: string | null; session_id: string | null; control_epoch: number | null;
        updated_at: number | null; state: RoomDelivery['state'] | null; uncertainty_reason: string | null
    }, now: number): RoomReminder['terminal_delivery_attention'] {
        let attention: RoomReminder['terminal_delivery_attention'] = null
        if (row.member_id && isClaudeAwaitingNativeTurn(row.state, row.uncertainty_reason)) {
            const binding = this.db.prepare(`SELECT b.* FROM room_claude_bindings b JOIN room_members m ON m.id=b.member_id
                WHERE b.room_id=? AND b.member_id=? AND b.control_epoch=? AND b.wake_event_id=?
                AND b.wake_ack_at IS NOT NULL AND m.machine_id=? AND m.provider='claude' AND m.state!='removed'
                AND m.control_epoch=b.control_epoch`)
                .get(roomId, row.member_id, row.control_epoch, row.event_id, row.session_id) as ClaudeBindingRow | undefined
            if (binding) {
                const prompt = this.db.prepare(`SELECT 1 FROM room_native_prompts WHERE room_id=? AND member_id=?
                    AND provider='claude' AND kind='permission' AND session_id=? AND pane_id=? AND socket=?
                    AND control_epoch=? AND created_at>=? AND expires_at>? AND state IN ('pending','fallback') LIMIT 1`)
                    .get(roomId, row.member_id, binding.claude_session_id, binding.pane_id, binding.tmux_socket,
                        binding.control_epoch, binding.wake_ack_at, now)
                if (prompt) attention = 'native_prompt'
                else if (binding.state_at >= binding.wake_ack_at! && now - binding.updated_at <= 90_000 &&
                    (binding.state === 'waiting_approval' || binding.state === 'waiting_user'))
                    attention = binding.state
            }
            // This is a visibility timeout only. The delivery remains unknown;
            // elapsed time is never evidence of a provider failure or a reply.
            if (!attention && now - Math.max(row.updated_at ?? 0, binding?.wake_ack_at ?? 0) >= 180_000)
                attention = 'stalled'
        }
        return attention
    }

    recordSocketWatch(roomId: string, commandId: string, phase: 'alert' | 'recovered', issues: string[]): { namespace: string; event: RoomEvent; inserted: boolean } {
        return this.db.transaction(() => {
            const room = this.db.prepare('SELECT * FROM room_rooms WHERE id=?').get(roomId) as RoomRow | undefined
            if (!room) throw new RoomNotFoundError('Room not found')
            const prior = this.db.prepare('SELECT * FROM room_events WHERE room_id=? AND command_id=?').get(roomId, commandId) as EventRow | undefined
            if (prior) return { namespace: room.namespace, event: mapEvent(prior), inserted: false }
            const text = phase === 'alert'
                ? `Web Terminal socket guard needs attention: ${issues.join(', ')}. No sessions were changed. Inspect the production socket and instance marker.`
                : 'Web Terminal socket guard recovered: the legacy socket is absent and the production socket and instance marker match again.'
            const event = this.insertEvent(roomId, commandId, { id: 'system:socket-watch', kind: 'system', displayName: 'Socket watch' }, 'attention_required', { text, phase, issues })
            return { namespace: room.namespace, event, inserted: true }
        })()
    }

    diagnostics(namespace: string): { roomCount: number; pendingDeliveries: number; unknownDeliveries: number; oldestPendingAt: number | null; lastManagerDecisionAt: number | null; roomSchemaVersion: number } {
        const row = this.db.prepare(`SELECT
            (SELECT COUNT(*) FROM room_rooms WHERE namespace=?) room_count,
            (SELECT COUNT(*) FROM room_deliveries d JOIN room_rooms r ON r.id=d.room_id WHERE r.namespace=? AND d.state='pending') pending,
            (SELECT COUNT(*) FROM room_deliveries d JOIN room_rooms r ON r.id=d.room_id WHERE r.namespace=? AND d.state='unknown') unknown,
            (SELECT MIN(d.created_at) FROM room_deliveries d JOIN room_rooms r ON r.id=d.room_id WHERE r.namespace=? AND d.state='pending') oldest,
            (SELECT MAX(md.created_at) FROM room_manager_decisions md JOIN room_rooms r ON r.id=md.room_id WHERE r.namespace=?) last_decision`)
            .get(namespace, namespace, namespace, namespace, namespace) as { room_count: number; pending: number; unknown: number; oldest: number | null; last_decision: number | null }
        return { roomCount: row.room_count, pendingDeliveries: row.pending, unknownDeliveries: row.unknown,
            oldestPendingAt: row.oldest, lastManagerDecisionAt: row.last_decision, roomSchemaVersion: ROOM_SCHEMA_VERSION }
    }

    findActiveMembershipBySession(namespace: string, sessionId: string): { roomId: string; memberId: string } | null {
        const row = this.db.prepare(`SELECT m.room_id, m.id member_id FROM room_members m JOIN room_rooms r ON r.id=m.room_id
            WHERE r.namespace=? AND m.session_id=? AND m.state!='removed'`).get(namespace, sessionId) as { room_id: string; member_id: string } | undefined
        return row ? { roomId: row.room_id, memberId: row.member_id } : null
    }

    listDeliveriesForEvent(eventId: string): RoomDelivery[] {
        return (this.db.prepare('SELECT * FROM room_deliveries WHERE event_id=? ORDER BY created_at').all(eventId) as DeliveryRow[]).map(mapDelivery)
    }

    getDeliveryEnvelope(deliveryId: string): { delivery: RoomDelivery; namespace: string; text: string; notice: boolean; images: RoomImage[]; assignmentId: string | null; rosterVersion: number } {
        const row = this.db.prepare(`SELECT d.*, r.namespace, r.roster_version, e.seq event_seq, e.actor_display_name, e.actor_kind, e.payload_json, e.assignment_id, e.cause_event_id,
                COALESCE(s.delivered_roster_version, 0) delivered_roster_version
            FROM room_deliveries d JOIN room_rooms r ON r.id=d.room_id JOIN room_events e ON e.id=d.event_id
            LEFT JOIN room_member_read_state s ON s.member_id=d.member_id WHERE d.id=?`).get(deliveryId) as (DeliveryRow & {
                namespace: string; roster_version: number; event_seq: number; actor_display_name: string; actor_kind: string;
                payload_json: string; assignment_id: string | null; cause_event_id: string | null; delivered_roster_version: number
            }) | undefined
        if (!row) throw new RoomNotFoundError('Delivery not found')
        const payload = parseJson<Record<string, unknown>>(row.payload_json)
        const imageIds = Array.isArray(payload.imageIds) ? payload.imageIds : []
        const images = imageIds.map(id => {
            if (typeof id !== 'string') throw new RoomValidationError('Invalid image reference in Room event')
            const image = this.db.prepare("SELECT * FROM room_images WHERE id=? AND room_id=? AND event_id=? AND state='attached'")
                .get(id, row.room_id, row.event_id) as ImageRow | undefined
            if (!image) throw new RoomNotFoundError('Attached Room image is missing')
            return mapImage(image)
        })
        const notice = row.actor_kind !== 'human' && typeof payload.text === 'string' && /\[仅通知\]\s*$/.test(payload.text)
        const citedIds = Array.isArray(payload.referenceEventIds) ? payload.referenceEventIds as string[] : []
        const citation = citedIds.length ? '\nReferences: ' + citedIds.map(id => { const e=this.db.prepare('SELECT seq FROM room_events WHERE room_id=? AND id=?').get(row.room_id,id) as {seq:number}|undefined; return `#${e?.seq ?? '?'} (${id})`; }).join(', ') + '\nFetch exact originals with room_message before relying on them.' : ''
        let raw = citation + (typeof payload.instruction === 'string' ? payload.instruction : typeof payload.text === 'string' ? payload.text : JSON.stringify(payload))
        const recipient = this.db.prepare('SELECT kind,execution_backend,session_id FROM room_members WHERE id=? AND room_id=?')
            .get(row.member_id,row.room_id) as Pick<MemberRow,'kind'|'execution_backend'|'session_id'> | undefined
        if (recipient?.execution_backend === 'native-hapi')
            raw = `[Room role: ${recipient.kind === 'manager' ? 'Manager' : 'Agent'}]\n` + raw
        const session = recipient?.session_id && this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sessions'").get()
            ? this.db.prepare('SELECT metadata FROM sessions WHERE id=? AND namespace=?').get(recipient.session_id,row.namespace) as {metadata:string|null} | undefined : undefined
        const protocol = session?.metadata ? parseJson<Record<string,unknown>>(session.metadata).nativeRoomProtocolVersion : null
        if (recipient?.execution_backend === 'native-hapi' && (protocol === 2 || protocol === 3 || protocol === 4 || protocol === 5)) {
            const assignment = row.assignment_id ? ` · Task ${row.assignment_id}` : ''
            const cause = row.cause_event_id ? this.db.prepare('SELECT seq FROM room_events WHERE room_id=? AND id=?').get(row.room_id,row.cause_event_id) as {seq:number}|undefined : undefined
            const reference = cause ? ` · Reply to #${cause.seq}` : ''
            const body = payload.provider === 'room-supervision' && typeof payload.supervisionId === 'string'
                ? raw.split('\n').filter(line => !line.startsWith('Read room_read and room_status,') && !line.startsWith('When no further supervision is needed,')).join('\n') + `\nSupervision ID: ${payload.supervisionId}`
                : raw
            return {delivery:mapDelivery(row),namespace:row.namespace,notice,images,assignmentId:row.assignment_id,rosterVersion:row.roster_version,
                text:`Room #${row.event_seq} · ${row.actor_display_name}${assignment}${reference}\n\n${body}`}
        }
        const contract = ''
        const roster = row.roster_version !== row.delivered_roster_version
            ? `\nCurrent members (roster v${row.roster_version}): ${this.getSnapshot(row.namespace, row.room_id).members.map(member => `@${roomMemberHandle(member)} (${member.kind}, ${member.archivedAt?'archived':member.state})`).join(', ')}. Validate handles before addressing anyone; address the human owner as @owner.`
            : ''
        const reference = row.cause_event_id ? `\nReply to event ${row.cause_event_id}.` : ''
        const reply = recipient?.execution_backend === 'native-hapi'
            ? `\nMessage ID: ${row.event_id}\nReply: hapi.room_post(replyToEventId="${row.event_id}", fresh commandId). Only @ recipients; end [需处理] or [仅通知].`
            : `\nThis is a retained legacy member. Native Room delivery does not use a terminal.`
        return { delivery: mapDelivery(row), namespace: row.namespace, notice, images,
            text: `Room #${row.event_seq} · ${row.actor_display_name}${reference}\n\n${raw}${contract}\n${roster}${reply}`,
            assignmentId: row.assignment_id, rosterVersion: row.roster_version }
    }

    /** Legacy wrappers cannot understand a passive socket message. Only an
     * independently submitted input may carry these notices. Reserve before
     * persisting that input; crash/unknown stays fenced across Hub restart. */
    reserveLegacyNotices(sessionId: string, inputId: string): { ids: string[]; text: string } {
        return this.db.transaction(() => {
            const rows = this.db.prepare(`SELECT d.* FROM room_deliveries d
                JOIN room_members m ON m.id=d.member_id JOIN room_rooms r ON r.id=d.room_id
                JOIN room_events e ON e.id=d.event_id
                WHERE d.session_id=? AND d.state='pending' AND r.lifecycle_state='active'
                AND m.session_id=d.session_id AND m.control_epoch=d.control_epoch AND m.automation_held=0
                AND e.actor_kind!='human' AND trim(json_extract(e.payload_json,'$.text')) LIKE '%[仅通知]'
                AND NOT EXISTS (SELECT 1 FROM room_native_agent_profiles p WHERE p.member_id=m.id AND p.archived_at IS NOT NULL)
                AND NOT EXISTS (SELECT 1 FROM room_reach_limit_signals l WHERE l.member_id=m.id AND l.control_epoch=m.control_epoch AND l.phase='limited')
                ORDER BY e.seq LIMIT 20`).all(sessionId) as DeliveryRow[];
            const ids: string[] = [], parts: string[] = [];
            let chars = 0;
            for (const row of rows) {
                const delivery = mapDelivery(row);
                if (!this.nativeDeliveryBindingValid(delivery)) continue;
                const envelope = this.getDeliveryEnvelope(row.id);
                if (chars + envelope.text.length > 48_000) break;
                // Each delivery keeps its own event and bound identity. The
                // durable association permits proof expansion, never replay.
                this.db.prepare(`UPDATE room_deliveries SET state='sending', attempt_id=?, native_receipt=?,updated_at=? WHERE id=? AND state='pending'`)
                    .run('notice-input:' + inputId, 'notice-input:' + inputId, Date.now(), row.id);
                ids.push(row.id); parts.push(envelope.text); chars += envelope.text.length;
            }
            return { ids, text: parts.join('\n\n') };
        })();
    }

    settleLegacyNotices(inputId: string, accepted: boolean): void {
        this.db.prepare(`UPDATE room_deliveries SET state=?, uncertainty_reason=?,updated_at=?
            WHERE state='sending' AND native_receipt=? AND attempt_id=?`)
            .run(accepted ? 'accepted' : 'unknown', accepted ? null : 'Native input persistence outcome is unknown',
                Date.now(), 'notice-input:' + inputId, 'notice-input:' + inputId);
    }

    nextEligibleDeliveryAt(terminalOnly = false): number | null {
        const row = this.db.prepare(`SELECT MIN(COALESCE(d.next_attempt_at, 0)) next_at
            FROM room_deliveries d JOIN room_members m ON m.id=d.member_id
            WHERE d.state='pending' AND d.control_epoch=m.control_epoch AND m.automation_held=0
            AND NOT EXISTS (SELECT 1 FROM room_native_agent_profiles p WHERE p.room_id=d.room_id AND p.member_id=d.member_id AND p.archived_at IS NOT NULL)
            AND (?=0 OR d.session_id LIKE 'web-terminal:%')`).get(terminalOnly ? 1 : 0) as { next_at: number | null }
        return row.next_at
    }

    latestEventEnvelope(roomId: string): { namespace: string; event: RoomEvent } | null {
        const row = this.db.prepare(`SELECT e.*, r.namespace FROM room_events e JOIN room_rooms r ON r.id=e.room_id
            WHERE e.room_id=? ORDER BY e.seq DESC LIMIT 1`).get(roomId) as (EventRow & { namespace: string }) | undefined
        return row ? { namespace: row.namespace, event: mapEvent(row) } : null
    }

    getManagerContext(namespace: string, roomId: string, limit = 200): { snapshot: RoomSnapshot; events: RoomEvent[] } {
        const snapshot = this.getSnapshot(namespace, roomId)
        const page = this.listEvents(namespace, roomId, snapshot.room.managerCursor, limit)
        if (page.hasMore) throw new RoomValidationError('Manager unread context exceeds one bounded page')
        return { snapshot, events: page.events }
    }

    commitManagerDecision(namespace: string, roomId: string, decision: RoomManagerDecision, metadata: {
        model: string; promptVersion: string; requestId: string; usage?: unknown; latencyMs: number
    }): { decisionId: string; events: RoomEvent[]; deliveries: RoomDelivery[] } {
        return this.db.transaction(() => {
            const room = this.requireRoom(namespace, roomId)
            if (room.arrangement_revision !== decision.instructionRevision || room.event_seq !== decision.sourceCursor) {
                throw new RoomConflictError('Manager decision became stale', mapRoom(room))
            }
            const eventIds = new Set((this.db.prepare('SELECT id FROM room_events WHERE room_id=? AND seq<=?').all(roomId, decision.sourceCursor) as Array<{ id: string }>).map(x => x.id))
            for (const action of decision.actions) {
                if (action.sourceEventIds.some(id => !eventIds.has(id))) throw new RoomValidationError('Manager action references an event outside this room cursor')
                if ('memberId' in action) {
                    const member = this.db.prepare("SELECT id FROM room_members WHERE id=? AND room_id=? AND kind='worker' AND state!='removed'").get(action.memberId, roomId)
                    if (!member) throw new RoomValidationError('Manager action references an unavailable coworker')
                }
            }
            const decisionId = crypto.randomUUID(), now = Date.now()
            this.db.prepare(`INSERT INTO room_manager_decisions
                (id, room_id, input_cursor, instruction_revision, decision_generation, model, prompt_version,
                 request_id, actions_json, reason, usage_json, latency_ms, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
                .run(decisionId, roomId, decision.sourceCursor, decision.instructionRevision, room.decision_generation,
                    metadata.model, metadata.promptVersion, metadata.requestId, json(decision.actions), decision.reason,
                    metadata.usage === undefined ? null : json(metadata.usage), metadata.latencyMs, now)
            const createdEvents: RoomEvent[] = []
            const deliveries: RoomDelivery[] = []
            const manager: RoomActor = { id: room.manager_member_id, kind: 'manager', displayName: 'Manager' }
            for (const action of decision.actions) {
                if (action.type === 'post') {
                    createdEvents.push(this.insertEvent(roomId, null, manager, 'message', { text: action.text, managerDecisionId: decisionId, reason: decision.reason }, [], { causeEventId: action.sourceEventIds.at(-1) }))
                    continue
                }
                const member = this.db.prepare('SELECT * FROM room_members WHERE id=? AND room_id=?').get(action.memberId, roomId) as MemberRow
                const assignmentId = crypto.randomUUID()
                const instruction = action.type === 'dispatch' ? action.instruction : 'Please report current status and blockers.'
                this.db.prepare(`INSERT INTO room_assignments
                    (id, room_id, owner_member_id, instruction_revision, status, created_at, updated_at)
                    VALUES (?, ?, ?, ?, 'pending', ?, ?)`)
                    .run(assignmentId, roomId, member.id, room.arrangement_revision, now, now)
                const event = this.insertEvent(roomId, null, manager, 'assignment_created', {
                    assignmentId, instruction, managerDecisionId: decisionId, reason: decision.reason
                }, [member.id], { assignmentId, causeEventId: action.sourceEventIds.at(-1) })
                createdEvents.push(event)
                if ((member.session_id || member.machine_id?.startsWith('web-terminal:')) && member.automation_held === 0) {
                    const deliveryId = crypto.randomUUID()
                    this.db.prepare(`INSERT INTO room_deliveries
                        (id, room_id, event_id, member_id, session_id, control_epoch, state, created_at, updated_at)
                        VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)`)
                        .run(deliveryId, roomId, event.id, member.id, member.session_id ?? member.machine_id, member.control_epoch, now, now)
                    deliveries.push(mapDelivery(this.db.prepare('SELECT * FROM room_deliveries WHERE id=?').get(deliveryId) as DeliveryRow))
                }
            }
            const finalSeq = (this.db.prepare('SELECT event_seq FROM room_rooms WHERE id=?').get(roomId) as { event_seq: number }).event_seq
            this.db.prepare('UPDATE room_rooms SET manager_cursor=?, updated_at=? WHERE id=?').run(finalSeq, Date.now(), roomId)
            return { decisionId, events: createdEvents, deliveries }
        })()
    }

    claimNextDelivery(now = Date.now(), terminalOnly = false): RoomDelivery | null {
        return this.db.transaction(() => {
            const row = this.db.prepare(`SELECT d.* FROM room_deliveries d JOIN room_members m ON m.id=d.member_id
                JOIN room_rooms r ON r.id=d.room_id
                WHERE d.state='pending' AND (d.next_attempt_at IS NULL OR d.next_attempt_at<=?)
                AND r.lifecycle_state='active' AND d.control_epoch=m.control_epoch AND m.automation_held=0
                AND NOT EXISTS (SELECT 1 FROM room_native_agent_profiles p WHERE p.room_id=d.room_id AND p.member_id=d.member_id AND p.archived_at IS NOT NULL)
                AND (?=0 OR NOT EXISTS (SELECT 1 FROM room_reach_limit_signals held
                    WHERE held.member_id=d.member_id AND held.room_id=d.room_id))
                AND NOT EXISTS (SELECT 1 FROM room_reach_limit_signals l WHERE l.member_id=d.member_id
                    AND l.room_id=d.room_id AND l.control_epoch=d.control_epoch AND l.phase='limited'
                    AND ((l.provider='claude' AND EXISTS (SELECT 1 FROM room_claude_bindings b
                        WHERE b.member_id=d.member_id AND b.room_id=d.room_id
                        AND b.control_epoch=d.control_epoch AND b.claude_session_id=l.native_session_id))
                    OR (l.provider='codex' AND EXISTS (SELECT 1 FROM room_codex_bindings b
                        WHERE b.member_id=d.member_id AND b.room_id=d.room_id
                        AND b.control_epoch=d.control_epoch AND b.thread_id=l.native_session_id))))
                AND (?=0 OR d.session_id LIKE 'web-terminal:%') ORDER BY d.created_at LIMIT 1`).get(now, this.reachFallback ? 1 : 0, terminalOnly ? 1 : 0) as DeliveryRow | undefined
            if (!row) return null
            const attemptId = crypto.randomUUID()
            this.db.prepare("UPDATE room_deliveries SET state='sending', attempt_count=attempt_count+1, attempt_id=?, updated_at=? WHERE id=? AND state='pending'").run(attemptId, now, row.id)
            return mapDelivery(this.db.prepare('SELECT * FROM room_deliveries WHERE id=?').get(row.id) as DeliveryRow)
        })()
    }

    getDeliveryById(deliveryId: string): RoomDelivery | null {
        const row = this.db.prepare('SELECT * FROM room_deliveries WHERE id=?').get(deliveryId) as DeliveryRow | undefined
        return row ? mapDelivery(row) : null
    }

    cancelClaimIfRoomDeleted(deliveryId: string, attemptId: string): RoomDelivery | null {
        return this.db.transaction(() => {
            const row = this.db.prepare(`SELECT d.* FROM room_deliveries d JOIN room_rooms r ON r.id=d.room_id
                WHERE d.id=? AND d.attempt_id=? AND d.state='sending' AND r.lifecycle_state!='active'`)
                .get(deliveryId, attemptId) as DeliveryRow | undefined
            if (!row) return null
            this.db.prepare("UPDATE room_deliveries SET state='canceled',last_error='Room deleted before native dispatch',updated_at=? WHERE id=? AND attempt_id=? AND state='sending'")
                .run(Date.now(), deliveryId, attemptId)
            return this.getDeliveryById(deliveryId)
        })()
    }

    markDeliveryAccepted(deliveryId: string, attemptId: string, nativeReceipt: string, rosterVersion?: number): RoomDelivery {
        return this.db.transaction(() => {
            const now = Date.now()
            const result = this.db.prepare("UPDATE room_deliveries SET state='accepted', native_receipt=?, uncertainty_reason=NULL, updated_at=? WHERE id=? AND state='sending' AND attempt_id=?")
                .run(nativeReceipt, now, deliveryId, attemptId)
            if (result.changes !== 1) throw new RoomConflictError('Delivery is no longer owned by this attempt')
            const delivery = mapDelivery(this.db.prepare('SELECT * FROM room_deliveries WHERE id=?').get(deliveryId) as DeliveryRow)
            if (rosterVersion !== undefined) this.db.prepare('UPDATE room_member_read_state SET delivered_roster_version=MAX(delivered_roster_version, ?) WHERE member_id=?')
                .run(rosterVersion, delivery.memberId)
            this.insertEvent(delivery.roomId, null, { id: 'system:delivery', kind: 'system', displayName: 'Delivery' }, 'delivery_updated', { deliveryId, state: 'accepted', nativeReceipt }, [delivery.memberId], { causeEventId: delivery.eventId })
            return delivery
        })()
    }

    markDeliveryFailed(deliveryId: string, attemptId: string, error: string, retryAt: number | null): RoomDelivery {
        return this.db.transaction(() => {
            const now = Date.now(), state = retryAt === null ? 'failed' : 'pending'
            const result = this.db.prepare('UPDATE room_deliveries SET state=?, last_error=?, next_attempt_at=?, updated_at=? WHERE id=? AND state=\'sending\' AND attempt_id=?')
                .run(state, error, retryAt, now, deliveryId, attemptId)
            if (result.changes !== 1) throw new RoomConflictError('Delivery is no longer owned by this attempt')
            const delivery = mapDelivery(this.db.prepare('SELECT * FROM room_deliveries WHERE id=?').get(deliveryId) as DeliveryRow)
            this.insertEvent(delivery.roomId, null, { id: 'system:delivery', kind: 'system', displayName: 'Delivery' }, 'delivery_updated', { deliveryId, state, error }, [delivery.memberId], { causeEventId: delivery.eventId })
            return delivery
        })()
    }

    /**
     * Before pasting, a claimed Web Terminal delivery must still name the recipient's current tab.
     * If the member moved to another tab in the same control epoch, point the delivery there and let
     * it be claimed again; if it has no tab, leave it pending. The old tab is never written to.
     */
    retargetClaimedDelivery(deliveryId: string, attemptId: string): { outcome: 'current' } | { outcome: 'retargeted'; from: string; to: string } | { outcome: 'detached' } {
        return this.db.transaction(() => {
            const row = this.db.prepare("SELECT * FROM room_deliveries WHERE id=? AND attempt_id=? AND state='sending'").get(deliveryId, attemptId) as DeliveryRow | undefined
            if (!row) throw new RoomConflictError('Delivery is no longer owned by this attempt')
            const member = this.db.prepare('SELECT machine_id, control_epoch FROM room_members WHERE id=?').get(row.member_id) as { machine_id: string | null; control_epoch: number } | undefined
            if (member?.machine_id === row.session_id) return { outcome: 'current' as const }
            if (!member?.machine_id?.startsWith('web-terminal:') || member.control_epoch !== row.control_epoch) return { outcome: 'detached' as const }
            this.db.prepare('UPDATE room_deliveries SET session_id=?, updated_at=? WHERE id=? AND attempt_id=?').run(member.machine_id, Date.now(), deliveryId, attemptId)
            return { outcome: 'retargeted' as const, from: row.session_id, to: member.machine_id }
        })()
    }

    /** Current Manager automation state, read at the moment of a wake paste. */
    managerWakeGate(namespace: string, roomId: string): { machineId: string | null; controlEpoch: number; pasteAllowed: boolean } | null {
        const room = this.db.prepare("SELECT manager_member_id FROM room_rooms WHERE namespace=? AND id=? AND lifecycle_state='active'").get(namespace, roomId) as { manager_member_id: string } | undefined
        if (!room) return null
        const member = this.db.prepare("SELECT machine_id, control_epoch, automation_held, state FROM room_members WHERE id=? AND room_id=? AND kind='manager'")
            .get(room.manager_member_id, roomId) as { machine_id: string | null; control_epoch: number; automation_held: number; state: string } | undefined
        if (!member) return null
        // 'offline' is allowed: wake-only proves the live process first and marks it ready after the paste.
        return { machineId: member.machine_id, controlEpoch: member.control_epoch,
            pasteAllowed: member.automation_held === 0 && (member.state === 'ready' || member.state === 'offline') }
    }

    markDeliveryDeferred(deliveryId: string, attemptId: string, reason: string, retryAt: number): RoomDelivery {
        return this.db.transaction(() => {
            const result = this.db.prepare(`UPDATE room_deliveries SET state='pending',attempt_count=MAX(0,attempt_count-1),
                last_error=?,next_attempt_at=?,updated_at=? WHERE id=? AND state='sending' AND attempt_id=?`)
                .run(reason, retryAt, Date.now(), deliveryId, attemptId)
            if (result.changes !== 1) throw new RoomConflictError('Delivery is no longer owned by this attempt')
            return mapDelivery(this.db.prepare('SELECT * FROM room_deliveries WHERE id=?').get(deliveryId) as DeliveryRow)
        })()
    }

    markDeliveryUnknown(deliveryId: string, attemptId: string, reason: string): RoomDelivery {
        return this.db.transaction(() => {
            const now = Date.now()
            const result = this.db.prepare("UPDATE room_deliveries SET state='unknown', uncertainty_reason=?, updated_at=? WHERE id=? AND state='sending' AND attempt_id=?")
                .run(reason, now, deliveryId, attemptId)
            if (result.changes !== 1) throw new RoomConflictError('Delivery is no longer owned by this attempt')
            const delivery = mapDelivery(this.db.prepare('SELECT * FROM room_deliveries WHERE id=?').get(deliveryId) as DeliveryRow)
            this.insertEvent(delivery.roomId, null, { id: 'system:delivery', kind: 'system', displayName: 'Delivery' }, 'delivery_updated', { deliveryId, state: 'unknown', reason }, [delivery.memberId], { causeEventId: delivery.eventId })
            return delivery
        })()
    }

    recoverInterruptedDeliveries(): number {
        const now = Date.now()
        return this.db.transaction(() => {
            const retryable = this.db.prepare(`UPDATE room_deliveries SET state='pending',next_attempt_at=?,updated_at=?
                WHERE state='sending' AND id IN (SELECT delivery_id FROM room_codex_submissions WHERE state='retryable')`)
                .run(now, now).changes
            const uncertain = this.db.prepare("UPDATE room_deliveries SET state='unknown', uncertainty_reason='Hub restarted while native acceptance was unresolved', updated_at=? WHERE state='sending'").run(now).changes
            return retryable + uncertain
        })()
    }

    issueCodexEnrollment(namespace: string, roomId: string, memberId: string, userId: number): { code: string; expiresAt: number } {
        return this.db.transaction(() => {
            const room = this.requireActiveRoom(namespace, roomId)
            if (room.owner_user_id !== userId) throw new RoomAuthorizationError('Only the room owner can enroll a Codex coworker')
            const member = this.db.prepare("SELECT * FROM room_members WHERE id=? AND room_id=? AND kind='worker' AND provider='codex' AND state!='removed'").get(memberId, roomId) as MemberRow | undefined
            if (!member?.machine_id?.startsWith('web-terminal:')) throw new RoomValidationError('Enrollment requires a live Codex Web Terminal member')
            if (this.db.prepare('SELECT 1 FROM room_codex_bindings WHERE member_id=?').get(memberId)) throw new RoomConflictError('This member already has a Codex native binding')
            const code = `ENROLL-${crypto.randomUUID()}`
            const expiresAt = Date.now() + 10 * 60_000
            this.db.prepare(`INSERT INTO room_codex_enrollments(member_id,room_id,code_hash,control_epoch,expires_at,consumed_at)
                VALUES (?,?,?,?,?,NULL) ON CONFLICT(member_id) DO UPDATE SET code_hash=excluded.code_hash,
                control_epoch=excluded.control_epoch,expires_at=excluded.expires_at,consumed_at=NULL`)
                .run(memberId, roomId, createHash('sha256').update(code).digest('hex'), member.control_epoch, expiresAt)
            return { code, expiresAt }
        })()
    }

    completeCodexEnrollment(namespace: string, roomId: string, memberId: string, userId: number,
        input: { code: string; threadId: string; socketPath: string; cwd: string }): void {
        this.db.transaction(() => {
            const room = this.requireActiveRoom(namespace, roomId)
            if (room.owner_user_id !== userId) throw new RoomAuthorizationError('Only the room owner can bind a Codex coworker')
            const member = this.db.prepare("SELECT * FROM room_members WHERE id=? AND room_id=? AND kind='worker' AND provider='codex' AND state!='removed'").get(memberId, roomId) as MemberRow | undefined
            const enrollment = this.db.prepare('SELECT * FROM room_codex_enrollments WHERE member_id=? AND room_id=?').get(memberId, roomId) as { code_hash: string; control_epoch: number; expires_at: number; consumed_at: number | null } | undefined
            if (!member || !enrollment || enrollment.consumed_at || enrollment.expires_at <= Date.now() || enrollment.control_epoch !== member.control_epoch) throw new RoomConflictError('Codex enrollment expired or member control changed')
            if (createHash('sha256').update(input.code).digest('hex') !== enrollment.code_hash) throw new RoomAuthorizationError('Codex enrollment code does not match')
            if (!/^[0-9a-f-]{36}$/i.test(input.threadId)) throw new RoomValidationError('Invalid Codex thread ID')
            const now = Date.now()
            try {
                this.db.prepare(`INSERT INTO room_codex_bindings(member_id,room_id,thread_id,socket_path,control_epoch,state,state_at,server_generation,updated_at)
                    VALUES (?,?,?,?,?,'offline',?,NULL,?)`).run(memberId, roomId, input.threadId, input.socketPath, member.control_epoch, now, now)
            } catch (error) {
                if (String(error).includes('UNIQUE constraint failed')) throw new RoomConflictError('Codex thread is already bound to a room member')
                throw error
            }
            this.db.prepare('UPDATE room_codex_enrollments SET consumed_at=? WHERE member_id=?').run(now, memberId)
        })()
    }

    issueCodexResumeCode(namespace: string, roomId: string, memberId: string, userId: number): { code: string; expiresAt: number } {
        return this.db.transaction(() => {
            const room = this.requireActiveRoom(namespace, roomId)
            if (room.owner_user_id !== userId) throw new RoomAuthorizationError('Only the room owner can resume a Codex coworker')
            const member = this.db.prepare("SELECT * FROM room_members WHERE id=? AND room_id=? AND state!='removed'").get(memberId, roomId) as MemberRow | undefined
            const binding = this.db.prepare('SELECT * FROM room_codex_bindings WHERE member_id=? AND room_id=?').get(memberId, roomId) as { control_epoch: number; state: string } | undefined
            if (!member || !binding || member.control_epoch !== binding.control_epoch || binding.state !== 'offline') throw new RoomConflictError('Codex member is not waiting for native resumption')
            const code = `RESUME-${crypto.randomUUID()}`, expiresAt = Date.now() + 10 * 60_000
            this.db.prepare(`INSERT INTO room_codex_enrollments(member_id,room_id,code_hash,control_epoch,expires_at,consumed_at)
                VALUES (?,?,?,?,?,NULL) ON CONFLICT(member_id) DO UPDATE SET code_hash=excluded.code_hash,
                control_epoch=excluded.control_epoch,expires_at=excluded.expires_at,consumed_at=NULL`)
                .run(memberId, roomId, createHash('sha256').update(code).digest('hex'), member.control_epoch, expiresAt)
            return { code, expiresAt }
        })()
    }

    consumeCodexResumeCode(namespace: string, roomId: string, memberId: string, userId: number, code: string): void {
        this.db.transaction(() => {
            const room = this.requireActiveRoom(namespace, roomId)
            if (room.owner_user_id !== userId) throw new RoomAuthorizationError('Only the room owner can resume a Codex coworker')
            const member = this.db.prepare("SELECT control_epoch FROM room_members WHERE id=? AND room_id=? AND state!='removed'").get(memberId, roomId) as { control_epoch: number } | undefined
            const enrollment = this.db.prepare('SELECT * FROM room_codex_enrollments WHERE member_id=? AND room_id=?').get(memberId, roomId) as { code_hash: string; control_epoch: number; expires_at: number; consumed_at: number | null } | undefined
            if (!member || !enrollment || enrollment.consumed_at || enrollment.expires_at <= Date.now() || enrollment.control_epoch !== member.control_epoch ||
                enrollment.code_hash !== createHash('sha256').update(code).digest('hex')) throw new RoomConflictError('Codex resume code is invalid, expired, or already used')
            if (!this.db.prepare("SELECT 1 FROM room_codex_bindings WHERE member_id=? AND room_id=? AND state='offline'").get(memberId, roomId)) throw new RoomConflictError('Codex native binding is no longer offline')
            this.db.prepare('UPDATE room_codex_enrollments SET consumed_at=? WHERE member_id=?').run(Date.now(), memberId)
        })()
    }

    codexBindings(): Array<{ memberId: string; roomId: string; threadId: string; socketPath: string; machineId: string | null; controlEpoch: number; state: string; serverGeneration: string | null }> {
        const rows = this.db.prepare(`SELECT b.*,m.machine_id FROM room_codex_bindings b JOIN room_members m ON m.id=b.member_id
            JOIN room_rooms r ON r.id=b.room_id WHERE r.lifecycle_state='active' AND m.state!='removed' AND m.control_epoch=b.control_epoch`).all() as Array<{ member_id: string; room_id: string; thread_id: string; socket_path: string; machine_id: string | null; control_epoch: number; state: string; server_generation: string | null }>
        return rows.map(row => ({ memberId: row.member_id, roomId: row.room_id, threadId: row.thread_id, socketPath: row.socket_path, machineId: row.machine_id, controlEpoch: row.control_epoch, state: row.state, serverGeneration: row.server_generation }))
    }

    codexRoomNamespace(roomId: string): string {
        const row = this.db.prepare('SELECT namespace FROM room_rooms WHERE id=?').get(roomId) as { namespace: string } | undefined
        if (!row) throw new RoomNotFoundError('Room not found')
        return row.namespace
    }

    codexBindingFor(delivery: RoomDelivery): { threadId: string; socketPath: string; state: string; serverGeneration: string | null } | null {
        const row = this.db.prepare(`SELECT b.* FROM room_codex_bindings b JOIN room_members m ON m.id=b.member_id JOIN room_rooms r ON r.id=b.room_id
            WHERE b.member_id=? AND b.room_id=? AND b.control_epoch=? AND m.control_epoch=b.control_epoch
            AND r.lifecycle_state='active' AND m.state!='removed' AND m.provider='codex'`).get(delivery.memberId, delivery.roomId, delivery.controlEpoch) as { thread_id: string; socket_path: string; state: string; server_generation: string | null } | undefined
        return row ? { threadId: row.thread_id, socketPath: row.socket_path, state: row.state, serverGeneration: row.server_generation } : null
    }

    codexNativeStates(roomId: string): Map<string, { state: string; since: number; controlEpoch: number }> {
        const rows = this.db.prepare(`SELECT b.* FROM room_codex_bindings b JOIN room_members m ON m.id=b.member_id
            WHERE b.room_id=? AND m.state!='removed' AND m.control_epoch=b.control_epoch`).all(roomId) as Array<{ member_id: string; state: string; state_at: number; control_epoch: number }>
        return new Map(rows.map(row => [row.member_id, { state: row.state, since: row.state_at, controlEpoch: row.control_epoch }]))
    }

    setCodexNativeState(threadId: string, generation: string, state: 'running' | 'idle' | 'waiting_user' | 'waiting_approval' | 'offline'): boolean {
        const now = Date.now()
        return this.db.prepare(`UPDATE room_codex_bindings SET state=?,state_at=?,server_generation=?,outage_event_id=NULL,updated_at=?
            WHERE thread_id=? AND (server_generation IS NULL OR server_generation=?)
            AND room_id IN (SELECT id FROM room_rooms WHERE lifecycle_state='active')`)
            .run(state, now, generation || null, now, threadId, generation).changes === 1
    }

    markCodexThreadOffline(threadId: string): Array<{ roomId: string; namespace: string; event: RoomEvent }> {
        const binding = this.db.prepare('SELECT socket_path FROM room_codex_bindings WHERE thread_id=?').get(threadId) as { socket_path: string } | undefined
        if (!binding) return []
        return this.markCodexServerOffline(binding.socket_path, threadId)
    }

    markCodexServerOffline(socketPath: string, onlyThreadId?: string): Array<{ roomId: string; namespace: string; event: RoomEvent }> {
        return this.db.transaction(() => {
            const rows = this.db.prepare(`SELECT b.room_id,b.member_id,m.display_name,r.namespace,r.manager_member_id FROM room_codex_bindings b
                JOIN room_members m ON m.id=b.member_id JOIN room_rooms r ON r.id=b.room_id
                WHERE b.socket_path=? AND (? IS NULL OR b.thread_id=?) AND b.outage_event_id IS NULL AND m.state!='removed' AND r.lifecycle_state='active'`)
                .all(socketPath, onlyThreadId ?? null, onlyThreadId ?? null) as Array<{ room_id: string; member_id: string; display_name: string; namespace: string; manager_member_id: string }>
            const result: Array<{ roomId: string; namespace: string; event: RoomEvent }> = []
            for (const row of rows) {
                this.db.prepare("UPDATE room_codex_questions SET state=CASE WHEN state='submitting' THEN 'unknown' ELSE 'expired' END,updated_at=? WHERE member_id=? AND state IN ('pending','submitting','human_only')")
                    .run(Date.now(), row.member_id)
                this.db.prepare("UPDATE room_native_prompts SET state='expired',updated_at=? WHERE member_id=? AND provider='codex' AND state='fallback'")
                    .run(Date.now(), row.member_id)
                const event = this.insertEvent(row.room_id, null, { id: 'system:codex', kind: 'system', displayName: 'Codex status' }, 'attention_required',
                    { text: `@manager @${roomMemberHandle({ displayName: row.display_name })} Codex native control is offline (App Server or remote TUI). Ask the human to inspect the terminal and run codex resume --remote with the bound thread. Room delivery is paused; no terminal paste will be attempted.` },
                    [row.manager_member_id], { })
                this.db.prepare("UPDATE room_codex_bindings SET state='offline',server_generation=NULL,state_at=?,updated_at=?,outage_event_id=? WHERE member_id=?")
                    .run(Date.now(), Date.now(), event.id, row.member_id)
                const manager = this.db.prepare("SELECT * FROM room_members WHERE id=? AND state!='removed'").get(row.manager_member_id) as MemberRow | undefined
                if (manager && manager.automation_held === 0 && (manager.session_id || manager.machine_id?.startsWith('web-terminal:'))) {
                    this.db.prepare(`INSERT INTO room_deliveries(id,room_id,event_id,member_id,session_id,control_epoch,state,created_at,updated_at)
                        VALUES (?,?,?,?,?,?,'pending',?,?)`).run(crypto.randomUUID(), row.room_id, event.id, manager.id, manager.session_id ?? manager.machine_id, manager.control_epoch, Date.now(), Date.now())
                }
                result.push({ roomId: row.room_id, namespace: row.namespace, event })
            }
            return result
        })()
    }

    reserveCodexSubmission(delivery: RoomDelivery, threadId: string, text: string): { existing: boolean; clientMessageId: string; state: string; turnId: string | null } {
        return this.db.transaction(() => {
            const binding = this.codexBindingFor(delivery)
            if (!binding || binding.threadId !== threadId) throw new RoomConflictError('Codex binding changed before submission')
            const row = this.db.prepare('SELECT * FROM room_codex_submissions WHERE delivery_id=?').get(delivery.id) as { client_message_id: string; state: string; turn_id: string | null; text_hash: string } | undefined
            const hash = createHash('sha256').update(text).digest('hex')
            if (row) {
                if (row.text_hash !== hash) throw new RoomConflictError('Codex submission text changed for the same delivery')
                return { existing: true, clientMessageId: row.client_message_id, state: row.state, turnId: row.turn_id }
            }
            this.db.prepare(`INSERT INTO room_codex_submissions(delivery_id,event_id,member_id,thread_id,client_message_id,text,text_hash,state,created_at,updated_at)
                VALUES (?,?,?,?,?,?,?,'reserved',?,?)`).run(delivery.id, delivery.eventId, delivery.memberId, threadId, delivery.id, text, hash, Date.now(), Date.now())
            return { existing: false, clientMessageId: delivery.id, state: 'reserved', turnId: null }
        })()
    }

    recordCodexSubmission(deliveryId: string, state: 'accepted' | 'uncertain' | 'retryable' | 'attempting', turnId: string | null): void {
        this.db.prepare('UPDATE room_codex_submissions SET state=?,turn_id=COALESCE(?,turn_id),updated_at=? WHERE delivery_id=?')
            .run(state, turnId, Date.now(), deliveryId)
    }

    codexUncertainSubmissions(): Array<{ deliveryId: string; threadId: string; clientMessageId: string; text: string; state: string }> {
        const rows = this.db.prepare(`SELECT s.delivery_id,s.thread_id,s.client_message_id,s.text,s.state FROM room_codex_submissions s
            JOIN room_deliveries d ON d.id=s.delivery_id WHERE d.state='unknown' OR s.state IN ('reserved','attempting','uncertain')`).all() as Array<{ delivery_id: string; thread_id: string; client_message_id: string; text: string; state: string }>
        return rows.map(row => ({ deliveryId: row.delivery_id, threadId: row.thread_id, clientMessageId: row.client_message_id, text: row.text, state: row.state }))
    }

    acceptRecoveredCodexSubmission(deliveryId: string, turnId: string): boolean {
        return this.db.transaction(() => {
            const changed = this.db.prepare("UPDATE room_deliveries SET state='accepted',native_receipt=?,uncertainty_reason=NULL,updated_at=? WHERE id=? AND state='unknown'")
                .run(`codex-app-server:${turnId}`, Date.now(), deliveryId).changes
            if (changed) this.recordCodexSubmission(deliveryId, 'accepted', turnId)
            return changed === 1
        })()
    }

    registerCodexApprovalFallback(input: { threadId: string; turnId: string; itemId: string;
        connectionRequestId: string; generation: string; kind: 'command_approval' | 'file_approval' | 'permissions_approval';
        detail: Record<string, unknown> }): { namespace: string; roomId: string; event: RoomEvent; inserted: boolean } | null {
        return this.db.transaction(() => {
            const binding = this.db.prepare(`SELECT b.*,r.namespace,m.display_name,m.control_epoch member_epoch
                FROM room_codex_bindings b JOIN room_rooms r ON r.id=b.room_id JOIN room_members m ON m.id=b.member_id
                WHERE b.thread_id=? AND b.server_generation=? AND m.state!='removed' AND r.lifecycle_state='active'`)
                .get(input.threadId, input.generation) as { member_id: string; room_id: string; control_epoch: number; member_epoch: number;
                    namespace: string; display_name: string } | undefined
            if (!binding || binding.control_epoch !== binding.member_epoch) return null
            const old = this.db.prepare(`SELECT p.event_id FROM room_native_prompts p WHERE p.provider='codex' AND p.server_generation=?
                AND p.thread_id=? AND p.connection_request_id=? AND p.turn_id=? AND p.item_id=?`)
                .get(input.generation, input.threadId, input.connectionRequestId, input.turnId, input.itemId) as { event_id: string } | undefined
            if (old) return { namespace: binding.namespace, roomId: binding.room_id,
                event: mapEvent(this.db.prepare('SELECT * FROM room_events WHERE id=?').get(old.event_id) as EventRow), inserted: false }
            const requestId = crypto.randomUUID(), now = Date.now()
            this.db.prepare(`UPDATE room_native_prompts SET state='expired',updated_at=? WHERE provider='codex' AND server_generation=?
                AND thread_id=? AND connection_request_id=? AND state='fallback'`)
                .run(now, input.generation, input.threadId, input.connectionRequestId)
            const event = this.insertEvent(binding.room_id, requestId, { id: binding.member_id, kind: 'worker', displayName: binding.display_name },
                'attention_required', { text: `Codex ${input.kind.replace('_', ' ')} request [requestId: ${requestId}]. Inspect the owner-only details; this pinned App Server does not expose enough information for a safe Room answer. Use the native terminal.`,
                    nativePromptRequestId: requestId, nativeProvider: 'codex' }, [])
            this.db.prepare(`INSERT INTO room_native_prompts(request_id,room_id,member_id,provider,kind,session_id,control_epoch,
                server_generation,connection_request_id,thread_id,turn_id,item_id,detail_json,state,event_id,expires_at,created_at,updated_at)
                VALUES (?,?,?,'codex',?,?,?,?,?,?,?,?,?,'fallback',?,?,?,?)`)
                .run(requestId, binding.room_id, binding.member_id, input.kind, input.threadId, binding.control_epoch,
                    input.generation, input.connectionRequestId, input.threadId, input.turnId, input.itemId,
                    json(input.detail), event.id, now + 90_000, now, now)
            return { namespace: binding.namespace, roomId: binding.room_id, event, inserted: true }
        })()
    }

    resolveCodexApprovalFallback(generation: string, threadId: string, connectionRequestId: string): void {
        const pending = this.db.prepare(`SELECT request_id FROM room_native_prompts WHERE provider='codex' AND server_generation=?
            AND thread_id=? AND connection_request_id=? AND state='fallback'`)
            .all(generation, threadId, connectionRequestId) as Array<{ request_id: string }>
        if (pending.length === 1) this.db.prepare("UPDATE room_native_prompts SET state='resolved',updated_at=? WHERE request_id=? AND state='fallback'")
            .run(Date.now(), pending[0]!.request_id)
    }

    registerCodexQuestion(input: { threadId: string; turnId: string; itemId: string; questionId: string;
        connectionRequestId: string; generation: string; question: string; options: string[]; isBlocking: boolean;
        isSecret: boolean; isOther: boolean; optionDetails?: Array<{ label: string; description: string | null }> }): { namespace: string; roomId: string; event: RoomEvent; inserted: boolean; humanOnly: boolean } | null {
        return this.db.transaction(() => {
            const binding = this.db.prepare(`SELECT b.*,r.namespace,r.manager_member_id,m.display_name,m.control_epoch member_epoch
                FROM room_codex_bindings b JOIN room_rooms r ON r.id=b.room_id JOIN room_members m ON m.id=b.member_id
                WHERE b.thread_id=? AND b.server_generation=? AND m.state!='removed' AND r.lifecycle_state='active'`)
                .get(input.threadId, input.generation) as { member_id: string; room_id: string; control_epoch: number; member_epoch: number; namespace: string; manager_member_id: string; display_name: string } | undefined
            if (!binding || binding.control_epoch !== binding.member_epoch) return null
            const old = this.db.prepare(`SELECT e.*,q.state question_state FROM room_codex_questions q JOIN room_events e ON e.id=q.event_id
                WHERE q.server_generation=? AND q.thread_id=? AND q.turn_id=? AND q.item_id=? AND q.question_id=?`)
                .get(input.generation, input.threadId, input.turnId, input.itemId, input.questionId) as (EventRow & { question_state: string }) | undefined
            if (old) return { namespace: binding.namespace, roomId: binding.room_id, event: mapEvent(old), inserted: false, humanOnly: old.question_state === 'human_only' }
            const exactOptions = !input.optionDetails || (input.optionDetails.length === input.options.length &&
                input.optionDetails.every((option, index) => option.label === input.options[index]))
            const humanOnly = !input.isBlocking || input.isSecret || input.isOther || !exactOptions || input.options.length < 2 ||
                input.options.length > 5 || claudeChoiceNeedsHuman(input.question, input.options)
            const ownerAnswerable = input.isBlocking && !input.isSecret && !input.isOther &&
                exactOptions && input.options.length >= 2 && input.options.length <= 5
            const requestId = crypto.randomUUID(), now = Date.now(), expiresAt = now + 90_000
            // JSON-RPC request IDs belong to one connection and may be reused.
            // A newer request makes an unresolved older use of the same ID stale.
            this.db.prepare(`UPDATE room_codex_questions SET state='expired',updated_at=?
                WHERE server_generation=? AND thread_id=? AND connection_request_id=?
                AND state IN ('pending','submitting','unknown','human_only')`)
                .run(now, input.generation, input.threadId, input.connectionRequestId)
            const text = humanOnly
                ? `Codex question from @${roomMemberHandle({ displayName: binding.display_name })} [requestId: ${requestId}] requires a human. Details and options are withheld from the public room. The owner may inspect the authenticated card when exact options are available; otherwise use the native terminal. Manager must not select this request.`
                : `@manager Codex question from @${roomMemberHandle({ displayName: binding.display_name })} [requestId: ${requestId}]: ${input.question}\nOptions: ${input.options.join(' | ')}. Manager may answer one exact option via room_answer_question before ${new Date(expiresAt).toISOString()}; the human may answer in the terminal first.`
            const event = this.insertEvent(binding.room_id, requestId, { id: binding.member_id, kind: 'worker', displayName: binding.display_name },
                'message', { text, nativeQuestionRequestId: requestId, humanOnly, expiresAt, nativeProvider: 'codex' }, humanOnly ? [] : [binding.manager_member_id])
            this.db.prepare(`INSERT INTO room_codex_questions(request_id,room_id,member_id,control_epoch,server_generation,
                thread_id,turn_id,item_id,question_id,connection_request_id,question,options_json,state,answer,event_id,expires_at,created_at,updated_at,owner_answerable,option_details_json)
                VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,?,?,?,?,?,?)`)
                .run(requestId, binding.room_id, binding.member_id, binding.control_epoch, input.generation,
                    input.threadId, input.turnId, input.itemId, input.questionId, input.connectionRequestId,
                    input.question, json(input.options), humanOnly ? 'human_only' : 'pending', event.id, expiresAt, now, now, ownerAnswerable ? 1 : 0,
                    json(input.optionDetails ?? input.options.map(label => ({ label, description: null }))))
            const manager = this.db.prepare("SELECT * FROM room_members WHERE id=? AND state!='removed'").get(binding.manager_member_id) as MemberRow | undefined
            if (!humanOnly && manager && manager.automation_held === 0 && (manager.session_id || manager.machine_id?.startsWith('web-terminal:'))) {
                this.db.prepare(`INSERT INTO room_deliveries(id,room_id,event_id,member_id,session_id,control_epoch,state,created_at,updated_at)
                    VALUES (?,?,?,?,?,?,'pending',?,?)`)
                    .run(crypto.randomUUID(), binding.room_id, event.id, manager.id, manager.session_id ?? manager.machine_id, manager.control_epoch, now, now)
            }
            return { namespace: binding.namespace, roomId: binding.room_id, event, inserted: true, humanOnly }
        })()
    }

    hasCodexQuestion(requestId: string): boolean {
        return !!this.db.prepare('SELECT 1 FROM room_codex_questions WHERE request_id=?').get(requestId)
    }

    listCodexQuestionsForOwner(namespace: string, roomId: string, userId: number): RoomCodexQuestion[] {
        const room = this.requireActiveRoom(namespace, roomId)
        if (room.owner_user_id !== userId) throw new RoomAuthorizationError('Only the room owner may inspect Codex questions')
        const rows = this.db.prepare('SELECT request_id,room_id,member_id,event_id,state,expires_at,owner_answerable FROM room_codex_questions WHERE room_id=? ORDER BY created_at DESC LIMIT 100')
            .all(roomId) as Array<{ request_id: string; room_id: string; member_id: string; event_id: string;
                state: RoomCodexQuestion['state']; expires_at: number; owner_answerable: number }>
        return rows.map(row => ({ requestId: row.request_id, roomId: row.room_id, memberId: row.member_id,
            eventId: row.event_id,
            state: row.state, expiresAt: row.expires_at, ownerAnswerable: row.owner_answerable === 1 }))
    }

    codexQuestionDetail(namespace: string, roomId: string, userId: number, requestId: string): RoomCodexQuestionDetail {
        const room = this.requireActiveRoom(namespace, roomId)
        if (room.owner_user_id !== userId) throw new RoomAuthorizationError('Only the room owner may inspect Codex questions')
        const row = this.db.prepare('SELECT * FROM room_codex_questions WHERE room_id=? AND request_id=?')
            .get(roomId, requestId) as { request_id: string; room_id: string; member_id: string; event_id: string;
                state: RoomCodexQuestion['state']; expires_at: number; owner_answerable: number; question: string;
                options_json: string; option_details_json: string } | undefined
        if (!row) throw new RoomNotFoundError('Codex question not found')
        return { requestId: row.request_id, roomId: row.room_id, memberId: row.member_id, eventId: row.event_id,
            state: row.state, expiresAt: row.expires_at, ownerAnswerable: row.owner_answerable === 1,
            question: row.question, options: parseJson<Array<{ label: string; description: string | null }>>(row.option_details_json).length
                ? parseJson<Array<{ label: string; description: string | null }>>(row.option_details_json)
                : parseJson<string[]>(row.options_json).map(label => ({ label, description: null })) }
    }

    claimCodexOwnerAnswer(namespace: string, roomId: string, userId: number, requestId: string, answer: string):
        { namespace: string; event: RoomEvent; requestId: string | number; generation: string; threadId: string; answer: string; questionId: string } {
        return this.db.transaction(() => {
            const room = this.requireActiveRoom(namespace, roomId)
            if (room.owner_user_id !== userId) throw new RoomAuthorizationError('Only the room owner may answer a Codex question')
            const row = this.db.prepare('SELECT * FROM room_codex_questions WHERE request_id=? AND room_id=?')
                .get(requestId, roomId) as { member_id: string; control_epoch: number; server_generation: string; thread_id: string;
                    connection_request_id: string; question_id: string; options_json: string; state: string; expires_at: number;
                    event_id: string; owner_answerable: number } | undefined
            if (!row) throw new RoomNotFoundError('Codex question not found')
            if (row.owner_answerable !== 1 || !['pending', 'human_only'].includes(row.state))
                throw new RoomConflictError('This Codex request requires the native terminal or was already answered')
            if (row.expires_at <= Date.now()) throw new RoomConflictError('Codex question expired; use the terminal')
            const target = this.db.prepare("SELECT * FROM room_members WHERE id=? AND room_id=? AND state!='removed'")
                .get(row.member_id, roomId) as MemberRow | undefined
            const binding = this.db.prepare('SELECT * FROM room_codex_bindings WHERE member_id=?').get(row.member_id) as
                { control_epoch: number; server_generation: string | null; thread_id: string; state: string } | undefined
            if (!target || !binding || target.control_epoch !== row.control_epoch || binding.control_epoch !== row.control_epoch ||
                binding.server_generation !== row.server_generation || binding.thread_id !== row.thread_id || binding.state === 'offline')
                throw new RoomConflictError('Codex request no longer belongs to this active connection')
            if (!parseJson<string[]>(row.options_json).includes(answer)) throw new RoomValidationError('Answer must match one provider option exactly')
            if (this.db.prepare("UPDATE room_codex_questions SET state='submitting',answer=?,updated_at=? WHERE request_id=? AND state IN ('pending','human_only') AND expires_at>?")
                .run(answer, Date.now(), requestId, Date.now()).changes !== 1) throw new RoomConflictError('Codex question was already answered')
            const event = this.insertEvent(roomId, `codex-owner-answer:${requestId}`, humanActor(userId), 'message',
                { text: `Owner answered Codex question ${requestId}; native resolution is pending. The selected option is withheld from the public room.`, nativeQuestionRequestId: requestId },
                [], { causeEventId: row.event_id })
            const numeric = Number(row.connection_request_id)
            return { namespace, event, requestId: Number.isSafeInteger(numeric) && String(numeric) === row.connection_request_id ? numeric : row.connection_request_id,
                generation: row.server_generation, threadId: row.thread_id, answer, questionId: row.question_id }
        })()
    }

    claimCodexAnswer(managerToken: string, input: { requestId: string; answer: string; commandId: string; expectedMemberId?: string }):
        { namespace: string; event: RoomEvent; requestId: string | number; generation: string; threadId: string; answer: string; questionId: string } {
        return this.db.transaction(() => {
            const { room, member } = this.resolveWorker(managerToken)
            if (member.kind !== 'manager') throw new RoomAuthorizationError('Only the room Manager may answer Codex questions')
            this.requireActiveRoom(room.namespace, room.id)
            const row = this.db.prepare('SELECT * FROM room_codex_questions WHERE request_id=? AND room_id=?').get(input.requestId, room.id) as {
                member_id: string; control_epoch: number; server_generation: string; thread_id: string; connection_request_id: string;
                question_id: string; options_json: string; question: string; state: string; expires_at: number; event_id: string
            } | undefined
            if (!row) throw new RoomNotFoundError('Codex question not found')
            if (input.expectedMemberId && input.expectedMemberId !== row.member_id) throw new RoomValidationError('Answer recipient does not match the Codex question')
            if (row.state !== 'pending' || row.expires_at <= Date.now()) throw new RoomConflictError('Codex question is no longer waiting for Manager')
            const binding = this.db.prepare('SELECT * FROM room_codex_bindings WHERE member_id=?').get(row.member_id) as { control_epoch: number; server_generation: string | null; thread_id: string } | undefined
            if (!binding || binding.control_epoch !== row.control_epoch || binding.server_generation !== row.server_generation || binding.thread_id !== row.thread_id) throw new RoomConflictError('Codex request no longer belongs to this bound connection')
            const options = parseJson<string[]>(row.options_json)
            if (claudeChoiceNeedsHuman(row.question, options)) throw new RoomAuthorizationError('This Codex choice requires the human in the native terminal')
            if (!options.includes(input.answer)) throw new RoomValidationError('Answer must match one listed option exactly')
            const changed = this.db.prepare("UPDATE room_codex_questions SET state='submitting',answer=?,updated_at=? WHERE request_id=? AND state='pending' AND expires_at>?")
                .run(input.answer, Date.now(), input.requestId, Date.now()).changes
            if (!changed) throw new RoomConflictError('Codex question was already answered or expired')
            const target = this.db.prepare('SELECT display_name FROM room_members WHERE id=?').get(row.member_id) as { display_name: string }
            const event = this.insertEvent(room.id, input.commandId, { id: member.id, kind: 'manager', displayName: member.display_name }, 'message',
                { text: `@${roomMemberHandle({ displayName: target.display_name })} Manager selected ${input.answer} for Codex [requestId: ${input.requestId}]; native resolution is pending.`,
                    replyToEventId: row.event_id, nativeQuestionRequestId: input.requestId, nativeAnswer: input.answer },
                [row.member_id], { causeEventId: row.event_id })
            const numeric = Number(row.connection_request_id)
            return { namespace: room.namespace, event, requestId: Number.isSafeInteger(numeric) && String(numeric) === row.connection_request_id ? numeric : row.connection_request_id,
                generation: row.server_generation, threadId: row.thread_id, answer: input.answer, questionId: row.question_id }
        })()
    }

    markCodexAnswerUncertain(requestId: string): void {
        this.db.prepare("UPDATE room_codex_questions SET state='unknown',updated_at=? WHERE request_id=? AND state='submitting'").run(Date.now(), requestId)
    }

    codexAnswerStillSubmittable(threadId: string, generation: string, requestId: string | number): boolean {
        return Boolean(this.db.prepare(`SELECT 1 FROM room_codex_questions q
            JOIN room_rooms r ON r.id=q.room_id JOIN room_codex_bindings b ON b.member_id=q.member_id
            WHERE q.thread_id=? AND q.server_generation=? AND q.connection_request_id=?
              AND q.state='submitting' AND r.lifecycle_state='active'
              AND b.thread_id=q.thread_id AND b.server_generation=q.server_generation
              AND b.control_epoch=q.control_epoch AND b.state!='offline'`).get(threadId, generation, String(requestId)))
    }

    resolveCodexQuestion(generation: string, threadId: string, connectionRequestId: string): { namespace: string; roomId: string; event: RoomEvent } | null {
        return this.db.transaction(() => {
            const rows = this.db.prepare(`SELECT q.*,r.namespace,m.display_name FROM room_codex_questions q
                JOIN room_rooms r ON r.id=q.room_id JOIN room_members m ON m.id=q.member_id
                WHERE q.server_generation=? AND q.thread_id=? AND q.connection_request_id=?
                AND r.lifecycle_state='active' AND q.state IN ('pending','submitting','unknown','human_only') ORDER BY q.created_at DESC LIMIT 2`)
                .all(generation, threadId, connectionRequestId) as Array<{ request_id: string; room_id: string; event_id: string; member_id: string; state: string; namespace: string; display_name: string }>
            if (rows.length !== 1) return null
            const row = rows[0]!
            const byTerminal = row.state === 'pending' || row.state === 'human_only'
            this.db.prepare('UPDATE room_codex_questions SET state=?,updated_at=? WHERE request_id=?')
                .run(byTerminal ? 'terminal_answered' : 'resolved', Date.now(), row.request_id)
            const event = this.insertEvent(row.room_id, `codex-resolved:${row.request_id}`, { id: 'system:codex', kind: 'system', displayName: 'Codex status' }, 'message',
                { text: `Codex request [requestId: ${row.request_id}] for @${roomMemberHandle({ displayName: row.display_name })} was resolved ${byTerminal ? 'in the native terminal; late Room answers are rejected.' : 'after a Room answer attempt; inspect the terminal for the selected value.'}`,
                    replyToEventId: row.event_id, nativeQuestionRequestId: row.request_id }, [], { causeEventId: row.event_id })
            return { namespace: row.namespace, roomId: row.room_id, event }
        })()
    }

    expireCodexQuestions(now = Date.now()): number {
        const pending = this.db.prepare("UPDATE room_codex_questions SET state='expired',updated_at=? WHERE expires_at<=? AND state IN ('pending','human_only')").run(now, now).changes
        const uncertain = this.db.prepare("UPDATE room_codex_questions SET state='unknown',updated_at=? WHERE expires_at<=? AND state='submitting'").run(now, now).changes
        const stale = this.db.prepare("UPDATE room_codex_questions SET state='expired',updated_at=? WHERE expires_at+60000<=? AND state='unknown'").run(now, now).changes
        return pending + uncertain + stale
    }
}
