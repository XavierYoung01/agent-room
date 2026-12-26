import { describe, expect, it } from 'bun:test'
import { roomToolDefinitions, roomToolRequest } from './roomToolCatalog'

describe('Room tool catalog: choosing model and effort (T-189)', () => {
    const tools = roomToolDefinitions(false)
    const schemaOf = (name: string) => tools.find(tool => tool.name === name)!.inputSchema as { properties: Record<string, unknown>; required?: string[]; additionalProperties?: boolean }

    it('publishes room_models as a read-only tool', () => {
        const models = tools.find(tool => tool.name === 'room_models')!
        expect(models.annotations.readOnlyHint).toBe(true)
        expect(Object.keys(schemaOf('room_models').properties)).toEqual(['provider', 'agent'])
        expect(schemaOf('room_models').additionalProperties).toBe(false)
        expect(schemaOf('room_models').required ?? []).toEqual([])
    })

    it('adds optional model and effort to room_create_agent without changing what is required', () => {
        const schema = schemaOf('room_create_agent')
        expect(Object.keys(schema.properties)).toEqual(expect.arrayContaining(['provider', 'workspace', 'objective', 'maxTokens', 'model', 'effort']))
        expect(schema.required).toEqual(['provider', 'workspace'])
        expect(schema.additionalProperties).toBe(false)
    })

    it('forwards model and effort to the Hub unchanged', () => {
        const args = { provider: 'claude', workspace: '/tmp/x', objective: 'o', model: 'opus', effort: 'max' }
        expect(roomToolRequest('room_create_agent', { ...args, retry: 'r1' })).toEqual({ path: '/room-tools/create-agent', method: 'POST', body: args })
    })

    it('refuses unknown arguments instead of silently dropping them', () => {
        const args = { provider: 'codex', workspace: '/tmp/x' }
        expect(() => roomToolRequest('room_create_agent', { ...args, reasoningEffort: 'high' })).toThrow()
        expect(() => roomToolRequest('room_create_agent', { ...args, model: '' })).toThrow()
        expect(() => roomToolRequest('room_models', { model: 'x' })).toThrow()
        expect(() => roomToolRequest('room_models', { provider: 'agy' })).toThrow()
    })

    it('turns room_models arguments into a read-only GET query', () => {
        expect(roomToolRequest('room_models', {})).toEqual({ path: '/room-tools/models', method: 'GET' })
        expect(roomToolRequest('room_models', { provider: 'codex' })).toEqual({ path: '/room-tools/models?provider=codex', method: 'GET' })
        expect(roomToolRequest('room_models', { agent: 'alex' })).toEqual({ path: '/room-tools/models?agent=alex', method: 'GET' })
    })

    it('changes the catalog revision input so running bridges refresh their definitions', () => {
        const names = tools.map(tool => tool.name)
        expect(names).toContain('room_models')
        expect(names.indexOf('room_models')).toBeGreaterThan(names.indexOf('room_create_agent'))
    })
})

describe('Room tool catalog: resuming a stopped Agent (T-190)', () => {
    const tools = roomToolDefinitions(false)
    const agent = tools.find(tool => tool.name === 'room_agent')!

    it('adds resume to room_agent without adding a tool name that running Managers do not have', () => {
        const action = (agent.inputSchema as { properties: { action: { enum: string[] } } }).properties.action.enum
        expect(action).toEqual(['archive', 'restore', 'resume', 'delete'])
        expect(tools.map(tool => tool.name).filter(name => name.includes('resume'))).toEqual([])
    })

    it('tells the Manager what resume does, when it is refused and how to repeat an uncertain call', () => {
        expect(agent.description).toContain('Resume starts the stopped native process')
        expect(agent.description).toContain('SAME commandId')
        expect(agent.description).toContain('restore it first')
    })

    it('forwards a resume to the Hub agent endpoint unchanged and refuses an unknown action', () => {
        const args = { agent: 'morgan', action: 'resume', commandId: '3f1c2a3e-5a7e-4a54-9b43-3c1d9a2f7b10' }
        expect(roomToolRequest('room_agent', args)).toEqual({ path: '/room-tools/agent', method: 'POST', body: args })
        expect(() => roomToolRequest('room_agent', { agent: 'morgan', action: 'start' })).toThrow()
    })
})
