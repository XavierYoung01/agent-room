import { spawnSync } from 'node:child_process';
import { existsSync, copyFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const packages = ['cli', 'hub', 'web', 'shared'];
const [command, target = 'all', ...extra] = process.argv.slice(2);

function requireFile(path) {
    if (!existsSync(path)) throw new Error(`Missing required file: ${path}`);
}

function run(program, args, cwd = root) {
    const result = spawnSync(program, args, { cwd, stdio: 'inherit' });
    if (result.error) throw result.error;
    if (result.status !== 0) process.exit(result.status ?? 1);
}

function tool(name, args, cwd) {
    const script = join(root, 'node_modules', name);
    requireFile(script);
    run(process.execPath, [script, ...args], cwd);
}

function web() {
    requireFile(join(root, 'web', 'package.json'));
    tool('vite/bin/vite.js', ['build'], join(root, 'web'));
    copyFileSync(join(root, 'web', 'dist', 'index.html'), join(root, 'web', 'dist', '404.html'));
}

try {
    if (command === 'typecheck') {
        const selected = target === 'all' ? ['cli', 'hub', 'web'] : [target];
        if (selected.some((name) => !['cli', 'hub', 'web'].includes(name))) throw new Error('Unknown typecheck target');
        // Validate all inputs before launching any compiler. Never invoke a package script.
        for (const name of selected) {
            requireFile(join(root, name, 'package.json'));
            requireFile(join(root, name, 'tsconfig.json'));
        }
        for (const name of selected) {
            tool('typescript/bin/tsc', ['--noEmit', '-p', 'tsconfig.json',
                ...(name === 'web' ? ['--types', 'vite/client,node'] : [])], join(root, name));
        }
    } else if (command === 'build') {
        if (!['all', 'web', 'hub', 'exe'].includes(target)) throw new Error('Unknown build target');
        for (const name of packages) requireFile(join(root, name, 'package.json'));
        if (['all', 'web', 'exe'].includes(target)) web();
        if (['all', 'exe'].includes(target)) {
            run('bun', [join(root, 'hub', 'scripts', 'generate-embedded-web-assets.ts')]);
            run('bun', [join(root, 'cli', 'scripts', 'build-executable.ts'), '--with-web-assets', ...extra]);
        } else if (target === 'hub') {
            run('bun', ['build', 'src/index.ts', '--outdir', 'dist', '--target', 'bun'], join(root, 'hub'));
        }
    } else if (command === 'test') {
        if (!packages.includes(target) || extra.length === 0) throw new Error('Use test <package> <explicit test files>; no implicit process-spawning suite');
        requireFile(join(root, target, 'package.json'));
        if (target === 'hub' || target === 'shared') run('bun', ['test', ...extra], join(root, target));
        else tool('vitest/vitest.mjs', ['run', ...extra], join(root, target));
    } else if (command === 'dev') {
        if (!['hub', 'web'].includes(target)) throw new Error('Use dev hub or dev web');
        requireFile(join(root, target, 'package.json'));
        if (target === 'hub') run('bun', ['--watch', 'src/index.ts'], join(root, target));
        else tool('vite/bin/vite.js', [], join(root, target));
    } else {
        throw new Error('Use typecheck [all|cli|hub|web], build [all|web|hub|exe], test <package> <files...>, or dev <hub|web>');
    }
} catch (error) {
    console.error(error.message);
    process.exit(1);
}
