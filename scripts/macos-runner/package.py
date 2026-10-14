#!/usr/bin/env python3
"""Local-only Runner bundle. No TCC writes, service restart or implicit re-keying."""
import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path
import plistlib
import secrets
import shlex
import shutil
import subprocess
import tempfile

HERE = Path(__file__).resolve().parent
BUNDLE_ID = 'win.yjwspace.agentroom.runner'


def run(*args, **kwargs):
    return subprocess.run([str(a) for a in args], check=True, capture_output=True, **kwargs)


def digest(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def private_write(path, data):
    with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), 'wb') as f:
        f.write(data)
        f.flush()
        os.fsync(f.fileno())


def provision(directory, recovery):
    # Explicit init only. Never regenerate an identity when recovery is required.
    directory.mkdir(mode=0o700, parents=True, exist_ok=False)
    recovery.mkdir(mode=0o700, parents=True, exist_ok=False)
    password = secrets.token_urlsafe(32)
    private_write(directory / 'password', password.encode())
    keychain = directory / 'runner.keychain-db'
    run('/usr/bin/security', 'create-keychain', '-p', password, keychain)
    # No default keychain or trust-root changes. Build temporarily adds this
    # keychain to the search list for certificate-chain resolution, then restores it.
    run('/usr/bin/security', 'set-keychain-settings', '-lut', '300', keychain)
    with tempfile.TemporaryDirectory(dir=directory) as tmp:
        tmp = Path(tmp)
        config = tmp / 'certificate.conf'
        private_write(config, b'''[req]
distinguished_name = dn
x509_extensions = usage
prompt = no
[dn]
CN = Agent Room Local Runner Signing
[usage]
basicConstraints = critical,CA:FALSE
keyUsage = critical,digitalSignature
extendedKeyUsage = codeSigning
subjectKeyIdentifier = hash
''')
        run('openssl', 'req', '-x509', '-newkey', 'rsa:3072', '-nodes', '-days', '7300',
            '-config', config, '-keyout', tmp / 'key.pem', '-out', tmp / 'cert.pem')
        run('openssl', 'x509', '-in', tmp / 'cert.pem', '-outform', 'der', '-out', tmp / 'certificate.der')
        run('openssl', 'pkcs12', '-export', '-legacy', '-inkey', tmp / 'key.pem', '-in', tmp / 'cert.pem',
            '-out', tmp / 'identity.p12', '-passout', f'file:{directory / "password"}')
        run('/usr/bin/security', 'import', tmp / 'identity.p12', '-k', keychain, '-P', password,
            '-T', '/usr/bin/codesign')
        # New dedicated key only; no login-keychain ACL or trust settings are changed.
        run('/usr/bin/security', 'set-key-partition-list', '-S', 'apple-tool:,apple:',
            '-s', '-k', password, keychain)
        cert = (tmp / 'certificate.der').read_bytes()
        identity = hashlib.sha1(cert).hexdigest().upper()
        metadata = {'identity': identity, 'bundleId': BUNDLE_ID, 'kind': 'local-self-signed',
                    'certificateSha256': hashlib.sha256(cert).hexdigest()}
        private_write(directory / 'certificate.der', cert)
        private_write(directory / 'identity.json', json.dumps(metadata, indent=2).encode())
        for name, data in [('identity.p12', (tmp / 'identity.p12').read_bytes()),
                           ('password', password.encode()), ('identity.json', json.dumps(metadata, indent=2).encode()),
                           ('certificate.der', cert)]:
            private_write(recovery / name, data)
        for name in ['identity.json', 'certificate.der']:
            assert digest(directory / name) == digest(recovery / name)
    run('/usr/bin/security', 'lock-keychain', keychain)
    os.chmod(keychain, 0o600)
    return metadata


def load_identity(directory):
    for name in ['identity.json', 'password', 'certificate.der', 'runner.keychain-db']:
        p = directory / name
        if p.is_symlink() or not p.is_file() or p.stat().st_uid != os.getuid() or p.stat().st_mode & 0o077:
            raise ValueError(f'Unsafe/missing signing file: {p}')
    meta = json.loads((directory / 'identity.json').read_text())
    if meta['identity'] != hashlib.sha1((directory / 'certificate.der').read_bytes()).hexdigest().upper():
        raise ValueError('Signing certificate pin mismatch')
    return meta


def requirement(identity, bundle=BUNDLE_ID):
    return f'identifier "{bundle}" and certificate leaf = H"{identity}"'


def build(directory, source, expected_hash, destination, version):
    meta = load_identity(directory)
    if not source.is_file() or digest(source) != expected_hash:
        raise ValueError('Source HAPI does not match the exact release pin')
    if destination.exists() or destination.is_symlink():
        raise ValueError('Output exists; create a new build instead')
    contents = destination / 'Contents'
    for part in ['MacOS', 'Helpers', 'Resources']:
        (contents / part).mkdir(parents=True)
    executable = contents / 'MacOS/AgentRoomRunner'
    run('xcrun', 'clang', '-fobjc-arc', '-Wall', '-Wextra', '-Werror', '-framework', 'Cocoa',
        '-mmacosx-version-min=13.0', '-o', executable, HERE / 'main.m')
    hapi = contents / 'Helpers/hapi'
    shutil.copyfile(source, hapi)
    if digest(hapi) != expected_hash:
        raise ValueError('Source changed while copying HAPI')
    os.chmod(hapi, 0o755)
    icon = HERE.parent.parent / 'web/public/pwa-512x512.png'
    with tempfile.TemporaryDirectory() as tmp:
        iconset = Path(tmp) / 'Runner.iconset'
        iconset.mkdir()
        for size in [16, 32, 128, 256, 512]:
            for scale in [1, 2]:
                name = f'icon_{size}x{size}' + ('@2x' if scale == 2 else '') + '.png'
                run('/usr/bin/sips', '-z', size * scale, size * scale, icon, '--out', iconset / name)
        run('/usr/bin/iconutil', '-c', 'icns', iconset, '-o', contents / 'Resources/Runner.icns')
    info = {'CFBundleIdentifier': BUNDLE_ID, 'CFBundleName': 'Agent Room Runner',
            'CFBundleDisplayName': 'Agent Room Runner', 'CFBundleExecutable': 'AgentRoomRunner',
            'CFBundlePackageType': 'APPL', 'CFBundleVersion': version, 'CFBundleIconFile': 'Runner',
            'CFBundleShortVersionString': version, 'LSUIElement': True,
            'LSMinimumSystemVersion': '13.0',
            'NSRemovableVolumesUsageDescription': 'Run your Agents in work folders on external drives.',
            'NSDocumentsFolderUsageDescription': 'Run your Agents in the work folders you choose.',
            'NSDesktopFolderUsageDescription': 'Run your Agents in the work folders you choose.',
            'NSDownloadsFolderUsageDescription': 'Read files you ask your Agents to work with.',
            'NSNetworkVolumesUsageDescription': 'Run your Agents in the network work folders you choose.'}
    (contents / 'Info.plist').write_bytes(plistlib.dumps(info))
    manifest = {'format': 1, 'version': version, 'bundleId': BUNDLE_ID,
                'sourceHapiSha256': expected_hash, 'launcherSourceSha256': digest(HERE / 'main.m'),
                'builderSha256': digest(__file__), 'iconSourceSha256': digest(icon), 'signingIdentity': meta['identity'],
                'requirement': requirement(meta['identity'])}
    (contents / 'Resources/build.json').write_text(json.dumps(manifest, indent=2) + '\n')
    keychain = directory / 'runner.keychain-db'
    password = (directory / 'password').read_text()
    lock = (directory / 'build.lock').open('a')
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    previous = shlex.split(run('/usr/bin/security', 'list-keychains', '-d', 'user').stdout.decode())
    augmented = list(dict.fromkeys([*previous, str(keychain)]))
    run('/usr/bin/security', 'unlock-keychain', '-p', password, keychain)
    try:
        run('/usr/bin/security', 'list-keychains', '-d', 'user', '-s', *augmented)
        for path, ident in [(hapi, BUNDLE_ID + '.hapi'), (destination, BUNDLE_ID)]:
            run('/usr/bin/codesign', '--force', '--sign', meta['identity'], '--keychain', keychain,
                '--timestamp=none', '--identifier', ident,
                '--requirements', '=designated => ' + requirement(meta['identity'], ident), path)
            run('/usr/bin/codesign', '--verify', '--strict', '-R', '=' + requirement(meta['identity'], ident), path)
        run('/usr/bin/codesign', '--verify', '--deep', '--strict', destination)
    finally:
        current = shlex.split(run('/usr/bin/security', 'list-keychains', '-d', 'user').stdout.decode())
        # Preserve unrelated changes made by another application during signing.
        restored = previous if current == augmented else [p for p in current if p != str(keychain) or p in previous]
        run('/usr/bin/security', 'list-keychains', '-d', 'user', '-s', *restored)
        run('/usr/bin/security', 'lock-keychain', keychain)
        lock.close()
    manifest['signedHapiSha256'] = digest(hapi)
    manifest['launcherSha256'] = digest(executable)
    return manifest


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--signing-dir', type=Path, required=True)
    sub = parser.add_subparsers(dest='action', required=True)
    init = sub.add_parser('init-identity')
    init.add_argument('--recovery-dir', type=Path, required=True)
    package = sub.add_parser('build')
    package.add_argument('--hapi', type=Path, required=True)
    package.add_argument('--hapi-sha256', required=True)
    package.add_argument('--output', type=Path, required=True)
    package.add_argument('--version', required=True)
    args = parser.parse_args()
    try:
        if args.action == 'init-identity':
            result = provision(args.signing_dir, args.recovery_dir)
        else:
            result = build(args.signing_dir, args.hapi, args.hapi_sha256, args.output, args.version)
        print(json.dumps(result, indent=2))
    except subprocess.CalledProcessError as e:
        # Do not serialize argv: security import/unlock contains private passwords.
        raise SystemExit(f'{Path(e.cmd[0]).name} failed ({e.returncode}): {e.stderr.decode(errors="replace")}')


if __name__ == '__main__':
    main()
