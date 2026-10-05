import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, copyFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';

test('a missing child manifest fails before spawning a compiler or package script', () => {
    const root = mkdtempSync(join(tmpdir(), 'agent-room-no-recursion-'));
    try {
        mkdirSync(join(root, 'scripts'));
        copyFileSync(new URL('./project.mjs', import.meta.url), join(root, 'scripts', 'project.mjs'));
        mkdirSync(join(root, 'hub'));
        writeFileSync(join(root, 'hub', 'tsconfig.json'), '{}');
        writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts: { typecheck: 'THIS MUST NEVER RUN' } }));
        const result = spawnSync(process.execPath, [join(root, 'scripts', 'project.mjs'), 'typecheck', 'hub'], { timeout: 2000, encoding: 'utf8' });
        assert.equal(result.status, 1);
        assert.match(result.stderr, /Missing required file:.*hub\/package.json/);
        assert.equal(result.stdout, '');
    } finally { rmSync(root, { recursive: true, force: true }); }
});

test('unknown targets and implicit full-suite tests are refused', () => {
    for (const args of [['typecheck', 'relay'], ['test', 'cli'], ['build', 'unknown']]) {
        const result = spawnSync(process.execPath, [new URL('./project.mjs', import.meta.url).pathname, ...args], { timeout: 2000, encoding: 'utf8' });
        assert.equal(result.status, 1);
        assert.equal(result.stdout, '');
    }
});
