import { describe, expect, it } from 'bun:test'
import { Store } from '../store'
import { SessionCache } from './sessionCache'
import type { EventPublisher } from './eventPublisher'

describe('observed turn identity', () => {
    it('keeps one start across heartbeats and queued grace, changes it only after idle', () => {
        const store = new Store(':memory:')
        try {
            const cache = new SessionCache(store, { emit() {} } as unknown as EventPublisher)
            const session = cache.getOrCreateSession('turn-session', { path:'/tmp',host:'local',flavor:'codex' }, null, 'default')
            const now = Date.now()-10_000
            cache.handleSessionAlive({ sid:session.id,time:now,thinking:true })
            expect(session.activeTurnStartedAt).toBe(now)
            cache.handleSessionAlive({ sid:session.id,time:now+1,thinking:true })
            expect(session.thinkingAt).toBe(now+1)
            expect(session.activeTurnStartedAt).toBe(now)
            cache.handleSessionAlive({ sid:session.id,time:now+2,thinking:false })
            expect(session.activeTurnStartedAt).toBeNull()
            cache.markMessageQueued(session.id,now+3)
            expect(session.activeTurnStartedAt).toBe(now+3)
            cache.handleSessionAlive({ sid:session.id,time:now+4,thinking:false })
            expect(session.activeTurnStartedAt).toBe(now+3)
            cache.handleSessionAlive({ sid:session.id,time:now+5,thinking:true })
            expect(session.activeTurnStartedAt).toBe(now+3)
            cache.handleSessionAlive({ sid:session.id,time:now+6,thinking:false })
            cache.handleSessionAlive({ sid:session.id,time:now+7,thinking:true })
            expect(session.activeTurnStartedAt).toBe(now+7)
        } finally { store.close() }
    })
})
