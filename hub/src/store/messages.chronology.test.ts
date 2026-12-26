import { describe, expect, it } from 'bun:test'
import { Store } from './index'
import { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

describe('immutable conversation chronology', () => {
    it('pages before and after by creation even when a prompt is confirmed after its reply', () => {
        const store = new Store(':memory:')
        try {
            const session = store.sessions.getOrCreateSession('chronology', { path: '/tmp' }, null, 'default')
            const prompt = store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'prompt' } }, 'prompt', null, 100)
            const reply = store.messages.addMessage(session.id, { role: 'agent', content: { type: 'text', text: 'reply' } }, undefined, null, 200)
            store.messages.markMessagesInvoked(session.id, ['prompt'], 10_000)
            const head = store.messages.getNewestMessagePosition(session.id)!
            expect(head).toEqual({ at: 200, seq: reply.seq })
            expect(store.messages.getMessagesByPosition(session.id, 1).map(m => m.id)).toEqual([reply.id])
            expect(store.messages.getMessagesByPosition(session.id, 1, head).map(m => m.id)).toEqual([prompt.id])
            expect(store.messages.getMessagesAfterPosition(session.id, 10, { at: 100, seq: prompt.seq }, head).map(m => m.id)).toEqual([reply.id])
            expect(store.messages.getMessagesByPosition(session.id, 10)[0].invokedAt).toBe(10_000)
        } finally { store.close() }
    })

    it('rewinds the visible suffix without retaining replies before a delayed ACK', () => {
        const store = new Store(':memory:')
        try {
            const session = store.sessions.getOrCreateSession('rewind-chronology', { path: '/tmp' }, null, 'default')
            const prefix = store.messages.addMessage(session.id, { text: 'prefix' }, undefined, null, 50)
            store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'prompt' } }, 'boundary', null, 100)
            store.messages.addMessage(session.id, { text: 'reply' }, undefined, null, 200)
            store.messages.markMessagesInvoked(session.id, ['boundary'], 10_000)
            expect(store.messages.truncateMessagesFromLocalId(session.id, 'boundary').deleted).toBe(2)
            expect(store.messages.getAllMessages(session.id).map(m => m.id)).toEqual([prefix.id])
        } finally { store.close() }
    })
})


it('adds the chronology index when reopening an existing v27 database without rewriting messages', () => {
    const dir = mkdtempSync(join(tmpdir(), 'room-chronology-index-'))
    const path = join(dir, 'hapi.db')
    try {
        const original = new Store(path)
        const session = original.sessions.getOrCreateSession('index', { path: '/tmp' }, null, 'default')
        const message = original.messages.addMessage(session.id, { text: 'keep' }, 'uncertain', null, 100)
        original.close()
        const db = new Database(path)
        db.exec('DROP INDEX idx_messages_session_chronology')
        expect(db.query('PRAGMA user_version').get()).toEqual({ user_version: 27 })
        db.close()
        const reopened = new Store(path)
        expect(reopened.messages.getMessagesByPosition(session.id, 1)[0]).toEqual(message)
        reopened.close()
        const checked = new Database(path, { readonly: true })
        expect(checked.query("SELECT name FROM sqlite_master WHERE name='idx_messages_session_chronology'").get()).toBeTruthy()
        expect(checked.query('PRAGMA user_version').get()).toEqual({ user_version: 27 })
        checked.close()
    } finally { rmSync(dir, { recursive: true, force: true }) }
})
