#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

// A separate child runtime is required: the Bun executable cannot embed Pi's CLI/resources.
const version = '1.4.0'
const destination = process.argv[2] ? resolve(process.argv[2])
    : join(homedir(), 'Library/Application Support/AgentRoom/runtimes/pi', version)
mkdirSync(destination, { recursive: true, mode: 0o700 })
execFileSync('npm', ['install', '--prefix', destination, '--no-audit', '--no-fund', '--save-exact', `@earendil-works/pi-coding-agent@${version}`], { stdio: 'inherit' })
const installed = JSON.parse(readFileSync(join(destination, 'node_modules/@earendil-works/pi-coding-agent/package.json'), 'utf8'))
if (installed.version !== version) throw new Error('Pi runtime version differs from the verified version')
execFileSync(join(destination, 'node_modules/.bin/pi'), ['--version'], { stdio: 'inherit' })
console.log(`Pi runtime installed at ${destination}`)
