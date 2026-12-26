import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiClient, ApiError } from './client'

describe('ApiClient error mapping', () => {
    let originalFetch: typeof globalThis.fetch
    let fetchMock: ReturnType<typeof vi.fn>

    beforeEach(() => {
        originalFetch = globalThis.fetch
        fetchMock = vi.fn()
        globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch
    })

    afterEach(() => {
        globalThis.fetch = originalFetch
    })

    it('keeps an access redirect distinct from an invalid account password', async () => {
        fetchMock.mockResolvedValueOnce(Response.redirect('https://access.example/login', 302))
        await expect(new ApiClient('', { baseUrl: 'https://room.example' }).authenticate({
            username: 'owner', password: 'fixture-password'
        })).rejects.toMatchObject({ code: 'web_access_required', status: 0 })
        const [url, init] = fetchMock.mock.calls[0]
        expect(url).toBe('https://room.example/api/auth')
        expect(init.redirect).toBe('manual')
        expect(init.credentials).toBe('include')
    })

    it('shows readable control conflicts while retaining status and raw evidence', async () => {
        const body=JSON.stringify({error:'Take control before answering a request'})
        fetchMock.mockResolvedValueOnce(new Response(body,{status:409,statusText:'Conflict'}))
        await expect(new ApiClient('token').nativeRoom('room','agents/member/requests/request/answer',{}))
            .rejects.toMatchObject({message:'Take control before answering a request',status:409,body})
        expect(fetchMock).toHaveBeenCalledTimes(1)
    })

    it('keeps automatic chat cleanup authenticated and fenced during page departure', async () => {
        fetchMock.mockResolvedValueOnce(new Response('{}',{status:200}))
        await new ApiClient('token').nativeRoom('room','agents/member/control',
            {held:false,expectedControlEpoch:7,expectedControlUpdatedAt:10},'POST',{keepalive:true})
        const [url,init]=fetchMock.mock.calls[0]
        expect(url).toBe('/api/rooms/room/native/agents/member/control')
        expect(init.keepalive).toBe(true)
        expect(init.headers.get('authorization')).toBe('Bearer token')
        expect(JSON.parse(init.body)).toEqual({held:false,expectedControlEpoch:7,expectedControlUpdatedAt:10})
    })

    it('does not expose a proxy HTML page as an error message', async () => {
        fetchMock.mockResolvedValueOnce(new Response('<html>proxy error</html>',{status:502}))
        await expect(new ApiClient('token').nativeRoom('room','state')).rejects.toMatchObject({
            message:'The request could not be completed. Please try again.',status:502,body:'<html>proxy error</html>'
        })
    })

    it('reads Room conversation detail and history through the scoped member route', async () => {
        fetchMock
            .mockResolvedValueOnce(new Response(JSON.stringify({ session: { id: 'session-1' } }), { status: 200 }))
            .mockResolvedValueOnce(new Response(JSON.stringify({ messages: [], hasMore: false }), { status: 200 }))
            .mockResolvedValueOnce(new Response(JSON.stringify({ success: true, content: 'aGVsbG8=' }), { status: 200 }))
        const api = new ApiClient('test-token')
        await api.getNativeRoomSession('room /?', 'member #1')
        await api.getNativeRoomMessages('room /?', 'member #1', { limit: 25, beforeAt: 100, beforeSeq: 2 })
        await api.readNativeRoomFile('room /?', 'member #1', 'docs/guide.md')
        expect(fetchMock.mock.calls.map(call => call[0])).toEqual([
            '/api/rooms/room%20%2F%3F/native/agents/member%20%231/session',
            '/api/rooms/room%20%2F%3F/native/agents/member%20%231/messages?order=created-v1&beforeAt=100&beforeSeq=2&limit=25',
            '/api/rooms/room%20%2F%3F/native/agents/member%20%231/file?path=docs%2Fguide.md'
        ])
    })

    it('writes native settings only through an exact Room/member/session/epoch scope',async()=>{
        fetchMock.mockResolvedValue(new Response('{}',{status:200}))
        const base=new ApiClient('test-token'),scoped=base.forRoomAgent('room /?','member #1','session-1',7)
        await expect(base.configureRoomAgent('session-1',{model:null})).rejects.toThrow('exact Room agent')
        await expect(scoped.configureRoomAgent('session-2',{permissionMode:'yolo'})).rejects.toThrow('exact Room agent')
        expect(fetchMock).not.toHaveBeenCalled()
        await scoped.configureRoomAgent('session-1',{model:null,permissionMode:'safe-yolo'})
        expect(fetchMock.mock.calls[0][0]).toBe('/api/rooms/room%20%2F%3F/native/agents/member%20%231/config')
        expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({expectedControlEpoch:7,model:null,permissionMode:'safe-yolo'})
    })

    it('rejects unbound and mismatched conversation reads before any network access', async () => {
        const api = new ApiClient('test-token')
        await expect(api.getSession('session-1')).rejects.toThrow('exact Room agent')
        const scoped = api.forRoomAgent('room-1','member-1','session-1',3)
        await expect(scoped.getMessages('session-2', {})).rejects.toThrow('exact Room agent')
        await expect(scoped.getGeneratedImageBlob('session-2','image-1')).rejects.toThrow('exact Room agent')
        await expect(api.getQueuedState('session-1', ['local-1'])).rejects.toThrow('exact Room agent')
        await expect(scoped.getQueuedState('session-2', ['local-1'])).rejects.toThrow('exact Room agent')
        expect(fetchMock).not.toHaveBeenCalled()
    })

    it('binds reusable chat reads and native input to one member and control epoch', async () => {
        fetchMock.mockImplementation(() => Promise.resolve(new Response('{}', { status:200 })))
        const api = new ApiClient('test-token').forRoomAgent('room /?','member #1','session-1',7)
        await api.getSession('session-1')
        await api.getMessages('session-1', { limit:25 })
        await api.getQueuedState('session-1', ['local-1', 'local-2'])
        await api.getGeneratedImageBlob('session-1','image #1')
        await api.sendMessage('session-1','hello','command-id')
        expect(fetchMock.mock.calls.map(call => call[0])).toEqual([
            '/api/rooms/room%20%2F%3F/native/agents/member%20%231/session',
            '/api/rooms/room%20%2F%3F/native/agents/member%20%231/messages?order=created-v1&limit=25',
            '/api/rooms/room%20%2F%3F/native/agents/member%20%231/messages/queued-state',
            '/api/rooms/room%20%2F%3F/native/agents/member%20%231/generated-images/image%20%231',
            '/api/rooms/room%20%2F%3F/native/agents/member%20%231/input'
        ])
        expect(fetchMock.mock.calls[2][1].method).toBe('POST')
        expect(JSON.parse(fetchMock.mock.calls[2][1].body)).toEqual({localIds:['local-1','local-2']})
        expect(JSON.parse(fetchMock.mock.calls[4][1].body)).toEqual({commandId:'command-id',text:'hello',expectedControlEpoch:7})
        await expect(api.uploadFile('session-1','image','data','image/png')).rejects.toThrow('Room member controls')
        await expect(api.sendMessage('session-1','hello','command-id',[],null,'steer')).rejects.toThrow('Room messages')
        expect(fetchMock).toHaveBeenCalledTimes(5)
    })

    it('prefers the stable `code` field over the human-readable `error` message in ApiError.code', async () => {
        // The shared request helper must preserve stable error codes for live Room chat actions.
        fetchMock.mockResolvedValueOnce(
            new Response(
                JSON.stringify({ error: 'No machine online', code: 'no_machine_online' }),
                { status: 503, statusText: 'Service Unavailable' }
            )
        )

        const api = new ApiClient('test-token')
        try {
            await api.nativeRoom('room-1', '/agents/member-1/input', { commandId: 'command-1', text: 'hello' })
            expect.unreachable('expected nativeRoom to throw')
        } catch (error) {
            expect(error).toBeInstanceOf(ApiError)
            const apiError = error as ApiError
            expect(apiError.status).toBe(503)
            // The stable taxonomy must survive into ApiError.code so callers can
            // branch on `no_machine_online` rather than parsing the message text.
            expect(apiError.code).toBe('no_machine_online')
            expect(apiError.body).toContain('no_machine_online')
        }
    })

    it('falls back to `parsed.error` when `code` is absent (legacy route shape)', async () => {
        fetchMock.mockResolvedValueOnce(
            new Response(
                JSON.stringify({ error: 'something broke' }),
                { status: 500, statusText: 'Internal Server Error' }
            )
        )

        const api = new ApiClient('test-token')
        try {
            await api.nativeRoom('room-1', '/agents/member-1/input', { commandId: 'command-1', text: 'hello' })
            expect.unreachable('expected nativeRoom to throw')
        } catch (error) {
            expect(error).toBeInstanceOf(ApiError)
            expect((error as ApiError).code).toBe('something broke')
        }
    })

    it('preserves structured conflict codes for Room controls', async () => {
        fetchMock.mockResolvedValueOnce(
            new Response(
                JSON.stringify({
                    error: 'Native control boundary is uncertain',
                    code: 'ambiguous_native_boundary_fork_safe',
                    hydrateFailed: false
                }),
                { status: 409, statusText: 'Conflict' }
            )
        )

        const api = new ApiClient('test-token')
        await expect(api.nativeRoom('room-1', '/agents/member-1/input', { commandId: 'command-1', text: 'hello' })).rejects.toMatchObject({
            status: 409,
            code: 'ambiguous_native_boundary_fork_safe'
        })
    })

    it('passes the 422 missing-metadata body through unchanged so the UI can show the missing fields', async () => {
        fetchMock.mockResolvedValueOnce(
            new Response(
                JSON.stringify({ error: 'Missing native control metadata', missing: ['messageLocalId'] }),
                { status: 422, statusText: 'Unprocessable Entity' }
            )
        )

        const api = new ApiClient('test-token')
        try {
            await api.nativeRoom('room-1', '/agents/member-1/input', { commandId: 'command-1', text: 'hello' })
            expect.unreachable('expected nativeRoom to throw')
        } catch (error) {
            expect(error).toBeInstanceOf(ApiError)
            const apiError = error as ApiError
            expect(apiError.status).toBe(422)
            expect(apiError.body).toContain('messageLocalId')
        }
    })

    it('reads the Hub title suggestion capability', async () => {
        fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
            status: 'ok',
            protocolVersion: 1,
            capabilities: { titleSuggestion: true }
        }), { status: 200 }))

        const api = new ApiClient('test-token')
        await expect(api.getHealth()).resolves.toEqual({
            status: 'ok',
            protocolVersion: 1,
            capabilities: { titleSuggestion: true }
        })
        expect(fetchMock.mock.calls[0]?.[0]).toBe('/health')
    })

    it('asks the machine to re-probe agy only when the caller forces a refresh', async () => {
        fetchMock.mockImplementation(() => Promise.resolve(
            new Response(JSON.stringify({ success: true, availableModels: [] }), { status: 200 })
        ))

        const api = new ApiClient('test-token')
        await api.getMachineAgyModels('machine-1')
        await api.getMachineAgyModels('machine-1', { refresh: true })

        expect(fetchMock.mock.calls[0][0]).toContain('/api/machines/machine-1/agy-models')
        expect(fetchMock.mock.calls[0][0]).not.toContain('refresh')
        expect(fetchMock.mock.calls[1][0]).toContain('/api/machines/machine-1/agy-models?refresh=true')
    })

    it('requests usage buckets in the viewer IANA time zone', async () => {
        fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({}), { status: 200 }))

        const api = new ApiClient('test-token')
        await api.getUsageSummary('7d', 'America/New_York')

        expect(fetchMock.mock.calls[0]?.[0]).toBe(
            '/api/usage/summary?range=7d&timeZone=America%2FNew_York'
        )
    })

    it('lets fetch set the multipart boundary for transcription uploads', async () => {
        fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ text: 'hello' }), { status: 200 }))

        const api = new ApiClient('test-token')
        const file = new File(['audio'], 'speech.webm', { type: 'audio/webm' })
        await api.transcribeVoice({ file, provider: 'openai', mode: 'standard' })

        const [, init] = fetchMock.mock.calls[0] ?? []
        expect(init?.body).toBeInstanceOf(FormData)
        expect(new Headers(init?.headers).has('content-type')).toBe(false)
    })

    it('preserves an unavailable voice backend response', async () => {
        fetchMock.mockResolvedValueOnce(
            new Response(JSON.stringify({ backend: null, backends: [] }), { status: 200 })
        )

        const api = new ApiClient('test-token')
        await expect(api.fetchVoiceBackend()).resolves.toEqual({ backend: null, backends: [] })
        expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/voice/backend')
    })

    it('reads and updates masked transcription credentials', async () => {
        const status = {
            openai: { configured: true, source: 'settings', hint: '••••cret', editable: true },
            elevenlabs: { configured: false, source: 'none', hint: null, editable: true },
            deepgram: { configured: false, source: 'none', hint: null, editable: true },
            groq: { configured: false, source: 'none', hint: null, editable: true },
            openaiCompatible: {
                configured: false,
                source: 'none',
                baseUrl: null,
                model: null,
                baseUrlEditable: true,
                modelEditable: true,
                apiKey: { configured: false, source: 'none', hint: null, editable: true },
            },
            voiceBackends: {
                elevenlabs: { configured: false, source: 'none', hint: null, editable: true },
                geminiLive: { configured: false, source: 'none', hint: null, editable: true },
                qwenRealtime: { configured: false, source: 'none', hint: null, editable: true },
            },
        }
        fetchMock
            .mockResolvedValueOnce(new Response(JSON.stringify(status), { status: 200 }))
            .mockResolvedValueOnce(new Response(JSON.stringify(status), { status: 200 }))

        const api = new ApiClient('test-token')
        await expect(api.fetchTranscriptionCredentials()).resolves.toEqual(status)
        expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/voice/transcription/credentials')

        await expect(api.updateTranscriptionCredentials({ openai: 'sk-test' })).resolves.toEqual(status)
        const [, init] = fetchMock.mock.calls[1] ?? []
        expect(fetchMock.mock.calls[1]?.[0]).toBe('/api/voice/transcription/credentials')
        expect(init?.method).toBe('PUT')
        expect(init?.body).toBe(JSON.stringify({ openai: 'sk-test' }))
    })
})

describe('ApiClient Room-bound model discovery', () => {
    let originalFetch: typeof globalThis.fetch
    let fetchMock: ReturnType<typeof vi.fn>

    beforeEach(() => {
        originalFetch = globalThis.fetch
        fetchMock = vi.fn()
        globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch
    })

    afterEach(() => {
        globalThis.fetch = originalFetch
    })

    it('requests the selected Room member instead of a standalone Session endpoint', async () => {
        const catalog = {
            success: true,
            availableModels: [
                { modelId: 'GLM-5.3-flash', name: 'thehive / GLM-5.3-flash', provider: 'thehive' }
            ],
            currentModelId: 'GLM-5.3-flash'
        }
        fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(catalog), { status: 200 }))

        const api = new ApiClient('test-token').forRoomAgent('room-1','member-1','session/1',2)
        await expect(api.getSessionKimiModels('session/1')).resolves.toEqual(catalog)
        expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/rooms/room-1/native/agents/member-1/kimi-models')
    })
})
