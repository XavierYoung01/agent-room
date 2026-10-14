"""Private serial macOS fixtures; no production Runner, provider, Hub or TCC changes."""
import json
import os
import plistlib
from pathlib import Path
import shutil
import signal
import subprocess
import tempfile
import time
import unittest
import uuid
from unittest.mock import patch

import package
import deploy


class RunnerPackageTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        os.umask(0o077)
        cls.directory = tempfile.TemporaryDirectory(prefix='agentroom-runner-test-')
        cls.root = Path(cls.directory.name)
        cls.signing = Path(os.environ['RUNNER_SIGNING_DIR'])
        cls.hapi = cls.root / 'hapi'
        source = cls.root / 'fake.c'
        source.write_text(r'''
#include <stdio.h>
#include <stdlib.h>
#include <signal.h>
#include <unistd.h>
static void stop(int sig) { (void)sig; _exit(0); }
int main(int argc, char **argv) {
  for(int i=1;i<argc;i++) printf("arg:%s\n",argv[i]);
  printf("supervised:%s\nhandoff:%s\n",getenv("HAPI_RUNNER_SUPERVISED"),getenv("HAPI_DISABLE_VERSION_HANDOFF"));
  if(!getenv("FIXTURE_WAIT")) return 17;
  pid_t p=fork();
  if(p==0) { setsid(); close(1); close(2); execl("/bin/sleep","sleep","60",NULL); return 1; }
  signal(SIGTERM,stop);
  printf("neighbor:%d\n",p);fflush(stdout);
  while(1) pause();
}
''')
        package.run('xcrun', 'clang', '-Wall', '-Werror', source, '-o', cls.hapi)
        cls.first = cls.root / 'v1/Agent Room Runner.app'
        cls.second = cls.root / 'v2/Agent Room Runner.app'
        cls.meta = package.build(cls.signing, cls.hapi, package.digest(cls.hapi), cls.first, '1.0.0')
        package.build(cls.signing, cls.hapi, package.digest(cls.hapi), cls.second, '1.0.1')
        cls.exe = cls.first / 'Contents/MacOS/AgentRoomRunner'

    @classmethod
    def tearDownClass(cls):
        cls.directory.cleanup()

    def test_01_updates_satisfy_previous_identity(self):
        req = '=' + self.meta['requirement']
        for app in [self.first, self.second]:
            package.run('codesign', '--verify', '--deep', '--strict', '-R', req, app)
        self.assertNotEqual(package.digest(self.exe), package.digest(self.second / 'Contents/MacOS/AgentRoomRunner'))
        a = package.run('codesign', '-d', '-r-', self.first).stdout.decode().split('designated => ')[1]
        b = package.run('codesign', '-d', '-r-', self.second).stdout.decode().split('designated => ')[1]
        self.assertEqual(a, b)

    def test_02_wrong_certificate_rejected(self):
        with self.assertRaises(subprocess.CalledProcessError):
            package.run('codesign', '--verify', '-R', '=' + package.requirement('0' * 40), self.first)

    def test_03_tampered_nested_binary_rejected(self):
        copy = self.root / 'tampered.app'
        shutil.copytree(self.first, copy)
        with (copy / 'Contents/Helpers/hapi').open('ab') as f:
            f.write(b'tampering')
        with self.assertRaises(subprocess.CalledProcessError):
            package.run('codesign', '--verify', '--deep', '--strict', copy)

    def test_04_source_pin_and_existing_output_rejected(self):
        with self.assertRaises(ValueError):
            package.build(self.signing, self.hapi, '0' * 64, self.root / 'bad.app', '1')
        with self.assertRaises(ValueError):
            package.build(self.signing, self.hapi, package.digest(self.hapi), self.first, '1')
        with self.assertRaises(FileExistsError):
            package.provision(self.signing, self.root / 'must-not-rekey')

    def test_05_argument_environment_and_exit_forwarding(self):
        r = subprocess.run([self.exe, '--run', '--workspace-root', '/tmp/work folder'], capture_output=True, text=True)
        self.assertEqual(r.returncode, 17, r.stderr)
        self.assertIn('arg:runner\narg:start-sync\narg:--workspace-root\narg:/tmp/work folder', r.stdout)
        self.assertIn('supervised:1\nhandoff:1', r.stdout)

    def test_06_bad_arguments_do_not_start_runner(self):
        for args in [['--run', 'start'], ['--run', '--workspace-root', 'relative'], ['--run', '--workspace-root']]:
            r = subprocess.run([self.exe, *args], capture_output=True)
            self.assertEqual(r.returncode, 64)
            self.assertNotIn(b'arg:', r.stdout)

    def test_07_probe_success_and_missing_path(self):
        for path, code in [(self.root, 0), (self.root / 'missing', 77)]:
            r = subprocess.run([self.exe, '--probe', path], capture_output=True, text=True, timeout=15)
            self.assertEqual(r.returncode, code, r.stderr)
            self.assertEqual(json.loads(r.stdout)['ok'], code == 0)

    def test_08_signal_does_not_kill_detached_agent_fixture(self):
        p = subprocess.Popen([self.exe, '--run'], env={**os.environ, 'FIXTURE_WAIT': '1'}, stdout=subprocess.PIPE, text=True)
        neighbor = None
        try:
            while True:
                line = p.stdout.readline()
                self.assertTrue(line, 'fixture quit without publishing its child')
                if line.startswith('neighbor:'):
                    neighbor = int(line.split(':')[1]); break
            p.terminate()
            self.assertEqual(p.wait(timeout=5), 0)
            os.kill(neighbor, 0)
        finally:
            if p.poll() is None: p.kill(); p.wait()
            if neighbor: os.kill(neighbor, signal.SIGTERM)
            p.stdout.close()

    def test_09_probe_timeout_is_bounded(self):
        app = self.root / 'blocked/Agent Room Runner.app'
        shutil.copytree(self.first, app)
        # Delay only the child probe call. Interposing libc opendir also changes
        # Foundation's bundle discovery and would test a different failure.
        blocked_source = self.root / 'blocked.m'
        source = (package.HERE / 'main.m').read_text()
        self.assertEqual(source.count('DIR *directory = opendir(path);'), 1)
        blocked_source.write_text(source.replace('DIR *directory = opendir(path);',
                                                'sleep(30); DIR *directory = opendir(path);'))
        exe = app / 'Contents/MacOS/AgentRoomRunner'
        package.run('xcrun', 'clang', '-fobjc-arc', '-framework', 'Cocoa', blocked_source, '-o', exe)
        start = time.monotonic()
        r = subprocess.run([exe, '--probe', '/agentroom-timeout-fixture'], capture_output=True, text=True, timeout=15)
        self.assertEqual(r.returncode, 75, r.stderr)
        self.assertEqual(json.loads(r.stdout)['reason'], 'access-check-timed-out')
        self.assertLess(time.monotonic() - start, 13)

    def test_10_launchd_shutdown_preserves_agent_fixture(self):
        label = 'win.yjwspace.agentroom.fixture.' + uuid.uuid4().hex
        config = self.root / 'launchd.plist'
        output = self.root / 'launchd.stdout'
        error = self.root / 'launchd.stderr'
        config.write_bytes(plistlib.dumps({'Label': label, 'ProgramArguments': [str(self.exe), '--run'],
            'AssociatedBundleIdentifiers': [package.BUNDLE_ID], 'RunAtLoad': True, 'AbandonProcessGroup': True,
            'EnvironmentVariables': {'FIXTURE_WAIT': '1'}, 'StandardOutPath': str(output), 'StandardErrorPath': str(error)}))
        domain = f'gui/{os.getuid()}'
        neighbor = None
        loaded = False
        try:
            package.run('/bin/launchctl', 'bootstrap', domain, config)
            loaded = True
            deadline = time.monotonic() + 5
            while time.monotonic() < deadline:
                lines = output.read_text().splitlines() if output.exists() else []
                found = [int(line.split(':')[1]) for line in lines if line.startswith('neighbor:')]
                if found: neighbor = found[0]; break
                time.sleep(.1)
            self.assertIsNotNone(neighbor, 'private Runner did not start')
            package.run('/bin/launchctl', 'bootout', domain + '/' + label)
            loaded = False
            os.kill(neighbor, 0)
        finally:
            if loaded: package.run('/bin/launchctl', 'bootout', domain + '/' + label)
            if neighbor: os.kill(neighbor, signal.SIGTERM)

    def test_11_inactive_upgrade_keeps_exact_signed_previous_app(self):
        installed = self.root / 'installed/Agent Room Runner.app'
        shutil.copytree(self.first, installed)
        new = {**self.meta, 'launcherSha256': package.digest(self.second / 'Contents/MacOS/AgentRoomRunner'),
               'signedHapiSha256': package.digest(self.second / 'Contents/Helpers/hapi')}
        actual_run = package.run
        def isolated_run(*args, **kwargs):
            if str(args[0]).endswith('/lsregister'):
                return subprocess.CompletedProcess(args, 0, b'', b'')
            return actual_run(*args, **kwargs)
        journal = self.root / 'upgrade'
        with patch.object(deploy, 'APP', installed), patch.object(deploy, 'source_gate'), patch.object(package, 'run', side_effect=isolated_run):
            deploy.upgrade(self.second, new, self.meta, journal)
        deploy.app_gate(installed, new)
        deploy.app_gate(journal / 'previous.app', self.meta)
        self.assertEqual(package.digest(journal / 'previous.app/Contents/MacOS/AgentRoomRunner'), self.meta['launcherSha256'])


if __name__ == '__main__':
    unittest.main(verbosity=2)
