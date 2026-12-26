import { afterEach, describe, expect, it, vi } from 'vitest'
import { writeFileSync, readFileSync, rmSync, statSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

const { dir } = vi.hoisted(() => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { mkdtempSync } = require('node:fs') as typeof import('node:fs')
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { tmpdir } = require('node:os') as typeof import('node:os')
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { join: pathJoin } = require('node:path') as typeof import('node:path')
    return { dir: mkdtempSync(pathJoin(tmpdir(), 'hapi-cli-settings-')) }
})

vi.mock('@/configuration', () => ({
    configuration: {
        happyHomeDir: dir,
        settingsFile: join(dir, 'settings.json'),
        privateKeyFile: join(dir, 'access.key'),
        runnerStateFile: join(dir, 'runner.state.json'),
        runnerLockFile: join(dir, 'runner.state.json.lock'),
        logsDir: join(dir, 'logs'),
    },
}))

import { redactRunnerState, updateSettings, writeRunnerState, type RunnerLocallyPersistedState } from './persistence'

describe('updateSettings', () => {
    afterEach(() => {
        try {
            rmSync(join(dir, 'settings.json'), { force: true })
            rmSync(join(dir, 'settings.json.lock'), { force: true })
        } catch {
            // ignore
        }
    })

    it('rejects corrupt settings.json and leaves the original bytes intact', async () => {
        const settingsFile = join(dir, 'settings.json')
        writeFileSync(settingsFile, '{not-json')

        await expect(
            updateSettings((current) => ({ ...current, apiUrl: 'http://should-not-write' }))
        ).rejects.toThrow()

        expect(readFileSync(settingsFile, 'utf8')).toBe('{not-json')
    })
})

describe('writeRunnerState', () => {
    const state: RunnerLocallyPersistedState = {
        pid: 1, httpPort: 2, httpAuthToken: 'secret-token', startTime: 'now', startedWithCliVersion: '0'
    }

    afterEach(() => rmSync(join(dir, 'runner.state.json'), { force: true }))

    it('replaces an older world-readable state file with a 0600 file', () => {
        const stateFile = join(dir, 'runner.state.json')
        writeFileSync(stateFile, '{}', { mode: 0o644 })
        writeRunnerState(state)
        expect(statSync(stateFile).mode & 0o777).toBe(0o600)
        expect(JSON.parse(readFileSync(stateFile, 'utf8')).httpAuthToken).toBe('secret-token')
        expect(readdirSync(dir).filter(name => name.endsWith('.tmp'))).toEqual([])
    })

    it('redacts the control token for display', () => {
        expect(redactRunnerState(state).httpAuthToken).toBe('[redacted]')
        expect(redactRunnerState({ ...state, httpAuthToken: undefined }).httpAuthToken).toBeUndefined()
    })
})
