import contextlib
import importlib.util
import io
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

spec = importlib.util.spec_from_file_location('publication', Path(__file__).with_name('publish-snapshot.py'))
publication = importlib.util.module_from_spec(spec)
spec.loader.exec_module(publication)


class PublicationTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='publication-test-')
        self.root = Path(self.temp.name)
        self.previous = publication.ROOT
        publication.ROOT = self.root
        self.git('init', '-q')
        self.git('config', 'user.name', 'Publication fixture')
        self.git('config', 'user.email', 'fixture@example.invalid')

    def tearDown(self):
        publication.ROOT = self.previous
        self.temp.cleanup()

    def git(self, *args):
        return subprocess.check_output(['git', *args], cwd=self.root)

    def write(self, name, text):
        file = self.root / name
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text(text)

    def commit(self):
        self.git('add', '.')
        self.git('commit', '-qm', 'Local private development history')

    def publish(self):
        previous = sys.argv
        sys.argv = ['publication']
        output = io.StringIO()
        try:
            with contextlib.redirect_stdout(output):
                publication.main()
        finally:
            sys.argv = previous
        return json.loads(output.getvalue())

    def test_current_tree_only_and_incremental_idempotence(self):
        self.write('README.md', '# Source\n')
        self.write('ops/deploy.py', 'private operational fixture\n')
        self.write('docs/agent/tasks/completed/T-001/spec.md', 'private worklog\n')
        self.write('hub/src/web/embeddedAssets.generated.ts', 'generated assets\n')
        self.commit()
        original = self.git('rev-parse', 'HEAD')
        first = self.publish()
        self.assertEqual(first['exported'], 1)
        self.assertEqual(self.git('rev-list', '--count', first['publicationCommit']).strip(), b'1')
        self.assertEqual(self.git('rev-parse', 'HEAD'), original)
        self.assertEqual(self.publish()['publicationCommit'], first['publicationCommit'])
        self.write('README.md', '# Updated source\n')
        self.commit()
        second = self.publish()
        self.assertEqual(self.git('rev-list', '--count', second['publicationCommit']).strip(), b'2')
        self.assertEqual(self.git('ls-tree', '-r', '--name-only', second['publicationCommit']).strip(), b'README.md')

    def test_secret_blocks_branch_creation(self):
        self.write('README.md', 'credential = "' + 'ghp_' + 'aZ7q' * 10 + '"\n')
        self.commit()
        with self.assertRaisesRegex(RuntimeError, 'Secret scan rejected'):
            self.publish()
        result = subprocess.run(['git', 'show-ref', '--verify', publication.REF], cwd=self.root, capture_output=True)
        self.assertNotEqual(result.returncode, 0)

    def test_dirty_tree_and_unknown_parent_are_refused(self):
        self.write('README.md', '# Source\n')
        self.commit()
        self.write('README.md', '# Unreviewed\n')
        with self.assertRaisesRegex(RuntimeError, 'Commit reviewed'):
            self.publish()
        self.commit()
        self.git('update-ref', publication.REF, 'HEAD')
        with self.assertRaisesRegex(RuntimeError, 'unrelated history'):
            self.publish()


if __name__ == '__main__':
    unittest.main()
