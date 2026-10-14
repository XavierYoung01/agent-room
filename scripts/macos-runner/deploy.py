#!/usr/bin/env python3
"""Pinned Runner-only installation and cutover. Never writes TCC or restores DBs."""
import argparse
import contextlib
import json
import os
from pathlib import Path
import plistlib
import shutil
import sqlite3
import subprocess
import time
import urllib.request
import uuid

import package

ROOT = Path.home() / 'Library/Application Support/AgentRoom'
APP = Path.home() / 'Applications/Agent Room Runner.app'
PLIST = Path.home() / 'Library/LaunchAgents/com.agentroom.native-runner.plist'
LABEL = 'com.agentroom.native-runner'
DOMAIN = f'gui/{os.getuid()}'


def write(path, value):
    package.private_write(path, json.dumps(value, indent=2).encode())


def read(path):
    return json.loads(path.read_text())


def source_gate(manifest):
    if package.digest(ROOT / 'current/hapi') != manifest['sourceHapiSha256']:
        raise ValueError('Current HAPI changed; rebuild/rebase the Runner package')


def app_gate(app, manifest):
    if app.is_symlink():
        raise ValueError('App must be a real installed bundle')
    for path in app.rglob('*'):
        if path.is_symlink() or path.stat().st_uid != os.getuid() or path.stat().st_mode & 0o022:
            raise ValueError(f'Unsafe app entry: {path}')
    package.run('codesign', '--verify', '--deep', '--strict', '-R', '=' + manifest['requirement'], app)
    for name, key in [('Contents/MacOS/AgentRoomRunner', 'launcherSha256'), ('Contents/Helpers/hapi', 'signedHapiSha256')]:
        if package.digest(app / name) != manifest[key]:
            raise ValueError(f'Installed binary pin mismatch: {name}')


def install(candidate, manifest, journal):
    source_gate(manifest)
    app_gate(candidate, manifest)
    if APP.exists() or APP.is_symlink():
        raise ValueError('App already exists; no implicit replacement of a granted identity')
    journal.mkdir(parents=True, mode=0o700, exist_ok=False)
    package.private_write(journal / 'runner.before.plist', PLIST.read_bytes())
    write(journal / 'build.json', manifest)
    APP.parent.mkdir(exist_ok=True)
    staging = APP.parent / ('.AgentRoomRunner-' + uuid.uuid4().hex + '.app')
    shutil.copytree(candidate, staging)
    app_gate(staging, manifest)
    if APP.exists() or APP.is_symlink():
        raise ValueError('Install destination appeared; stopping')
    staging.rename(APP)
    app_gate(APP, manifest)
    # Registers display name/icon; does not launch the app or grant permissions.
    package.run('/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister', '-f', APP)
    write(journal / 'installed.json', {'app': str(APP), 'at': time.time(), 'productionRunnerChanged': False})


def upgrade(candidate, manifest, previous_manifest, journal):
    """Grant-retention rehearsal before activation; refuses an in-use app."""
    source_gate(manifest)
    app_gate(APP, previous_manifest)
    app_gate(candidate, manifest)
    package.run('codesign', '--verify', '--deep', '--strict', '-R', '=' + previous_manifest['requirement'], candidate)
    processes = package.run('/bin/ps', '-axo', 'comm=').stdout.decode().splitlines()
    if any(line.strip().startswith(str(APP) + '/') for line in processes):
        raise ValueError('App is in use; no live Runner update in this command')
    journal.mkdir(mode=0o700, parents=True, exist_ok=False)
    write(journal / 'previous-build.json', previous_manifest)
    write(journal / 'next-build.json', manifest)
    # Retain the exact signed old app. Do not re-sign it to manufacture rollback.
    shutil.copytree(APP, journal / 'previous.app')
    app_gate(journal / 'previous.app', previous_manifest)
    staging = APP.parent / ('.AgentRoomRunner-' + uuid.uuid4().hex + '.app')
    old = APP.parent / ('.AgentRoomRunner-prior-' + uuid.uuid4().hex + '.app')
    shutil.copytree(candidate, staging)
    app_gate(staging, manifest)
    app_gate(APP, previous_manifest)
    APP.rename(old)
    try:
        staging.rename(APP)
        app_gate(APP, manifest)
    except BaseException:
        if not APP.exists(): old.rename(APP)
        raise
    # Original also remains in the journal until retention validation completes.
    shutil.rmtree(old)
    package.run('/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister', '-f', APP)
    write(journal / 'upgraded.json', {'at': time.time(), 'previousRequirementAccepted': True, 'osGrantRetention': 'requires-new-independent-probe'})


def wait_runner_exit(pid):
    deadline = time.monotonic() + 15
    while time.monotonic() < deadline:
        try: os.kill(pid, 0)
        except ProcessLookupError: return
        time.sleep(.1)
    raise ValueError('Runner has not exited; no force kill or bundle replacement')


def assert_no_inflight_native_launches():
    for path, query in [
        (ROOT / 'state/hapi.db', "SELECT count(*) FROM room_native_task_reservations WHERE state IN ('reserved','starting')"),
        (ROOT / 'state/hapi.db', "SELECT count(*) FROM room_native_member_operations WHERE state IN ('waiting','stopping')"),
        (ROOT / 'native-runner/room-native-launches/launches.db', "SELECT count(*) FROM room_launches WHERE state='starting'")]:
        if db_rows(path, query) != [(0,)]: raise ValueError('Native launch/stop is in flight; inspect before Runner upgrade')


def wait_runner_active(before, manifest):
    deadline = time.monotonic() + 30
    while time.monotonic() < deadline:
        try:
            after = snapshot()
            if after['runnerPid'] == before['runnerPid']:
                time.sleep(.2); continue
            state = read(ROOT / 'native-runner/runner.state.json')
            request = urllib.request.Request(f'http://127.0.0.1:{state["httpPort"]}/list', data=b'{}',
                headers={'Content-Type': 'application/json'})
            with urllib.request.urlopen(request, timeout=2) as response: json.load(response)
            same_identity(before, after)
            if runner_executable(after['runnerPid']) != APP / 'Contents/Helpers/hapi':
                raise ValueError('Runner executable is not the signed helper')
            app_gate(APP, manifest)
            return after
        except (FileNotFoundError, OSError, TimeoutError): pass
        time.sleep(.2)
    raise ValueError('Runner not healthy; preserve journal and inspect recovery')


def live_upgrade(candidate, manifest, previous_manifest, journal, monitor_db, access_receipt):
    """Exact same-identity upgrade; restart only Runner, never its detached Agents."""
    source_gate(manifest)
    app_gate(APP, previous_manifest)
    app_gate(candidate, manifest)
    package.run('codesign', '--verify', '--deep', '--strict', '-R', '=' + previous_manifest['requirement'], candidate)
    config = plistlib.loads(PLIST.read_bytes())
    if (config.get('Label') != LABEL or config.get('AbandonProcessGroup') is not True or
            config.get('ProgramArguments', [])[:2] != [str(APP / 'Contents/MacOS/AgentRoomRunner'), '--run']):
        raise ValueError('Runner is not the expected stable app service')
    receipt = read(access_receipt)
    required_path = str(Path.home() / 'External/Outputs')
    if (not receipt.get('ok') or receipt.get('launcherSha256') != previous_manifest['launcherSha256'] or
            receipt.get('path') != required_path or not 0 <= time.time() - receipt['checkedAt'] < 1800):
        raise ValueError('Fresh independent previous-app access receipt required')
    before = snapshot()
    assert_no_inflight_native_launches()
    if runner_executable(before['runnerPid']) != APP / 'Contents/Helpers/hapi':
        raise ValueError('Live Runner is not the exact installed app')
    journal.mkdir(mode=0o700, parents=True, exist_ok=False)
    package.private_write(journal / 'before.plist', PLIST.read_bytes())
    write(journal / 'before.json', before)
    write(journal / 'previous-build.json', previous_manifest)
    write(journal / 'next-build.json', manifest)
    # Verify exact signed recovery bytes before the first service write.
    shutil.copytree(APP, journal / 'previous.app')
    app_gate(journal / 'previous.app', previous_manifest)
    backups = journal / 'backups'; backups.mkdir(mode=0o700)
    hashes = {}
    for name, path in {'hapi': ROOT / 'state/hapi.db',
            'runner': ROOT / 'native-runner/room-native-launches/launches.db', 'monitor': monitor_db}.items():
        if not path.is_file() or path.is_symlink(): raise ValueError('Unsafe backup DB: ' + name)
        target = backups / (name + '.db')
        with contextlib.closing(sqlite3.connect(path)) as src, contextlib.closing(sqlite3.connect(target)) as dst:
            src.execute('PRAGMA query_only=ON'); src.backup(dst)
            if dst.execute('PRAGMA integrity_check').fetchall() != [('ok',)]: raise ValueError('Invalid backup: ' + name)
        target.chmod(0o600); hashes[name] = package.digest(target)
    write(journal / 'ready.json', {'backups': hashes, 'beforePlist': package.digest(PLIST), 'at': time.time()})
    same_identity(before, snapshot())
    assert_no_inflight_native_launches()
    source_gate(manifest); app_gate(APP, previous_manifest); app_gate(candidate, manifest)
    if package.digest(PLIST) != package.digest(journal / 'before.plist'): raise ValueError('Runner plist changed')
    package.private_write(journal / 'switch.started', b'Runner-only signed upgrade\n')
    package.run('/bin/launchctl', 'bootout', DOMAIN + '/' + LABEL)
    wait_runner_exit(before['runnerPid'])
    # upgrade also refuses any remaining process inside the app bundle.
    upgrade(candidate, manifest, previous_manifest, journal / 'bundle')
    probe(manifest, journal / 'access', Path(required_path))
    package.run('/bin/launchctl', 'bootstrap', DOMAIN, PLIST)
    after = wait_runner_active(before, manifest)
    write(journal / 'active.json', after)


def restore_live_upgrade(journal):
    before = read(journal / 'before.json')
    previous = read(journal / 'previous-build.json')
    next_build = read(journal / 'next-build.json')
    source_gate(next_build)
    app_gate(journal / 'previous.app', previous)
    app_gate(APP, next_build)
    if PLIST.read_bytes() != (journal / 'before.plist').read_bytes(): raise ValueError('Runner config changed')
    if (journal / 'active.json').exists(): same_identity(before, snapshot())
    present = subprocess.run(['/bin/launchctl', 'list', LABEL], capture_output=True).returncode == 0
    if present:
        current_pid = read(ROOT / 'native-runner/runner.state.json')['pid']
        package.run('/bin/launchctl', 'bootout', DOMAIN + '/' + LABEL)
        wait_runner_exit(current_pid)
    # Exact prior signed bundle, no database restoration or regenerated code.
    processes = package.run('/bin/ps', '-axo', 'comm=').stdout.decode().splitlines()
    if any(line.strip().startswith(str(APP) + '/') for line in processes): raise ValueError('App still in use')
    retained = journal / 'failed.app'
    if retained.exists(): raise ValueError('Recovery already attempted; inspect journal')
    APP.rename(retained)
    shutil.copytree(journal / 'previous.app', APP)
    app_gate(APP, previous)
    package.run('/bin/launchctl', 'bootstrap', DOMAIN, PLIST)
    write(journal / 'restored.json', wait_runner_active(before, previous))


def probe(manifest, journal, path):
    """Independent launchd job, not a child of an FDA-enabled developer terminal."""
    app_gate(APP, manifest)
    if not path.is_absolute():
        raise ValueError('Probe requires an absolute directory')
    journal.mkdir(mode=0o700, parents=True, exist_ok=False)
    label = 'win.yjwspace.agentroom.permission-check.' + uuid.uuid4().hex
    output, error = journal / 'stdout', journal / 'stderr'
    package.private_write(output, b'')
    package.private_write(error, b'')
    plist = {'Label': label, 'ProgramArguments': [str(APP / 'Contents/MacOS/AgentRoomRunner'), '--probe', str(path)],
             'AssociatedBundleIdentifiers': [package.BUNDLE_ID], 'RunAtLoad': True,
             'AbandonProcessGroup': True, 'StandardOutPath': str(output), 'StandardErrorPath': str(error)}
    config = journal / 'probe.plist'
    package.private_write(config, plistlib.dumps(plist))
    package.run('/bin/launchctl', 'bootstrap', DOMAIN, config)
    try:
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            if output.stat().st_size:
                result = json.loads(output.read_text())
                write(journal / 'result.json', {**result, 'path': str(path), 'checkedAt': time.time(),
                      'launcherSha256': manifest['launcherSha256']})
                if not result.get('ok'):
                    raise ValueError('System access not confirmed; authorize the app before Runner cutover')
                return result
            time.sleep(0.1)
        raise ValueError('No bounded access receipt; inspect probe stdout/stderr, do not cut over')
    finally:
        package.run('/bin/launchctl', 'bootout', DOMAIN + '/' + label)


def db_rows(path, query):
    if path.is_symlink() or not path.is_file():
        raise ValueError(f'Unsafe/missing DB: {path}')
    with contextlib.closing(sqlite3.connect(str(path))) as db:
        db.execute('PRAGMA query_only=ON')
        return db.execute(query).fetchall()


def snapshot():
    db = ROOT / 'state/hapi.db'
    state = read(ROOT / 'native-runner/runner.state.json')
    agents = {}
    for line in package.run('/bin/ps', '-axo', 'pid=,lstart=,comm=').stdout.decode().splitlines():
        parts = line.strip().split(None, 6)
        if len(parts) == 7 and Path(parts[6]).name.lower() in ('claude', 'codex'):
            agents[parts[0]] = parts[1:]
    services = {}
    for label in ['com.agentroom.hub', 'com.yjw.monitor-dashboard']:
        services[label] = package.run('/bin/launchctl', 'list', label).stdout.decode()
    return {'agents': agents, 'services': services,
            'members': db_rows(db, "SELECT room_id,id,execution_backend,session_id,control_epoch FROM room_members WHERE state!='removed' ORDER BY room_id,id"),
            'native': db_rows(db, 'SELECT member_id,provider,native_session_key,hapi_session_id FROM room_native_task_reservations ORDER BY member_id,command_id'),
            'runnerIdentity': {k: state.get(k) for k in ['startedWithMachineId', 'startedWithApiUrl', 'startedWithCliApiTokenHash', 'startedWithExtraHeadersHash']},
            'runnerPid': state['pid'], 'current': str((ROOT / 'current').resolve()),
            'schema': db_rows(db, 'SELECT version FROM room_schema_meta')}


def runner_executable(pid):
    output = package.run('/usr/sbin/lsof', '-a', '-p', str(pid), '-dtxt', '-Fn').stdout.decode()
    candidates = [Path(line[1:]) for line in output.splitlines() if line.startswith('n') and line.endswith('/hapi')]
    if len(candidates) != 1 or not candidates[0].is_file():
        raise ValueError('Cannot pin the actual running HAPI executable')
    return candidates[0]


def same_identity(before, after):
    for field in ['members', 'native', 'runnerIdentity', 'current', 'schema', 'services']:
        if json.dumps(before[field], sort_keys=True) != json.dumps(after[field], sort_keys=True):
            raise ValueError('Identity/service drift: ' + field)
    for pid, identity in before['agents'].items():
        if after['agents'].get(pid) != identity:
            raise ValueError('Existing Agent PID/start changed: ' + pid)


def prepare(manifest, journal, monitor_db):
    source_gate(manifest)
    app_gate(APP, manifest)
    old = plistlib.loads(PLIST.read_bytes())
    if old['Label'] != LABEL or old.get('AbandonProcessGroup') is not True:
        raise ValueError('Unexpected prior launchd lifecycle')
    if old['ProgramArguments'][1:3] != ['runner', 'start-sync']:
        raise ValueError('Prior Runner is not the expected direct start-sync service')
    journal.mkdir(mode=0o700, parents=True, exist_ok=False)
    package.private_write(journal / 'before.plist', PLIST.read_bytes())
    before = snapshot()
    write(journal / 'before.json', before)
    prior_binary = runner_executable(before['runnerPid'])
    rollback = dict(old)
    rollback['ProgramArguments'] = [str(prior_binary), *old['ProgramArguments'][1:]]
    package.private_write(journal / 'rollback.plist', plistlib.dumps(rollback))
    new = dict(old)
    new['ProgramArguments'] = [str(APP / 'Contents/MacOS/AgentRoomRunner'), '--run', *old['ProgramArguments'][3:]]
    new['AssociatedBundleIdentifiers'] = [package.BUNDLE_ID]
    # Keep original machine/token/home/current-wrapper configuration and logging.
    package.private_write(journal / 'after.plist', plistlib.dumps(new))
    backups = journal / 'backups'
    backups.mkdir(mode=0o700)
    sources = {'hapi': ROOT / 'state/hapi.db', 'runner': ROOT / 'native-runner/room-native-launches/launches.db', 'monitor': monitor_db}
    hashes = {}
    for name, path in sources.items():
        if not path.is_file() or path.is_symlink():
            raise ValueError(f'Missing/unsafe DB {name}')
        with contextlib.closing(sqlite3.connect(str(path))) as src, contextlib.closing(sqlite3.connect(str(backups / (name + '.db')))) as dst:
            src.execute('PRAGMA query_only=ON')
            src.backup(dst)
            if dst.execute('PRAGMA integrity_check').fetchall() != [('ok',)]:
                raise ValueError(f'Backup failed integrity check: {name}')
        hashes[name] = package.digest(backups / (name + '.db'))
    write(journal / 'ready.json', {'expires': time.time() + 1800, 'build': manifest,
          'beforePlist': package.digest(journal / 'before.plist'), 'afterPlist': package.digest(journal / 'after.plist'),
          'rollbackPlist': package.digest(journal / 'rollback.plist'), 'priorBinary': str(prior_binary),
          'priorBinarySha256': package.digest(prior_binary), 'requiredAccessPath': str(Path.home() / 'External/Outputs'), 'backups': hashes})


def activate(journal, access_receipt):
    ready = read(journal / 'ready.json')
    manifest = ready['build']
    source_gate(manifest)
    app_gate(APP, manifest)
    receipt = read(access_receipt)
    if (not receipt.get('ok') or receipt['launcherSha256'] != manifest['launcherSha256']
            or receipt.get('path') != ready['requiredAccessPath'] or not 0 <= time.time() - receipt['checkedAt'] < 1800):
        raise ValueError('Fresh independent access probe is required')
    if time.time() > ready['expires'] or package.digest(PLIST) != ready['beforePlist']:
        raise ValueError('Prior/backup expired or changed')
    if package.digest(journal / 'after.plist') != ready['afterPlist']:
        raise ValueError('Candidate service configuration changed')
    for name, expected in ready['backups'].items():
        if package.digest(journal / 'backups' / (name + '.db')) != expected:
            raise ValueError('Backup pin mismatch')
    before = read(journal / 'before.json')
    now = snapshot()
    same_identity(before, now)
    if before['runnerPid'] != now['runnerPid']:
        raise ValueError('Runner changed since preparation')
    package.private_write(journal / 'switch.started', b'Runner-only cutover\n')
    package.run('/bin/launchctl', 'bootout', DOMAIN + '/' + LABEL)
    # No Agent stop RPC, process-group signal, control takeover or input replay.
    deadline = time.monotonic() + 15
    while time.monotonic() < deadline:
        try: os.kill(before['runnerPid'], 0)
        except ProcessLookupError: break
        time.sleep(.1)
    else: raise ValueError('Old Runner has not exited; stop and inspect')
    temp = PLIST.with_name(PLIST.name + '.new-' + uuid.uuid4().hex)
    package.private_write(temp, (journal / 'after.plist').read_bytes())
    temp.replace(PLIST)
    package.run('/bin/launchctl', 'bootstrap', DOMAIN, PLIST)
    deadline = time.monotonic() + 30
    while time.monotonic() < deadline:
        state_file = ROOT / 'native-runner/runner.state.json'
        if state_file.exists():
            state = read(state_file)
            if state['pid'] != before['runnerPid']:
                request = urllib.request.Request(f'http://127.0.0.1:{state["httpPort"]}/list', data=b'{}', headers={'Content-Type': 'application/json'})
                try:
                    with urllib.request.urlopen(request, timeout=2) as response:
                        json.load(response)
                    after = snapshot()
                    same_identity(before, after)
                    text = package.run('/usr/sbin/lsof', '-a', '-p', str(state['pid']), '-dtxt', '-Fn').stdout.decode()
                    if str(APP / 'Contents/Helpers/hapi') not in text:
                        raise ValueError('New Runner is not the pinned app helper')
                    write(journal / 'active.json', after)
                    return
                except (OSError, TimeoutError): pass
        time.sleep(.5)
    raise ValueError('New Runner not healthy; preserve evidence and inspect rollback')


def rollback(journal):
    """Reinstate the exact running pre-cut binary, never an old database."""
    ready = read(journal / 'ready.json')
    source_gate(ready['build'])
    if not (journal / 'switch.started').exists():
        raise ValueError('No cutover to roll back')
    if package.digest(PLIST) not in [ready['beforePlist'], ready['afterPlist']]:
        raise ValueError('Service changed independently; inspect before rollback')
    if package.digest(journal / 'rollback.plist') != ready['rollbackPlist'] or package.digest(ready['priorBinary']) != ready['priorBinarySha256']:
        raise ValueError('Exact prior code/config unavailable; do not restore DBs')
    old_state = ROOT / 'native-runner/runner.state.json'
    running_pid = read(old_state)['pid'] if old_state.exists() else None
    exists = subprocess.run(['/bin/launchctl', 'list', LABEL], capture_output=True).returncode == 0
    if exists: package.run('/bin/launchctl', 'bootout', DOMAIN + '/' + LABEL)
    if running_pid:
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            try: os.kill(running_pid, 0)
            except ProcessLookupError: break
            time.sleep(.1)
        else: raise ValueError('Runner has not exited; no force kill or duplicate bootstrap')
    temp = PLIST.with_name(PLIST.name + '.rollback-' + uuid.uuid4().hex)
    package.private_write(temp, (journal / 'rollback.plist').read_bytes())
    temp.replace(PLIST)
    package.run('/bin/launchctl', 'bootstrap', DOMAIN, PLIST)
    deadline = time.monotonic() + 30
    while time.monotonic() < deadline:
        if old_state.exists():
            state = read(old_state)
            if state['pid'] != running_pid and runner_executable(state['pid']) == Path(ready['priorBinary']):
                after = snapshot()
                same_identity(read(journal / 'before.json'), after)
                write(journal / 'rollback.active.json', after)
                return
        time.sleep(.5)
    raise ValueError('Rollback health not proven; inspect, never restore DB backups')


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=['install', 'upgrade', 'live-upgrade', 'restore-live', 'probe', 'prepare', 'activate', 'rollback'])
    parser.add_argument('--manifest', type=Path)
    parser.add_argument('--journal', type=Path, required=True)
    parser.add_argument('--candidate', type=Path)
    parser.add_argument('--previous-manifest', type=Path)
    parser.add_argument('--path', type=Path)
    parser.add_argument('--monitor-db', type=Path)
    parser.add_argument('--access-receipt', type=Path)
    args = parser.parse_args()
    if args.action == 'activate': activate(args.journal, args.access_receipt)
    elif args.action == 'rollback': rollback(args.journal)
    elif args.action == 'restore-live': restore_live_upgrade(args.journal)
    else:
        manifest = read(args.manifest)
        if args.action == 'install': install(args.candidate, manifest, args.journal)
        elif args.action == 'upgrade': upgrade(args.candidate, manifest, read(args.previous_manifest), args.journal)
        elif args.action == 'live-upgrade': live_upgrade(args.candidate, manifest, read(args.previous_manifest), args.journal, args.monitor_db, args.access_receipt)
        elif args.action == 'probe': probe(manifest, args.journal, args.path)
        elif args.action == 'prepare': prepare(manifest, args.journal, args.monitor_db)
    print(json.dumps({'ok': True, 'action': args.action}))


if __name__ == '__main__':
    main()
