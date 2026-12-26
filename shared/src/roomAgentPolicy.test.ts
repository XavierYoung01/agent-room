import { describe, expect, it } from 'bun:test'
import {
    RoomContextPolicySchema, RoomNativeProviderSchema, RoomNativeSavedQuerySchema, RoomPermanentAgentRequestSchema, ROOM_DEFAULT_DELEGATION_POLICY, adviseRoomTaskRoute, authorizeTaskAgent, decideRoomCompaction, RoomTaskAgentRequestSchema,
    type RoomContextObservation, type RoomTaskDelegationPolicy
} from './roomAgentPolicy'

const commandId = 'f294ec24-1618-4d40-b4f4-f1d01a80e29b'
const assignmentId = '40d07e52-9016-48ac-a281-0e13d76a5d49'
const policy: RoomTaskDelegationPolicy = {
    managerMayCreateTaskAgents: true, allowedProviders: ['codex'],
    allowedWorkspaceRoots: ['/work/project'], maxConcurrent: 2, maxPerAssignment: 1,
    maxTotal: 12, maxTokensPerTask: 40_000
}
const request = RoomTaskAgentRequestSchema.parse({
    commandId, assignmentId, provider: 'codex', workspace: '/work/project/feature',
    objective: 'Implement an isolated parser', expectedOutput: 'A reviewed patch', maxTokens: 20_000
})
const lease = { roomId: 'room-a', memberId: 'manager-a', generation: 4,
    controlEpoch: 2, policyRevision: 7, credentialId: 'credential-a', state: 'active' as const }
const admission = { request, policy, currentPolicyRevision: 7, lease, roomId: 'room-a',
    managerMemberId: 'manager-a', managerGeneration: 4, managerControlEpoch: 2,
    roomState: 'active' as const, capacity: { active: 0, inAssignment: 0, total: 2,
        providerResource: 'available' as const } }

describe('Room task-agent admission', () => {
    it('admits a bounded independent task under the exact current Manager lease', () => {
        expect(authorizeTaskAgent(admission)).toEqual({ allowed: true })
    })
    it('rejects stale generation, epoch, policy and held Manager', () => {
        for (const changed of [
            { managerGeneration: 5 }, { managerControlEpoch: 3 }, { currentPolicyRevision: 8 },
            { lease: { ...lease, state: 'held' as const } }
        ]) expect(authorizeTaskAgent({ ...admission, ...changed }).allowed).toBe(false)
    })
    it('rejects disabled policy and provider resource limits', () => {
        for (const changed of [
            { policy: { ...policy, managerMayCreateTaskAgents: false } },
            { capacity: { ...admission.capacity, providerResource: 'limited' as const } }
        ]) expect(authorizeTaskAgent({ ...admission, ...changed }).allowed).toBe(false)
    })
    it('does not impose concurrent, per-assignment or lifetime counts, including legacy zero policies', () => {
        for (const counts of [0, 3, 24, 100_000]) {
            const oldPolicy = { ...policy, maxConcurrent: counts, maxPerAssignment: counts, maxTotal: counts }
            expect(authorizeTaskAgent({ ...admission, policy: oldPolicy,
                capacity: { ...admission.capacity, active: 100_000, inAssignment: 100_000, total: 100_000 } })).toEqual({ allowed: true })
        }
    })
    it('does not confuse a sibling path or relative path with an allowed root', () => {
        for (const workspace of ['/work/project-other', 'work/project/feature', '/work/elsewhere']) {
            expect(authorizeTaskAgent({ ...admission, request: { ...request, workspace } }).allowed).toBe(false)
        }
    })
    it('rejects provider and token escalation', () => {
        expect(authorizeTaskAgent({ ...admission, request: { ...request, provider: 'claude' } }).allowed).toBe(false)
        expect(authorizeTaskAgent({ ...admission, request: { ...request, maxTokens: 40_001 } }).allowed).toBe(false)
    })
})

const context: RoomContextObservation = {
    lifecycle: 'permanent', sessionId: 'native-thread-a', contextUsedTokens: 80_000,
    contextWindowTokens: 100_000, source: 'native', observedAt: 1_000_000,
    nativeCompactionSupported: true, turnState: 'idle', pendingNativeRequests: 0, unsettledDeliveries: 0
}

describe('Room native-agent compaction', () => {
    const automatic = { mode: 'automatic' as const, triggerPercent: 75, reserveTokens: 10_000 }
    it('compacts the same native session only at a safe idle boundary', () => {
        expect(decideRoomCompaction(automatic, context, 1_000_001)).toEqual({
            action: 'compact', sessionId: 'native-thread-a', reason: 'Owner context limit reached'
        })
        for (const changed of [
            { turnState: 'running' as const }, { pendingNativeRequests: 1 }, { unsettledDeliveries: 1 },
            { nativeCompactionSupported: false }
        ]) expect(decideRoomCompaction(automatic, { ...context, ...changed }, 1_000_001).action).toBe('hold')
    })
    it('holds on missing, estimated or stale telemetry and ignores unclassified legacy agents', () => {
        for (const changed of [
            { source: 'estimated' as const }, { contextUsedTokens: null }, { observedAt: null }
        ]) expect(decideRoomCompaction(automatic, { ...context, ...changed }, 1_000_001).action).toBe('hold')
        expect(decideRoomCompaction(automatic, context, 1_200_001).action).toBe('hold')
        expect(decideRoomCompaction(automatic, { ...context, lifecycle: 'legacy-unclassified' }, 1_000_001).action).toBe('none')
    })
    it('applies the same owner threshold and safe boundary to task Agents',()=>{
        const task={...context,lifecycle:'task' as const}
        expect(decideRoomCompaction(automatic,task,1_000_001)).toMatchObject({action:'compact',sessionId:task.sessionId})
        expect(decideRoomCompaction({...automatic,triggerPercent:90},task,1_000_001).action).toBe('none')
        expect(decideRoomCompaction(automatic,{...task,turnState:'running'},1_000_001).action).toBe('hold')
        expect(decideRoomCompaction({mode:'off'},task,1_000_001).action).toBe('none')
    })
    it('notifies without invoking compaction when the owner chose notify-only', () => {
        expect(decideRoomCompaction({ mode: 'notify-only', triggerPercent: 75 }, context, 1_000_001).action).toBe('notify')
    })
})

describe('advisory task routing', () => {
    const facts = { taskShape: 'bounded' as const, independentOutput: true,
        parallelizable: true, sharesMutableWorkspace: false, expectedTokenBudget: 5_000,
        suitablePermanentMemberId: 'permanent-a', suitablePermanentContext: null,
        ownerAllowsTaskAgents: true, providerResource: 'available' as const }
    it('suggests an independent task only when scope, budget and resource are explicit', () => {
        expect(adviseRoomTaskRoute(facts).action).toBe('propose-task-agent')
        expect(adviseRoomTaskRoute({ ...facts, expectedTokenBudget: null }).action).toBe('hold')
        expect(adviseRoomTaskRoute({ ...facts, providerResource: 'unknown' }).action).toBe('hold')
        expect(adviseRoomTaskRoute({ ...facts, ownerAllowsTaskAgents: false }).action).toBe('use-permanent')
    })
    it('keeps continuing or shared-workspace work with a permanent owner', () => {
        for (const changed of [
            { taskShape: 'ongoing' as const }, { independentOutput: false },
            { parallelizable: false }, { sharesMutableWorkspace: true }
        ]) expect(adviseRoomTaskRoute({ ...facts, ...changed }).action).toBe('use-permanent')
        expect(adviseRoomTaskRoute({ ...facts, taskShape: 'unknown' }).action).toBe('hold')
    })
    it('prefers safe same-session compaction over replacing a permanent agent', () => {
        expect(adviseRoomTaskRoute({ ...facts, suitablePermanentContext: {
            action: 'compact', sessionId: 'thread-a', reason: 'Owner context limit reached'
        } }).action).toBe('compact-then-use')
    })
})


describe('compact and delegated defaults',()=>{
    it('accepts integer 40–100 and rejects out of range and fractional limits',()=>{
        for(const triggerPercent of [40,80,100])expect(RoomContextPolicySchema.safeParse({mode:'automatic',triggerPercent,reserveTokens:8000}).success).toBe(true)
        for(const triggerPercent of [39,101,80.5])expect(RoomContextPolicySchema.safeParse({mode:'automatic',triggerPercent,reserveTokens:8000}).success).toBe(false)
    })
    it('permits unknown quota without count limits but rejects provider limits and stale leases',()=>{
        const policy={...ROOM_DEFAULT_DELEGATION_POLICY,allowedProviders:[...ROOM_DEFAULT_DELEGATION_POLICY.allowedProviders],allowedWorkspaceRoots:['/']}
        const normal={...admission,policy,capacity:{...admission.capacity,providerResource:'unknown' as const}}
        expect(authorizeTaskAgent(normal).allowed).toBe(true)
        expect(authorizeTaskAgent({...normal,capacity:{...normal.capacity,providerResource:'limited' as const}}).allowed).toBe(false)
        for(const capacity of [{...normal.capacity,active:3},{...normal.capacity,total:24}])expect(authorizeTaskAgent({...normal,capacity}).allowed).toBe(true)
        expect(authorizeTaskAgent({...normal,managerControlEpoch:3}).allowed).toBe(false)
    })
    it('supports Antigravity (agy) as a native Room provider and saved session query target while keeping manager task delegation restricted', () => {
        expect(RoomNativeProviderSchema.safeParse('agy').success).toBe(true)
        expect(RoomPermanentAgentRequestSchema.safeParse({
            commandId, role: 'worker', displayName: 'Agy Worker', provider: 'agy',
            workspace: '/work/project', machineId: 'machine-a'
        }).success).toBe(true)
        expect(RoomNativeSavedQuerySchema.safeParse({
            namespace: 'default', machineId: 'machine-a', provider: 'agy', workspace: '/work/project'
        }).success).toBe(true)
        expect(RoomTaskAgentRequestSchema.safeParse({
            commandId, provider: 'agy', workspace: '/work/project', objective: 'Do work'
        }).success).toBe(false)
    })
})
