#!/usr/bin/env python3
"""Prepare a scanned source-only Git branch; never deploy, create a repo or push."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parent.parent
REF = 'refs/heads/agent-room/github'
ALLOWED_ROOTS = {'cli', 'hub', 'web', 'shared', 'scripts', 'docs'}
ALLOWED_FILES = {'.gitignore', 'AGENTS.md', 'README.md', 'LICENSE', 'NOTICE',
                 'package.json', 'bun.lock', 'tsconfig.base.json'}


def git(*args, data=None, env=None):
    return subprocess.check_output(['git', *args], cwd=ROOT, input=data, env=env)


def included(name):
    path = Path(name)
    if path.is_absolute() or '..' in path.parts:
        raise RuntimeError('Unsafe Git path')
    if len(path.parts) == 1:
        return name in ALLOWED_FILES
    if path.parts[0] not in ALLOWED_ROOTS:
        return False
    if name == 'hub/src/web/embeddedAssets.generated.ts':
        return False
    if name.startswith('docs/'):
        return (name in {'docs/agent/GLOBAL.md', 'docs/agent/UI-SYSTEM.md',
                         'docs/agent/tasks/completed/INDEX.md'} or
                name.startswith('docs/agent/decisions/'))
    if any(part in {'node_modules', 'dist', 'dist-exe', 'data', 'state', 'evidence',
                    'backups', 'test-results', 'playwright-report', '__pycache__'} for part in path.parts):
        return False
    if path.name.startswith('.env') or path.suffix in {'.db', '.sqlite', '.log', '.pem', '.key', '.har'}:
        return False
    if path.name.endswith('.probe.ts'):
        return False
    return True


def content(name, raw):
    if name == 'docs/agent/GLOBAL.md':
        # Publish stable architecture, not machine-local operational evidence.
        text = raw.decode().split('## 当前状态')[0]
        text += ('## 发布说明\n这是过滤后的私有源码快照；生产身份、证据、原始任务日志与本地历史不上传。\n'
                 '架构决策和UI规范随源码保留；生产安装/迁移须另走部署门禁。\n')
        text = text.replace('/Users/xavier/Projects/agent-working-room', '<project-root>')
        return text.encode()
    return raw


def tracked_contents(records):
    # One Git reader avoids thousands of subprocesses when exporting the tree.
    with subprocess.Popen(['git', 'cat-file', '--batch'], cwd=ROOT,
                          stdin=subprocess.PIPE, stdout=subprocess.PIPE) as reader:
        try:
            for record in records:
                if not record:
                    continue
                metadata, filename = record.split(b'\t', 1)
                mode, kind, oid = metadata.decode().split()
                name = filename.decode()
                if not included(name):
                    yield mode, name, None
                    continue
                if kind != 'blob' or mode not in {'100644', '100755'}:
                    raise RuntimeError(f'Unsupported source entry: {name}')
                reader.stdin.write((oid + '\n').encode())
                reader.stdin.flush()
                header = reader.stdout.readline().decode().split()
                if len(header) != 3 or header[0] != oid or header[1] != 'blob':
                    raise RuntimeError('Unexpected Git object response')
                raw = reader.stdout.read(int(header[2]))
                if len(raw) != int(header[2]) or reader.stdout.read(1) != b'\n':
                    raise RuntimeError('Incomplete Git object response')
                yield mode, name, raw
        finally:
            reader.stdin.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--audit-only', action='store_true')
    args = parser.parse_args()
    if git('status', '--porcelain').strip():
        raise RuntimeError('Commit reviewed local changes before publication')
    source = git('rev-parse', 'HEAD').decode().strip()
    records = git('ls-tree', '-r', '-z', 'HEAD').split(b'\0')
    exported, omitted, fingerprints = [], [], {}
    with tempfile.TemporaryDirectory(prefix='agent-room-publication-') as temp:
        folder = Path(temp)
        for mode, name, source_bytes in tracked_contents(records):
            if source_bytes is None:
                omitted.append(name)
                continue
            raw = content(name, source_bytes)
            if b'\0' not in raw:
                for rule, pattern in {
                    'private-key': rb'-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----',
                    'github-token': rb'\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})',
                    'provider-key': rb'\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{28,}',
                    'aws-key': rb'\bAKIA[A-Z0-9]{16}\b',
                }.items():
                    if re.search(pattern, raw):
                        raise RuntimeError(f'Secret scan rejected snapshot: {name} ({rule})')
            if len(raw) >= 95 * 1024 * 1024:
                raise RuntimeError(f'GitHub file too large: {name}')
            target = folder / 'source' / name
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(raw)
            target.chmod(0o755 if mode == '100755' else 0o644)
            fingerprints[name] = hashlib.sha256(raw).hexdigest()
            exported.append((mode, name, target))
        report = folder / 'gitleaks.json'
        scan = subprocess.run(['gitleaks', 'dir', str(folder / 'source'), '--redact=100',
                               '--no-banner', '--report-format', 'json', '--report-path', str(report)],
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        if scan.returncode != 0:
            findings = json.loads(report.read_text()) if report.exists() else []
            safe = [{'path': item.get('File'), 'rule': item.get('RuleID'),
                     'line': item.get('StartLine')} for item in findings]
            raise RuntimeError(f'Secret scan rejected snapshot (exit {scan.returncode}): {json.dumps(safe)}')
        result = {'sourceCommit': source, 'exported': len(exported), 'omitted': len(omitted),
                  'scan': 'gitleaks passed', 'manifestSha256': hashlib.sha256(
                      json.dumps(fingerprints, sort_keys=True).encode()).hexdigest()}
        if not args.audit_only:
            env = {**os.environ, 'GIT_INDEX_FILE': str(folder / 'index')}
            git('read-tree', '--empty', env=env)
            rows = []
            for mode, name, target in exported:
                oid = git('hash-object', '-w', str(target)).decode().strip()
                rows.append(f'{mode} {oid}\t{name}\0'.encode())
            git('update-index', '-z', '--index-info', data=b''.join(rows), env=env)
            tree = git('write-tree', env=env).decode().strip()
            prior = subprocess.run(['git', 'rev-parse', '--verify', REF], cwd=ROOT,
                                   capture_output=True, text=True)
            parent = prior.stdout.strip() if prior.returncode == 0 else None
            if parent:
                # Never inherit an arbitrary local branch with private old history.
                for ancestor in git('rev-list', parent).decode().splitlines():
                    message = git('show', '-s', '--format=%B', ancestor).decode()
                    if not message.startswith('Publish Agent Room source snapshot\n'):
                        raise RuntimeError('Publication branch has unrelated history; refusing to inherit it')
                    for entry in git('ls-tree', '-r', '--name-only', ancestor).decode().splitlines():
                        if not included(entry):
                            raise RuntimeError('Publication branch contains excluded historical files')
            if parent and git('rev-parse', f'{parent}^{{tree}}').decode().strip() == tree:
                commit = parent
            else:
                command = ['commit-tree', tree]
                if parent:
                    command += ['-p', parent]
                commit = git(*command, data=f'Publish Agent Room source snapshot\n\nLocal source: {source}\n'.encode()).decode().strip()
                git('update-ref', REF, commit, parent or '0' * 40)
            result.update({'publicationCommit': commit, 'tree': tree, 'ref': REF})
        print(json.dumps(result, indent=2))


if __name__ == '__main__':
    main()
