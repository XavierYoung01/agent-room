import type { PermissionMode, CodexCollaborationMode } from '@hapi/protocol'
import type { ModelApiPublic, ModelApiWrite } from '@hapi/protocol/piConnection'
import type { AttachmentMetadata, AuthResponse, MachinesResponse, MessagesResponse, PushSubscriptionPayload, PushUnsubscribePayload, PushVapidPublicKeyResponse, VisibilityPayload, HubHealthResponse, SessionResponse } from '@/types/api'
import type { QueuedStateResponse, AgyModelsResponse, CodexModelsResponse, CursorModelsResponse, DeleteUploadResponse, FileReadResponse, GrokModelsResponse, KimiModelsResponse, CopilotModelsResponse, GrokReasoningEffortResponse, MachineListDirectoryResponse, OpencodeModelsResponse, OpencodeReasoningEffortResponse, SqliteStorageUsageResponse, HubSettingsResponse, UpdateHubSettingsRequest, UsageSummaryResponse, UploadFileResponse } from '@hapi/protocol/apiTypes'
import type { MessageDeliveryMode } from '@hapi/protocol'
import type { TranscriptionMode, TranscriptionProvider, TranscriptionProviderInfo } from '@hapi/protocol/voice'
import type { RoomCreateRequest, RoomClaudeQuestion, RoomCodexQuestion, RoomCodexQuestionDetail, RoomNativePrompt, RoomNativePromptDetail, RoomDelivery, RoomDeliveryAttention, RoomEvent, RoomEventHistoryPage, RoomInboxMessage, RoomImage, RoomMember, RoomReachLimitStatus, RoomMessageSearchPage, RoomMessageSpeakers, RoomMessageRequest, RoomProcessingUpdateRequest, RoomReminder, RoomManagerSupervisionSummary, RoomScheduledReminder, RoomRecord, RoomSnapshot } from '@hapi/protocol/rooms'

export type NativeAgentConfig = {
    permissionMode?: PermissionMode
    model?: string | null
    modelReasoningEffort?: string | null
    effort?: string | null
    serviceTier?: string | null
    collaborationMode?: CodexCollaborationMode
}

export type ProviderCredentialSource = 'env' | 'settings' | 'none'

export interface MaskedCredentialStatus {
    configured: boolean
    source: ProviderCredentialSource
    hint: string | null
    editable: boolean
}

export interface TranscriptionCredentialStatus {
    openai: MaskedCredentialStatus
    elevenlabs: MaskedCredentialStatus
    deepgram: MaskedCredentialStatus
    groq: MaskedCredentialStatus
    openaiCompatible: {
        configured: boolean
        source: ProviderCredentialSource
        baseUrl: string | null
        model: string | null
        baseUrlEditable: boolean
        modelEditable: boolean
        apiKey: MaskedCredentialStatus
    }
    voiceStudio: {
        configured: boolean
        source: ProviderCredentialSource
        baseUrl: string | null
        baseUrlEditable: boolean
        apiKey: MaskedCredentialStatus
    }
    voiceBackends: {
        elevenlabs: MaskedCredentialStatus
        geminiLive: MaskedCredentialStatus
        qwenRealtime: MaskedCredentialStatus
    }
}

export interface TranscriptionCredentialsUpdate {
    openai?: string | null
    elevenlabs?: string | null
    deepgram?: string | null
    groq?: string | null
    openaiCompatible?: {
        baseUrl?: string | null
        model?: string | null
        apiKey?: string | null
    }
    voiceStudio?: {
        baseUrl?: string | null
        apiKey?: string | null
    }
    geminiLive?: string | null
    qwenRealtime?: string | null
}

type ApiClientOptions = {
    baseUrl?: string
    getToken?: () => string | null
    onUnauthorized?: () => Promise<string | null>
}

type ErrorPayload = {
    error?: unknown
    code?: unknown
}

function parseErrorCode(bodyText: string): string | undefined {
    try {
        const parsed = JSON.parse(bodyText) as ErrorPayload
        if (typeof parsed.code === 'string') return parsed.code
        if (typeof parsed.error === 'string') return parsed.error
        return undefined
    } catch {
        return undefined
    }
}

function readableApiError(status: number, body: string): string {
    try {
        const payload = JSON.parse(body) as ErrorPayload
        if (typeof payload.error === 'string' && payload.error.trim()) return payload.error
    } catch { /* Proxy error pages are not useful messages for people. */ }
    if (status === 409) return 'This action is no longer available. Refresh the conversation and try again.'
    if (status === 403) return 'You do not have permission to do this.'
    if (status === 404) return 'This item is no longer available.'
    return 'The request could not be completed. Please try again.'
}

export class ApiError extends Error {
    status: number
    code?: string
    body?: string

    constructor(message: string, status: number, code?: string, body?: string) {
        super(message)
        this.name = 'ApiError'
        this.status = status
        this.code = code
        this.body = body
    }
}

export class ApiClient {
    private token: string
    private readonly baseUrl: string | null
    private readonly getToken: (() => string | null) | null
    private readonly onUnauthorized: (() => Promise<string | null>) | null

    constructor(token: string, options?: ApiClientOptions) {
        this.token = token
        this.baseUrl = options?.baseUrl ?? null
        this.getToken = options?.getToken ?? null
        this.onUnauthorized = options?.onUnauthorized ?? null
    }

    private buildUrl(path: string): string {
        if (!this.baseUrl) {
            return path
        }
        try {
            return new URL(path, this.baseUrl).toString()
        } catch {
            return path
        }
    }

    private async request<T>(
        path: string,
        init?: RequestInit,
        attempt: number = 0,
        overrideToken?: string | null
    ): Promise<T> {
        const headers = new Headers(init?.headers)
        const liveToken = this.getToken ? this.getToken() : null
        const authToken = overrideToken !== undefined
            ? (overrideToken ?? (liveToken ?? this.token))
            : (liveToken ?? this.token)
        if (authToken) {
            headers.set('authorization', `Bearer ${authToken}`)
        }
        if (init?.body !== undefined && !(init.body instanceof FormData) && !headers.has('content-type')) {
            headers.set('content-type', 'application/json')
        }

        const res = await fetch(this.buildUrl(path), {
            ...init,
            headers
        })

        if (res.status === 401) {
            if (attempt === 0 && this.onUnauthorized) {
                const refreshed = await this.onUnauthorized()
                if (refreshed) {
                    this.token = refreshed
                    return await this.request<T>(path, init, attempt + 1, refreshed)
                }
            }
            throw new Error('Session expired. Please sign in again.')
        }

        if (!res.ok) {
            const body = await res.text().catch(() => '')
            const code = parseErrorCode(body)
            throw new ApiError(
                readableApiError(res.status, body),
                res.status,
                code,
                body || undefined
            )
        }

        return await res.json() as T
    }

    async authenticate(auth:
        | { initData: string }
        | { accessToken: string }
        | { accountSession: true }
        | { username: string, password: string }
    ): Promise<AuthResponse> {
        const res = await fetch(this.buildUrl('/api/auth'), {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            credentials: 'include',
            // Cloudflare Access may redirect an expired browser session to its
            // login host. Following that cross-origin redirect makes fetch fail
            // with a generic network error, which the form used to call a bad
            // password. Keep the redirect observable to the login UI.
            redirect: 'manual',
            body: JSON.stringify(auth)
        })

        if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) {
            throw new ApiError('Web access sign-in is required', 0, 'web_access_required')
        }

        if (!res.ok) {
            const body = await res.text().catch(() => '')
            const code = parseErrorCode(body)
            const detail = body ? `: ${body}` : ''
            throw new ApiError(`Auth failed: HTTP ${res.status} ${res.statusText}${detail}`, res.status, code, body || undefined)
        }

        return await res.json() as AuthResponse
    }

    async logoutAccount(): Promise<void> {
        const res = await fetch(this.buildUrl('/api/auth/logout'), {
            method: 'POST',
            credentials: 'include'
        })
        if (!res.ok) throw new ApiError(`Logout failed: HTTP ${res.status} ${res.statusText}`, res.status)
    }

    async bind(auth: { initData: string; accessToken: string }): Promise<AuthResponse> {
        const res = await fetch(this.buildUrl('/api/bind'), {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(auth)
        })

        if (!res.ok) {
            const body = await res.text().catch(() => '')
            const code = parseErrorCode(body)
            const detail = body ? `: ${body}` : ''
            throw new ApiError(`Bind failed: HTTP ${res.status} ${res.statusText}${detail}`, res.status, code, body || undefined)
        }

        return await res.json() as AuthResponse
    }

    async getRoomArtifactInfo(roomId:string,artifactId:string):Promise<{displayPath:string;originalPath:string;mimeType:string;size:number}> {
        return this.request(`/api/rooms/${encodeURIComponent(roomId)}/artifacts/${encodeURIComponent(artifactId)}/info`)
    }
    async downloadRoomArtifact(roomId:string,artifactId:string):Promise<Blob> {
        const token = this.getToken?.() ?? this.token
        const response = await fetch(this.buildUrl(`/api/rooms/${encodeURIComponent(roomId)}/artifacts/${encodeURIComponent(artifactId)}`),
            {headers:token?{authorization:`Bearer ${token}`}:undefined,cache:'no-store'})
        if(!response.ok)throw new Error('Saved file is unavailable')
        return response.blob()
    }

    async nativeRoom<T>(roomId:string,path:string,body?:unknown,method='POST',options?:Pick<RequestInit,'keepalive'>):Promise<T> {
        return this.request<T>(`/api/rooms/${encodeURIComponent(roomId)}/native/${path}`,
            body===undefined?options:{...options,method,body:JSON.stringify(body)})
    }

    async getModelApis(): Promise<{ apis: ModelApiPublic[] }> {
        return this.request('/api/model-apis', { cache: 'no-store' })
    }
    async saveModelApi(id: string | null, input: ModelApiWrite): Promise<ModelApiPublic> {
        return this.request(`/api/model-apis${id ? `/${encodeURIComponent(id)}` : ''}`, {
            method: id ? 'PUT' : 'POST', body: JSON.stringify(input),
        })
    }
    async deleteModelApi(id: string): Promise<{ deleted: boolean }> {
        return this.request(`/api/model-apis/${encodeURIComponent(id)}`, { method: 'DELETE' })
    }

    async getRooms(): Promise<{ rooms: RoomRecord[]; deletedRooms: RoomRecord[] }> {
        return await this.request('/api/rooms')
    }

    async deleteRoom(roomId: string, confirmation: string, commandId: string): Promise<{ snapshot: RoomSnapshot; event: RoomEvent|null; inserted: boolean; archiveState?:'waiting'|'archived'; pendingAgents?:Array<{memberId:string;displayName:string;state:string}> }> {
        return await this.request(`/api/rooms/${encodeURIComponent(roomId)}/delete`, {
            method: 'POST', body: JSON.stringify({ confirmation, commandId })
        })
    }

    async purgeRoom(roomId: string, confirmation: string, commandId: string): Promise<{ job: {
        state: string; lastError: string | null; attachedMembersNotStopped: number; providerHistoryRetained: boolean; stops: Array<{ memberId: string; commandId: string; state: string; hapiSessionId?: string; controlEpoch?: number }>
    } }> {
        return await this.request(`/api/rooms/${encodeURIComponent(roomId)}/purge`, {
            method: 'POST', body: JSON.stringify({ confirmation, deleteConfirmation: 'DELETE ROOM', commandId })
        })
    }

    async getRoomPurge(roomId: string): Promise<{ job: { state: string; lastError: string | null;
        attachedMembersNotStopped: number; providerHistoryRetained: boolean; stops: Array<{ memberId: string; commandId: string; state: string; hapiSessionId?: string; controlEpoch?: number }> } }> {
        return await this.request(`/api/rooms/${encodeURIComponent(roomId)}/purge`)
    }

    async retryRoomPurge(roomId: string): Promise<{ job: { state: string; lastError: string | null;
        attachedMembersNotStopped: number; providerHistoryRetained: boolean; stops: Array<{ memberId: string; commandId: string; state: string; hapiSessionId?: string; controlEpoch?: number }> } }> {
        return await this.request(`/api/rooms/${encodeURIComponent(roomId)}/purge/retry`, { method: 'POST' })
    }

    async retainRoomSession(roomId: string, input: { memberId: string; stopCommandId: string;
        hapiSessionId: string; expectedControlEpoch: number; confirmation: string }) {
        return await this.request<{ job: { state: string } }>(`/api/rooms/${encodeURIComponent(roomId)}/purge/retain-session`, {
            method: 'POST', body: JSON.stringify({ ...input, retainConfirmation: 'KEEP SESSION AND DELETE ROOM' })
        })
    }

    async restoreRoom(roomId: string, commandId: string): Promise<{ snapshot: RoomSnapshot; event: RoomEvent; inserted: boolean }> {
        return await this.request(`/api/rooms/${encodeURIComponent(roomId)}/restore`, {
            method: 'POST', body: JSON.stringify({ commandId })
        })
    }

    async renameRoom(roomId: string, commandId: string, name: string): Promise<{ snapshot: RoomSnapshot; event: RoomEvent; inserted: boolean }> {
        return await this.request(`/api/rooms/${encodeURIComponent(roomId)}/rename`, {
            method: 'POST', body: JSON.stringify({ commandId, name })
        })
    }

    async createRoom(input: RoomCreateRequest): Promise<{ snapshot: RoomSnapshot; event: RoomEvent; inserted: boolean }> {
        return await this.request('/api/rooms', { method: 'POST', body: JSON.stringify(input) })
    }
    async getManagerSavedSessions(input:{machineId:string;provider:'claude'|'codex'|'agy';workspace:string;offset:number}):Promise<{
        sessions:Array<{nativeSessionId:string;providerStoreFingerprint:string;title:string;modifiedAt:number;unavailable?:boolean;usage?:'in_use'|'not_detected'|'unknown'}>;nextOffset:number|null}> {
        return await this.request('/api/rooms/native/saved-sessions',{method:'POST',body:JSON.stringify(input)})
    }

    async getRoom(roomId: string): Promise<{ snapshot: RoomSnapshot; reachLimits: RoomReachLimitStatus[] }> {
        return await this.request(`/api/rooms/${encodeURIComponent(roomId)}`)
    }

    async getRoomDeliveryAttention(roomId: string, deliveryIds: string[]): Promise<{ attention: Record<string, RoomDeliveryAttention> }> {
        return await this.request(`/api/rooms/${encodeURIComponent(roomId)}/delivery-attention`, {
            method: 'POST', body: JSON.stringify({ deliveryIds })
        })
    }

    async getRoomEventHistory(roomId: string, beforeSeq?: number): Promise<RoomEventHistoryPage> {
        const query = beforeSeq === undefined ? 'limit=100' : `limit=200&beforeSeq=${beforeSeq}`
        return await this.request(`/api/rooms/${encodeURIComponent(roomId)}/event-history?${query}`)
    }

    async getRoomEvents(roomId: string, afterSeq = 0, limit = 200): Promise<{ events: RoomEvent[]; nextAfterSeq: number; hasMore: boolean }> {
        return await this.request(`/api/rooms/${encodeURIComponent(roomId)}/events?afterSeq=${afterSeq}&limit=${limit}`)
    }

    async searchRoomMessages(roomId: string, query: { q: string; actorId?: string; actorIds?: string[]; beforeSeq?: number }): Promise<RoomMessageSearchPage> {
        const params = new URLSearchParams()
        if (query.q) params.set('q', query.q)
        if (query.actorId) params.set('actorId', query.actorId)
        for(const id of query.actorIds??[]) params.append('actorIds',id)
        if (query.beforeSeq) params.set('beforeSeq', String(query.beforeSeq))
        return await this.request(`/api/rooms/${encodeURIComponent(roomId)}/messages/search?${params}`)
    }

    async getRoomMessageSpeakers(roomId: string, afterId?: string): Promise<RoomMessageSpeakers> {
        const params = new URLSearchParams()
        if (afterId) params.set('afterId', afterId)
        return await this.request(`/api/rooms/${encodeURIComponent(roomId)}/messages/speakers?${params}`)
    }

    async getRoomEvent(roomId: string, eventId: string): Promise<{ event: RoomEvent }> {
        return await this.request(`/api/rooms/${encodeURIComponent(roomId)}/events/${encodeURIComponent(eventId)}`)
    }

    async updateRoomProcessing(roomId: string, input: RoomProcessingUpdateRequest): Promise<{ event: RoomEvent; inserted: boolean }> {
        return await this.request(`/api/rooms/${encodeURIComponent(roomId)}/processing/${encodeURIComponent(input.eventId)}`, {
            method: 'POST', body: JSON.stringify(input)
        })
    }

    async getRoomClaudeQuestions(roomId: string): Promise<{ questions: RoomClaudeQuestion[] }> {
        return await this.request(`/api/rooms/${encodeURIComponent(roomId)}/claude-questions`)
    }

    async getRoomNativePrompts(roomId: string): Promise<{ prompts: RoomNativePrompt[] }> {
        return await this.request(`/api/rooms/${encodeURIComponent(roomId)}/native-prompts`)
    }

    async getRoomCodexQuestions(roomId: string): Promise<{ questions: RoomCodexQuestion[] }> {
        return await this.request(`/api/rooms/${encodeURIComponent(roomId)}/codex-questions`)
    }

    async getRoomCodexQuestionDetail(roomId: string, requestId: string): Promise<{ question: RoomCodexQuestionDetail }> {
        return await this.request(`/api/rooms/${encodeURIComponent(roomId)}/codex-questions/${encodeURIComponent(requestId)}`)
    }

    async answerRoomCodexQuestion(roomId: string, requestId: string, answer: string, password: string): Promise<{ state: string }> {
        return await this.request(`/api/rooms/${encodeURIComponent(roomId)}/codex-questions/${encodeURIComponent(requestId)}/answer`, {
            method: 'POST', body: JSON.stringify({ answer, password })
        })
    }

    async getRoomNativePromptDetail(roomId: string, requestId: string): Promise<{ prompt: RoomNativePromptDetail }> {
        return await this.request(`/api/rooms/${encodeURIComponent(roomId)}/native-prompts/${encodeURIComponent(requestId)}`)
    }

    async decideRoomNativePrompt(roomId: string, requestId: string, decision: 'allow_once' | 'deny', password: string): Promise<{ prompt: RoomNativePrompt }> {
        return await this.request(`/api/rooms/${encodeURIComponent(roomId)}/native-prompts/${encodeURIComponent(requestId)}/decide`, {
            method: 'POST', body: JSON.stringify({ decision, password, confirmation: decision === 'allow_once' ? 'ALLOW ONCE' : 'DENY' })
        })
    }

    async returnRoomNativePromptToTerminal(roomId: string, requestId: string): Promise<{ prompt: RoomNativePrompt }> {
        return await this.request(`/api/rooms/${encodeURIComponent(roomId)}/native-prompts/${encodeURIComponent(requestId)}/return-to-terminal`, {
            method: 'POST'
        })
    }

    async takeOverRoomClaudeQuestion(roomId: string, requestId: string): Promise<{ event: RoomEvent; question: RoomClaudeQuestion }> {
        return await this.request(`/api/rooms/${encodeURIComponent(roomId)}/claude-questions/${encodeURIComponent(requestId)}/takeover`, { method: 'POST' })
    }

    async postRoomMessage(roomId: string, input: RoomMessageRequest): Promise<{ event: RoomEvent; inserted: boolean; deliveries: RoomDelivery[]; warnings: string[] }> {
        return await this.request(`/api/rooms/${encodeURIComponent(roomId)}/messages`, { method: 'POST', body: JSON.stringify(input) })
    }

    async uploadRoomImage(roomId: string, file: File): Promise<RoomImage> {
        const response = await this.request<{ image: RoomImage }>(`/api/rooms/${encodeURIComponent(roomId)}/images`, {
            method: 'POST', body: file,
            headers: { 'content-type': file.type, 'x-file-name': encodeURIComponent(file.name) }
        })
        return response.image
    }

    async discardRoomImage(roomId: string, imageId: string): Promise<void> {
        await this.request(`/api/rooms/${encodeURIComponent(roomId)}/images/${encodeURIComponent(imageId)}`, { method: 'DELETE' })
    }

    async roomImageBlob(image: RoomImage): Promise<Blob> {
        const token = this.getToken?.() ?? this.token
        const response = await fetch(this.buildUrl(image.url), { headers: token ? { authorization: `Bearer ${token}` } : undefined, cache: 'no-store' })
        if (!response.ok) throw new ApiError(`Room image ${response.status}`, response.status)
        return await response.blob()
    }

    async renameRoomMember(roomId: string, memberId: string, displayName: string): Promise<{ member: RoomMember; event: RoomEvent; inserted: boolean }> {
        return await this.request(`/api/rooms/${encodeURIComponent(roomId)}/members/${encodeURIComponent(memberId)}/rename`, {
            method: 'POST', body: JSON.stringify({ commandId: crypto.randomUUID(), displayName })
        })
    }

    async getRoomReminders(roomId: string): Promise<{ reminders: RoomReminder[] }> {
        return await this.request(`/api/rooms/${encodeURIComponent(roomId)}/reminders`)
    }

    async getRoomManagerSupervisionSummary(roomId: string): Promise<{ supervision: RoomManagerSupervisionSummary | null }> {
        return await this.request(`/api/rooms/${encodeURIComponent(roomId)}/manager-supervision-summary`)
    }

    async getRoomMessageRecipients(roomId: string): Promise<{ recipients: import('@hapi/protocol/rooms').RoomMessageRecipients }> {
        return await this.request(`/api/rooms/${encodeURIComponent(roomId)}/message-recipients`)
    }

    async updateRoomMessageRecipients(roomId: string, input: { commandId: string; expectedRevision: number; memberIds: string[] }): Promise<{ recipients: import('@hapi/protocol/rooms').RoomMessageRecipients }> {
        return await this.request(`/api/rooms/${encodeURIComponent(roomId)}/message-recipients`, { method: 'PUT', body: JSON.stringify(input) })
    }

    async getRoomSettings(roomId: string): Promise<{ settings: import('@hapi/protocol/rooms').RoomSettings }> {
        return await this.request(`/api/rooms/${encodeURIComponent(roomId)}/settings`)
    }

    async updateRoomSettings(roomId: string, input: { commandId: string; expectedRevision: number; autoSupervision: boolean }): Promise<{ settings: import('@hapi/protocol/rooms').RoomSettings }> {
        return await this.request(`/api/rooms/${encodeURIComponent(roomId)}/settings`, { method: 'PUT', body: JSON.stringify(input) })
    }

    async transferRoomManager(roomId: string, input: import('@hapi/protocol/rooms').RoomManagerTransfer): Promise<unknown> {
        return await this.request(`/api/rooms/${encodeURIComponent(roomId)}/manager`, {method:'POST',body:JSON.stringify(input)})
    }

    async cancelRoomManagerSupervision(roomId: string, supervisionId: string, commandId: string): Promise<unknown> {
        return await this.request(`/api/rooms/${encodeURIComponent(roomId)}/manager-supervision/${encodeURIComponent(supervisionId)}/cancel`, {
            method: 'POST', body: JSON.stringify({ commandId })
        })
    }

    async getRoomMessageReaders(roomId: string, eventIds: string[]): Promise<{ readers: import('@hapi/protocol/roomMessageReads').RoomMessageReader[] }> {
        return await this.request(`/api/rooms/${encodeURIComponent(roomId)}/message-readers?eventIds=${eventIds.map(encodeURIComponent).join(',')}`)
    }

    async getRoomReplyDismissals(roomId:string): Promise<{eventIds:string[]}> {
        return await this.request(`/api/rooms/${encodeURIComponent(roomId)}/reply-dismissals`)
    }
    async dismissRoomReplies(roomId:string,input:{commandId:string;eventIds:string[]}): Promise<{eventIds:string[]}> {
        return await this.request(`/api/rooms/${encodeURIComponent(roomId)}/reply-dismissals`,{method:'POST',body:JSON.stringify(input)})
    }

    async getRoomMessageStars(roomId: string): Promise<{ eventIds: string[] }> {
        return await this.request(`/api/rooms/${encodeURIComponent(roomId)}/message-stars`)
    }

    async setRoomMessageStar(roomId: string, eventId: string, starred: boolean): Promise<{ eventIds: string[] }> {
        return await this.request(`/api/rooms/${encodeURIComponent(roomId)}/message-stars/${encodeURIComponent(eventId)}`, {
            method: 'PUT',
            body: JSON.stringify({ starred })
        })
    }

    async getRoomMessageReads(roomId: string): Promise<{ eventIds: string[]; inbox: RoomInboxMessage[] }> {
        return await this.request(`/api/rooms/${encodeURIComponent(roomId)}/message-reads?inbox=1`)
    }
    async markRoomMessagesRead(roomId: string,eventIds:string[]): Promise<{marked:number}> {
        return await this.request(`/api/rooms/${encodeURIComponent(roomId)}/message-reads`,{method:'POST',body:JSON.stringify({eventIds})})
    }
    async markAllRoomMessagesRead(roomId: string): Promise<{marked:number}> {
        return await this.request(`/api/rooms/${encodeURIComponent(roomId)}/message-reads/all`,{method:'POST'})
    }

    async getRoomOwnerMentionReads(roomId: string): Promise<{ eventIds: string[] }> {
        return await this.request(`/api/rooms/${encodeURIComponent(roomId)}/owner-mention-reads`)
    }

    async markRoomOwnerMentionsRead(roomId: string, eventIds: string[]): Promise<{ marked: number }> {
        return await this.request(`/api/rooms/${encodeURIComponent(roomId)}/owner-mention-reads`, { method: 'POST', body: JSON.stringify({ eventIds }) })
    }

    async markAllRoomOwnerMentionsRead(roomId: string): Promise<{ marked: number }> {
        return await this.request(`/api/rooms/${encodeURIComponent(roomId)}/owner-mention-reads/all`, { method: 'POST' })
    }

    async getRoomArchiveImpact(roomId: string): Promise<{ socketWatchTarget: boolean }> {
        return await this.request(`/api/rooms/${encodeURIComponent(roomId)}/archive-impact`)
    }

    async createRoomReminder(roomId: string, input: RoomScheduledReminder): Promise<{ reminder: RoomReminder }> {
        return await this.request(`/api/rooms/${encodeURIComponent(roomId)}/reminders`, { method: 'POST', body: JSON.stringify(input) })
    }

    async getRoomReminder(roomId: string, reminderId: string): Promise<{ reminder: RoomReminder }> {
        return await this.request(`/api/rooms/${encodeURIComponent(roomId)}/reminders/${encodeURIComponent(reminderId)}`)
    }

    async cancelRoomReminder(roomId: string, reminderId: string): Promise<{ reminder: RoomReminder }> {
        return await this.request(`/api/rooms/${encodeURIComponent(roomId)}/reminders/${encodeURIComponent(reminderId)}/cancel`, { method: 'POST' })
    }

    async getHealth(): Promise<HubHealthResponse> {
        return await this.request<HubHealthResponse>('/health')
    }

    async getPushVapidPublicKey(): Promise<PushVapidPublicKeyResponse> {
        return await this.request<PushVapidPublicKeyResponse>('/api/push/vapid-public-key')
    }

    async subscribePushNotifications(payload: PushSubscriptionPayload): Promise<void> {
        await this.request('/api/push/subscribe', {
            method: 'POST',
            body: JSON.stringify(payload)
        })
    }

    async unsubscribePushNotifications(payload: PushUnsubscribePayload): Promise<void> {
        await this.request('/api/push/subscribe', {
            method: 'DELETE',
            body: JSON.stringify(payload)
        })
    }

    async setVisibility(payload: VisibilityPayload): Promise<void> {
        await this.request('/api/visibility', {
            method: 'POST',
            body: JSON.stringify(payload)
        })
    }

    private roomAgentScope?: { roomId: string; memberId: string; sessionId: string; controlEpoch: number }

    /** Chat renderer adapter. Every read remains tied to the selected Room member. */
    forRoomAgent(roomId: string, memberId: string, sessionId: string, controlEpoch: number): ApiClient {
        const scoped = Object.create(this) as ApiClient
        scoped.roomAgentScope = { roomId, memberId, sessionId, controlEpoch }
        return scoped
    }

    private roomAgentPath(sessionId: string): string {
        const scope = this.roomAgentScope
        if (!scope || scope.sessionId !== sessionId) throw new Error('Select the exact Room agent conversation')
        return `/api/rooms/${encodeURIComponent(scope.roomId)}/native/agents/${encodeURIComponent(scope.memberId)}`
    }

    async configureRoomAgent(sessionId: string, config: NativeAgentConfig): Promise<void> {
        const scope=this.roomAgentScope
        await this.request(`${this.roomAgentPath(sessionId)}/config`,{
            method:'POST',body:JSON.stringify({expectedControlEpoch:scope!.controlEpoch,...config})
        })
    }

    async getSession(sessionId: string): Promise<SessionResponse> {
        return await this.request<SessionResponse>(`${this.roomAgentPath(sessionId)}/session`)
    }

    async getNativeRoomSession(roomId: string, memberId: string): Promise<SessionResponse> {
        return await this.nativeRoom<SessionResponse>(roomId, `agents/${encodeURIComponent(memberId)}/session`)
    }

    async readNativeRoomFile(roomId: string, memberId: string, path: string): Promise<FileReadResponse> {
        const query = new URLSearchParams({ path })
        return await this.nativeRoom<FileReadResponse>(roomId, `agents/${encodeURIComponent(memberId)}/file?${query}`)
    }

    async readRoomEventFile(roomId: string, eventId: string, path: string): Promise<FileReadResponse> {
        const query = new URLSearchParams({ path })
        return await this.request<FileReadResponse>(`/api/rooms/${encodeURIComponent(roomId)}/events/${encodeURIComponent(eventId)}/file?${query}`)
    }

    async getNativeRoomMessages(
        roomId: string,
        memberId: string,
        options: Parameters<ApiClient['getMessages']>[1]
    ): Promise<MessagesResponse> {
        return await this.getMessagesFromPath(
            `/api/rooms/${encodeURIComponent(roomId)}/native/agents/${encodeURIComponent(memberId)}/messages`,
            options
        )
    }

    /** The Hub's recorded receipt for rows this client still shows as queued. See reconcileQueuedState. */
    async getQueuedState(sessionId: string, localIds: string[]): Promise<QueuedStateResponse> {
        return await this.request<QueuedStateResponse>(`${this.roomAgentPath(sessionId)}/messages/queued-state`, {
            method: 'POST',
            body: JSON.stringify({ localIds })
        })
    }

    async getMessages(
        sessionId: string,
        options: {
            beforeSeq?: number | null
            beforeAt?: number | null
            afterSeq?: number | null
            afterAt?: number | null
            untilSeq?: number | null
            untilAt?: number | null
            epoch?: number | null
            limit?: number
        }
    ): Promise<MessagesResponse> {
        return await this.getMessagesFromPath(`${this.roomAgentPath(sessionId)}/messages`, options)
    }

    private async getMessagesFromPath(
        path: string,
        options: Parameters<ApiClient['getMessages']>[1]
    ): Promise<MessagesResponse> {
        const params = new URLSearchParams({ order: 'created-v1' })
        if (options.beforeAt !== undefined && options.beforeAt !== null) {
            params.set('beforeAt', `${options.beforeAt}`)
        }
        if (options.beforeSeq !== undefined && options.beforeSeq !== null) {
            params.set('beforeSeq', `${options.beforeSeq}`)
        }
        if (options.afterAt !== undefined && options.afterAt !== null) {
            params.set('afterAt', `${options.afterAt}`)
        }
        if (options.afterSeq !== undefined && options.afterSeq !== null) {
            params.set('afterSeq', `${options.afterSeq}`)
        }
        if (options.untilAt !== undefined && options.untilAt !== null) {
            params.set('untilAt', `${options.untilAt}`)
        }
        if (options.untilSeq !== undefined && options.untilSeq !== null) {
            params.set('untilSeq', `${options.untilSeq}`)
        }
        if (options.epoch !== undefined && options.epoch !== null) {
            params.set('epoch', `${options.epoch}`)
        }
        if (options.limit !== undefined && options.limit !== null) {
            params.set('limit', `${options.limit}`)
        }

        const qs = params.toString()
        const url = `${path}${qs ? `?${qs}` : ''}`
        return await this.request<MessagesResponse>(url)
    }

    async getGeneratedImageBlob(sessionId: string, imageId: string, attempt: number = 0, overrideToken?: string | null): Promise<Blob> {
        const headers = new Headers()
        const liveToken = this.getToken ? this.getToken() : null
        const authToken = overrideToken !== undefined
            ? (overrideToken ?? (liveToken ?? this.token))
            : (liveToken ?? this.token)
        if (authToken) {
            headers.set('authorization', `Bearer ${authToken}`)
        }
        const url = this.buildUrl(`${this.roomAgentPath(sessionId)}/generated-images/${encodeURIComponent(imageId)}`)
        let res = await fetch(url, { headers })
        // Hub returns ETag + immutable Cache-Control (#927). Default fetch cache stores 200
        // responses so remounts avoid RPC; on 304 the body is empty — read from cache.
        if (res.status === 304) {
            res = await fetch(url, { headers, cache: 'force-cache' })
        }
        if (res.status === 401 && attempt === 0 && this.onUnauthorized) {
            const refreshed = await this.onUnauthorized()
            if (refreshed) {
                this.token = refreshed
                return await this.getGeneratedImageBlob(sessionId, imageId, attempt + 1, refreshed)
            }
        }
        if (!res.ok) {
            throw new ApiError(`HTTP ${res.status}`, res.status, undefined, await res.text().catch(() => undefined))
        }
        return await res.blob()
    }

    async uploadFile(sessionId: string, filename: string, content: string, mimeType: string): Promise<UploadFileResponse> {
        const route = this.roomAgentPath(sessionId)
        return this.request<UploadFileResponse>(route + '/attachments', {
            method: 'POST', body: JSON.stringify({filename, content, mimeType, expectedControlEpoch: this.roomAgentScope!.controlEpoch})
        })
    }

    async deleteUploadFile(sessionId: string, path: string): Promise<DeleteUploadResponse> {
        const route = this.roomAgentPath(sessionId)
        return this.request<DeleteUploadResponse>(route + '/attachments/' + encodeURIComponent(path) + '/remove', {
            method: 'POST', body: JSON.stringify({expectedControlEpoch: this.roomAgentScope!.controlEpoch})
        })
    }

    async sendMessage(
        sessionId: string,
        text: string,
        localId?: string | null,
        attachments?: AttachmentMetadata[],
        scheduledAt?: number | null,
        deliveryMode?: MessageDeliveryMode,
    ): Promise<void> {
        const scope = this.roomAgentScope
        this.roomAgentPath(sessionId)
        if (attachments?.length || scheduledAt || deliveryMode === 'steer') throw new Error('Use Room messages for images, schedules or steering')
        await this.request(this.roomAgentPath(sessionId) + '/input', {
            method: 'POST',
            body: JSON.stringify({ commandId: localId || crypto.randomUUID(), text, expectedControlEpoch: scope!.controlEpoch })
        })
    }

    async abortSession(sessionId: string): Promise<void> {
        throw new Error('Use the Room member controls for this action')
    }

    async implementCodexPlan(sessionId: string, planId: string): Promise<void> {
        throw new Error('Use the Room member controls for this action')
    }

    async approvePermission(
        sessionId: string,
        requestId: string,
        modeOrOptions?: 'default' | 'acceptEdits' | 'auto' | 'bypassPermissions' | 'plan' | {
            mode?: 'default' | 'acceptEdits' | 'auto' | 'bypassPermissions' | 'plan'
            allowTools?: string[]
            decision?: 'approved' | 'approved_for_session' | 'denied' | 'abort'
            answers?: Record<string, string[]> | Record<string, { answers: string[] }>
        }
    ): Promise<void> {
        throw new Error('Use the Room member controls for this action')
    }

    async denyPermission(
        sessionId: string,
        requestId: string,
        options?: {
            decision?: 'approved' | 'approved_for_session' | 'denied' | 'abort'
        }
    ): Promise<void> {
        throw new Error('Use the Room member controls for this action')
    }

    async getMachines(): Promise<MachinesResponse> {
        return await this.request<MachinesResponse>('/api/machines')
    }

    /** Pass an empty string to clear the custom name and fall back to the hostname. */
    async renameMachine(machineId: string, displayName: string): Promise<void> {
        await this.request(`/api/machines/${encodeURIComponent(machineId)}`, {
            method: 'PATCH',
            body: JSON.stringify({ displayName })
        })
    }

    async getSqliteStorageUsage(): Promise<SqliteStorageUsageResponse> {
        return await this.request<SqliteStorageUsageResponse>('/api/storage/sqlite')
    }

    async getHubSettings(): Promise<HubSettingsResponse> {
        return await this.request<HubSettingsResponse>('/api/hub-settings')
    }

    async updateHubSettings(settings: UpdateHubSettingsRequest): Promise<HubSettingsResponse> {
        return await this.request<HubSettingsResponse>('/api/hub-settings', {
            method: 'PUT',
            body: JSON.stringify(settings)
        })
    }

    async getUsageSummary(
        range: '7d' | '30d' | 'all' = '7d',
        timeZone: string = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
    ): Promise<UsageSummaryResponse> {
        const params = new URLSearchParams({
            range,
            timeZone
        })
        return await this.request<UsageSummaryResponse>(`/api/usage/summary?${params.toString()}`)
    }

    async restartMachineRunner(machineId: string): Promise<{ message: string }> {
        return await this.request<{ message: string }>(
            `/api/machines/${encodeURIComponent(machineId)}/restart-runner`,
            { method: 'POST', body: '{}' }
        )
    }

    async listMachineDirectory(
        machineId: string,
        path: string,
        options?: { includeHidden?: boolean }
    ): Promise<MachineListDirectoryResponse> {
        return await this.request<MachineListDirectoryResponse>(
            `/api/machines/${encodeURIComponent(machineId)}/list-directory`,
            {
                method: 'POST',
                body: JSON.stringify({ path, includeHidden: options?.includeHidden === true })
            }
        )
    }

    async getMachineAgyModels(
        machineId: string,
        options?: { refresh?: boolean }
    ): Promise<AgyModelsResponse> {
        // Without `refresh` the machine may answer from its cached catalog.
        const query = options?.refresh ? '?refresh=true' : ''
        return await this.request<AgyModelsResponse>(
            `/api/machines/${encodeURIComponent(machineId)}/agy-models${query}`
        )
    }

    async getMachineCodexModels(machineId: string): Promise<CodexModelsResponse> {
        return await this.request<CodexModelsResponse>(
            `/api/machines/${encodeURIComponent(machineId)}/codex-models`
        )
    }

    async getSessionCodexModels(sessionId: string): Promise<CodexModelsResponse> {
        return await this.request<CodexModelsResponse>(
            `${this.roomAgentPath(sessionId)}/codex-models`
        )
    }

    async getSessionOpencodeModels(sessionId: string): Promise<OpencodeModelsResponse> {
        return await this.request<OpencodeModelsResponse>(
            `${this.roomAgentPath(sessionId)}/opencode-models`
        )
    }

    async getSessionOpencodeReasoningEffortOptions(sessionId: string): Promise<OpencodeReasoningEffortResponse> {
        return await this.request<OpencodeReasoningEffortResponse>(
            `${this.roomAgentPath(sessionId)}/opencode-reasoning-effort-options`
        )
    }

    async getSessionCursorModels(sessionId: string): Promise<CursorModelsResponse> {
        return await this.request<CursorModelsResponse>(
            `${this.roomAgentPath(sessionId)}/cursor-models`
        )
    }

    /** Generic Pi session endpoint — replaces per-method wrappers. */
    async callPiEndpoint<T = unknown>(sessionId: string, path: string, init?: RequestInit): Promise<T> {
        return await this.request<T>(
            `${this.roomAgentPath(sessionId)}/pi-${path}`,
            init
        )
    }

    async getMachineCursorModels(machineId: string): Promise<CursorModelsResponse> {
        return await this.request<CursorModelsResponse>(
            `/api/machines/${encodeURIComponent(machineId)}/cursor-models`
        )
    }

    async getSessionKimiModels(sessionId: string): Promise<KimiModelsResponse> {
        return await this.request<KimiModelsResponse>(
            `${this.roomAgentPath(sessionId)}/kimi-models`
        )
    }

    async getSessionGrokModels(sessionId: string): Promise<GrokModelsResponse> {
        return await this.request<GrokModelsResponse>(
            `${this.roomAgentPath(sessionId)}/grok-models`
        )
    }

    async getSessionCopilotModels(sessionId: string): Promise<CopilotModelsResponse> {
        return await this.request<CopilotModelsResponse>(
            `${this.roomAgentPath(sessionId)}/copilot-models`
        )
    }

    async getSessionGrokReasoningEffortOptions(sessionId: string): Promise<GrokReasoningEffortResponse> {
        return await this.request<GrokReasoningEffortResponse>(
            `${this.roomAgentPath(sessionId)}/grok-reasoning-effort-options`
        )
    }

    async fetchVoiceToken(options?: { customAgentId?: string; customApiKey?: string; voiceId?: string }): Promise<{
        allowed: boolean
        token?: string
        agentId?: string
        error?: string
    }> {
        return await this.request('/api/voice/token', {
            method: 'POST',
            body: JSON.stringify(options || {})
        })
    }

    async fetchVoices(): Promise<{ voices: Array<{ id: string; name: string; previewUrl: string; category: string }> }> {
        return await this.request('/api/voice/voices')
    }

    /** Return the current auth token (for WebSocket query-param auth). */
    getAuthToken(): string | null {
        return this.getToken ? this.getToken() : this.token
    }

    async fetchVoiceBackend(): Promise<{ backend: string | null; backends: string[] }> {
        return await this.request('/api/voice/backend')
    }

    async fetchTranscriptionProviders(): Promise<{ providers: TranscriptionProviderInfo[] }> {
        return await this.request('/api/voice/transcription/providers')
    }

    async fetchTranscriptionCredentials(): Promise<TranscriptionCredentialStatus> {
        return await this.request('/api/voice/transcription/credentials')
    }

    async updateTranscriptionCredentials(
        update: TranscriptionCredentialsUpdate
    ): Promise<TranscriptionCredentialStatus> {
        return await this.request('/api/voice/transcription/credentials', {
            method: 'PUT',
            body: JSON.stringify(update),
        })
    }

    async transcribeVoice(options: {
        file: File
        provider: TranscriptionProvider
        mode: TranscriptionMode
        language?: string
    }): Promise<{ text: string; language?: string }> {
        const form = new FormData()
        form.set('file', options.file)
        form.set('provider', options.provider)
        form.set('mode', options.mode)
        if (options.language) form.set('language', options.language)
        return await this.request('/api/voice/transcription', { method: 'POST', body: form })
    }

    async fetchRealtimeTranscriptionToken(
        provider: 'openai' | 'elevenlabs' | 'deepgram',
        language?: string,
        signal?: AbortSignal
    ): Promise<{ token: string }> {
        return await this.request('/api/voice/transcription/realtime-token', {
            method: 'POST',
            signal,
            body: JSON.stringify({ provider, language })
        })
    }

    async fetchQwenToken(): Promise<{
        allowed: boolean
        wsUrl?: string
        error?: string
    }> {
        return await this.request('/api/voice/qwen-token', {
            method: 'POST',
            body: JSON.stringify({})
        })
    }

    async fetchGeminiToken(): Promise<{
        allowed: boolean
        apiKey?: string
        wsUrl?: string
        baseUrl?: string
        error?: string
    }> {
        return await this.request('/api/voice/gemini-token', {
            method: 'POST',
            body: JSON.stringify({})
        })
    }
}
