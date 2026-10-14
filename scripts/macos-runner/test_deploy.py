"""Private DB and mocked service-boundary tests; no live service commands."""
import copy
from contextlib import closing
import json
import os
from pathlib import Path
import plistlib
import sqlite3
import subprocess
import tempfile
import time
import unittest
from unittest.mock import patch

import deploy
import package


class DeploymentTests(unittest.TestCase):
    def test_live_upgrade_has_backups_before_first_service_write(self):
        app = self.root / 'Agent Room Runner.app'; app.mkdir()
        (app / 'retained').write_bytes(b'exact-signed-old-bundle')
        self.plist.write_bytes(plistlib.dumps({'Label':deploy.LABEL,'AbandonProcessGroup':True,
            'ProgramArguments':[str(app / 'Contents/MacOS/AgentRoomRunner'),'--run']}))
        prior = {**self.manifest, 'requirement':'private requirement'}
        access = self.root / 'access.json'
        deploy.write(access, {'ok':True,'launcherSha256':'launcher','path':str(Path.home() / 'External/Outputs'),'checkedAt':time.time()})
        journal = self.root / 'live'; calls = []
        def command(*args):
            calls.append(args)
            if 'bootout' in args:
                self.assertEqual(len(deploy.read(journal / 'ready.json')['backups']),3)
                self.assertEqual((journal / 'previous.app/retained').read_bytes(),b'exact-signed-old-bundle')
                self.assertEqual(self.plist.read_bytes(),(journal / 'before.plist').read_bytes())
            return subprocess.CompletedProcess(args,0,stdout=b'')
        with patch.object(deploy,'APP',app), patch.object(deploy,'runner_executable',return_value=app / 'Contents/Helpers/hapi'), \
                patch.object(package,'run',side_effect=command), patch.object(deploy,'wait_runner_exit'), \
                patch.object(deploy,'upgrade') as upgraded, patch.object(deploy,'probe') as probed, \
                patch.object(deploy,'wait_runner_active',return_value={**self.before,'runnerPid':10}):
            deploy.live_upgrade(app, self.manifest, prior, journal, self.monitor, access)
        upgraded.assert_called_once(); probed.assert_called_once()
        self.assertEqual(deploy.read(journal / 'active.json')['agents'],self.before['agents'])
        self.assertEqual([call[1] for call in calls if call[0]=='/bin/launchctl'],['bootout','bootstrap'])

    def test_live_upgrade_without_fresh_access_proof_never_stops_runner(self):
        app=self.root / 'Agent Room Runner.app'; app.mkdir()
        self.plist.write_bytes(plistlib.dumps({'Label':deploy.LABEL,'AbandonProcessGroup':True,
            'ProgramArguments':[str(app / 'Contents/MacOS/AgentRoomRunner'),'--run']}))
        receipt=self.root / 'bad-access.json'; deploy.write(receipt,{'ok':False})
        with patch.object(deploy,'APP',app), patch.object(package,'run') as run:
            with self.assertRaisesRegex(ValueError,'Fresh independent'):
                deploy.live_upgrade(app,self.manifest,{**self.manifest,'requirement':'private'},self.root / 'live',self.monitor,receipt)
        self.assertFalse(any('bootout' in call.args for call in run.call_args_list))

    def test_live_recovery_restores_exact_bundle_without_restoring_database(self):
        app=self.root / 'Agent Room Runner.app'; app.mkdir(); (app / 'code').write_bytes(b'new')
        journal=self.root / 'live'; journal.mkdir()
        previous=journal / 'previous.app'; previous.mkdir(); (previous / 'code').write_bytes(b'exact old signed bytes')
        deploy.write(journal / 'before.json',self.before)
        deploy.write(journal / 'previous-build.json',self.manifest)
        deploy.write(journal / 'next-build.json',self.manifest)
        (journal / 'before.plist').write_bytes(self.plist.read_bytes())
        with closing(sqlite3.connect(self.monitor)) as db:
            db.execute('insert into retained values(2,"post upgrade write")');db.commit()
        with patch.object(deploy,'APP',app), patch.object(deploy.subprocess,'run',return_value=subprocess.CompletedProcess([],1)), \
                patch.object(package,'run',return_value=subprocess.CompletedProcess([],0,stdout=b'')), \
                patch.object(deploy,'wait_runner_active',return_value=self.before):
            deploy.restore_live_upgrade(journal)
        self.assertEqual((app / 'code').read_bytes(),b'exact old signed bytes')
        self.assertEqual((journal / 'failed.app/code').read_bytes(),b'new')
        with closing(sqlite3.connect(self.monitor)) as db:
            self.assertEqual(db.execute('select value from retained where id=2').fetchone(),('post upgrade write',))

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
        for name in ['source_gate', 'app_gate', 'assert_no_inflight_native_launches']:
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
