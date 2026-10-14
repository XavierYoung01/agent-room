"""Private DB and mocked service-boundary tests; no live service commands."""
import copy
from contextlib import closing
import json
import os
from pathlib import Path
import plistlib
import sqlite3
import tempfile
import time
import unittest
from unittest.mock import patch

import deploy
import package


class DeploymentTests(unittest.TestCase):
    def setUp(self):
        os.umask(0o077)
        self.temp = tempfile.TemporaryDirectory(prefix='runner-deploy-test-')
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.plist = self.root / 'runner.plist'
        self.prior = self.root / 'v91/hapi'
        self.prior.parent.mkdir(); self.prior.write_bytes(b'exact-running-prior')
        self.manifest = {'sourceHapiSha256': 'source', 'launcherSha256': 'launcher'}
        self.before = {'agents': {'100': ['existing', 'process']}, 'services': {'hub': '1', 'monitor': '2'},
                       'members': [['room', 'member', 'session', 7]], 'native': [['native']],
                       'runnerIdentity': {'machine': 'existing'}, 'runnerPid': 9, 'current': 'v95', 'schema': [[14]]}
        self.plist.write_bytes(plistlib.dumps({'Label': deploy.LABEL, 'AbandonProcessGroup': True,
            'ProgramArguments': ['/current/hapi', 'runner', 'start-sync', '--workspace-root', '/'],
            'EnvironmentVariables': {'HAPI_HOME': 'existing-home', 'HAPI_CLI_EXECUTABLE': '/current/hapi'}}))
        self.monitor = self.root / 'monitor.db'
        for p in [self.root / 'state/hapi.db', self.root / 'native-runner/room-native-launches/launches.db', self.monitor]:
            p.parent.mkdir(parents=True, exist_ok=True)
            with closing(sqlite3.connect(p)) as db:
                db.execute('create table retained(id primary key, value)')
                db.execute('insert into retained values(1,"post-cut-data")')
                db.commit()
        for target, value in [('ROOT', self.root), ('PLIST', self.plist)]:
            p = patch.object(deploy, target, value); p.start(); self.addCleanup(p.stop)
        for name in ['source_gate', 'app_gate']:
            p = patch.object(deploy, name); p.start(); self.addCleanup(p.stop)
        for name, value in [('snapshot', self.before), ('runner_executable', self.prior)]:
            p = patch.object(deploy, name, return_value=value); p.start(); self.addCleanup(p.stop)
        self.journal = self.root / 'prepare-01'
        deploy.prepare(self.manifest, self.journal, self.monitor)

    def test_fresh_three_db_backup_and_exact_prior_recovery(self):
        ready = deploy.read(self.journal / 'ready.json')
        self.assertEqual(len(ready['backups']), 3)
        for name in ready['backups']:
            with closing(sqlite3.connect(self.journal / 'backups' / (name + '.db'))) as db:
                self.assertEqual(db.execute('select value from retained').fetchone(), ('post-cut-data',))
        before = plistlib.loads((self.journal / 'before.plist').read_bytes())
        after = plistlib.loads((self.journal / 'after.plist').read_bytes())
        rollback = plistlib.loads((self.journal / 'rollback.plist').read_bytes())
        self.assertEqual(after['EnvironmentVariables'], before['EnvironmentVariables'])
        self.assertEqual(rollback['ProgramArguments'][0], str(self.prior))
        self.assertEqual(after['AssociatedBundleIdentifiers'], [package.BUNDLE_ID])
        self.assertTrue(after['AbandonProcessGroup'])
        for p in self.journal.rglob('*'):
            if p.is_file(): self.assertEqual(p.stat().st_mode & 0o777, 0o600)

    def test_missing_failed_wrong_path_or_stale_access_never_stops_service(self):
        for changes in [{'ok': False}, {'path': '/tmp'}, {'launcherSha256': 'different'}, {'checkedAt': 0}]:
            receipt = {'ok': True, 'path': str(Path.home() / 'External/Outputs'), 'checkedAt': time.time(), 'launcherSha256': 'launcher', **changes}
            path = self.root / 'access.json'; path.write_text(json.dumps(receipt))
            with patch.object(package, 'run') as run:
                with self.assertRaises(ValueError): deploy.activate(self.journal, path)
                run.assert_not_called()
            self.assertFalse((self.journal / 'switch.started').exists())

    def test_expired_prepare_or_changed_backup_never_stops_service(self):
        receipt = {'ok': True, 'path': str(Path.home() / 'External/Outputs'), 'checkedAt': time.time(), 'launcherSha256': 'launcher'}
        access = self.root / 'access.json'; access.write_text(json.dumps(receipt))
        ready = deploy.read(self.journal / 'ready.json')
        for expired in [True, False]:
            altered = dict(ready)
            if expired: altered['expires'] = 0
            else: altered['backups'] = {**ready['backups'], 'hapi': 'wrong-hash'}
            (self.journal / 'ready.json').write_text(json.dumps(altered))
            with patch.object(package, 'run') as run:
                with self.assertRaises(ValueError): deploy.activate(self.journal, access)
                run.assert_not_called()

    def test_identity_and_agent_generation_changes_rejected(self):
        for key in ['members', 'native', 'runnerIdentity', 'current', 'schema', 'services', 'agents']:
            changed = copy.deepcopy(self.before)
            changed[key] = {} if key in ['agents', 'services', 'runnerIdentity'] else 'changed'
            with self.assertRaises(ValueError): deploy.same_identity(self.before, changed)

    def test_missing_prior_rollback_does_not_restore_or_stop_anything(self):
        (self.journal / 'switch.started').write_text('started')
        self.prior.write_bytes(b'wrong-prior')
        with patch.object(package, 'run') as run:
            with self.assertRaises(ValueError): deploy.rollback(self.journal)
            run.assert_not_called()
        self.assertEqual(plistlib.loads(self.plist.read_bytes())['ProgramArguments'][0], '/current/hapi')


if __name__ == '__main__':
    unittest.main(verbosity=2)
