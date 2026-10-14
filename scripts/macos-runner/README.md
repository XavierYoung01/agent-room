# Agent Room Runner.app (macOS, local installation)

The website remains the only Agent Room client. This small native app gives the
background Runner a stable OS permission identity; it is not another chat UI.

```
launchd (AssociatedBundleIdentifiers)
  -> Agent Room Runner.app / AgentRoomRunner
      -> signed, pinned Helpers/hapi runner start-sync
          -> current/hapi provider wrappers
              -> Claude / Codex
```

The native parent stays alive (no `exec` or daemonisation). SIGTERM is forwarded
only to the Runner; launchd retains `AbandonProcessGroup=true`. Existing Agent
sessions must not be stopped, replaced, or sent test input during migration.
Double-clicking the app opens a small system-permission setup window only.

## Identity and keys

Bundle ID: `win.yjwspace.agentroom.runner`. Install once at
`~/Applications/Agent Room Runner.app`. The source HAPI is pinned before copying;
the helper and parent are signed with the same persistent local certificate.
The designated requirement binds both identifier and certificate, not a changing
code hash. A fixed path alone, an ad-hoc signature, or Claude Bypass is insufficient.

`package.py init-identity` explicitly creates one private keychain and an encrypted
PKCS#12 recovery copy. Existing directories are rejected; builds never re-key.
Keep recovery files in private backed-up storage and out of Git. The keychain is
unlocked only while signing. Signing temporarily adds it to the user search list
for chain lookup, then restores the list; it does not change default keychains,
certificate trust roots or TCC. This is a local self-signed identity, not Developer
ID/notarization. Certificate replacement/expiry is a separate migration.

```sh
python3 scripts/macos-runner/package.py --signing-dir "$SIGNING_DIR" init-identity --recovery-dir "$RECOVERY_DIR"
python3 scripts/macos-runner/package.py --signing-dir "$SIGNING_DIR" build --hapi "$EXACT_HAPI" --hapi-sha256 "$HAPI_SHA256" --output "$CANDIDATE_APP" --version 1.0.0
```

Capture build JSON/stdout/stderr/exit/time in a new private directory (0600).
Use a new output directory for every build. Do not overwrite a failed candidate.
`test_package.py` requires `RUNNER_SIGNING_DIR`; it compiles native fixtures,
checks cross-build requirements, tampering, signal/exit behavior, timeout and a
private launchd job. It never starts a paid provider or production Runner.
`test_deploy.py` uses private SQLite fixtures and mocked service boundaries.

## First installation and permission

`deploy.py install --candidate ... --manifest ... --journal ...` validates actual
current HAPI, app signatures and binary hashes, installs the app, registers its
name/icon and saves the original service config. It does not change the live Runner.

The owner enables **Agent Room Runner** in macOS **System Settings > Privacy &
Security > Full Disk Access**. This permits the Runner and correctly attributed
Agents to access protected work folders, beyond only removable volumes. The app
cannot grant this to itself. No TCC writes, `tccutil reset` or permission-clicking.

Run `deploy.py probe --manifest ... --journal NEW_DIR --path ABSOLUTE_DIRECTORY`
through its independent temporary launchd job, so an already-authorized terminal
cannot produce a false positive. The native probe forks a detached child, reads
directory metadata without listing filenames, and has a ten-second monotonic
deadline. A failed/timed-out receipt blocks cutover. First authorization may show
a system dialog. Success on one directory does not prove every protected folder.

## Cutover and recovery

After authorization, `prepare` uses new journal/backups directories, saves exact
before/after/rollback plists, the actual running prior binary/hash, machine/Agent
identities, and fresh three-DB SQLite backups. Supply the real Monitor DB path via
`--monitor-db`. Preparation expires after 30 minutes. It keeps existing environment,
home, token, machine ID, working roots and current-wrapper selection.

`activate --journal PREPARE_DIR --access-receipt PROBE_DIR/result.json` requires a
fresh independent successful access receipt for `~/External/Outputs`, unchanged
actual current, installed package/config/backups and bound identities. It restarts
only Runner and verifies its exact helper, local control health and unchanged
Agent/native/HAPI identities plus Hub/Monitor. Every step needs separate private
stdout/stderr/exit/time records. No real provider input is part of these checks.

If a step fails, inspect evidence and use `rollback --journal PREPARE_DIR` only
while prior code/config and expected service pins still match. Recovery restarts
the exact pre-cut binary (which can be older than `current/hapi`) and retains
post-cut database writes. It never restores the DB backups. Missing prior code,
unsettled Runner exit or identity drift requires inspection, not a forced kill.

After the first successful independent probe, `upgrade --candidate ... --manifest
NEXT_BUILD_JSON --previous-manifest OLD_BUILD_JSON --journal NEW_DIR` can rehearse
an update at the same path while the production Runner is still the original one.
It refuses an in-use app, checks the old requirement against the new package and
saves the exact signed previous bundle. Run another independent probe without
granting permission again. Signature validation alone is not that OS test.

The first cross-version OS grant-retention test and real provider descendant
attribution are distinct from signature tests. Keep them explicitly unverified
until the owner grants access and private independent probes prove them. An app
upgrade must retain the same certificate and pass the previous requirement; do not
replace an active app using the first-install command. Stage and separately gate
such an upgrade, preserving a signed prior app for rollback.

For an already active stable app, `live-upgrade` validates the exact old/new
signed bundles and a fresh independent access receipt from the installed old
app. It pins the unchanged service configuration, takes fresh three-DB backups,
and retains the exact signed previous bundle before stopping only the Runner.
It refuses replacement while any old app process remains alive, then replaces
the bundle, repeats the independent access probe without changing TCC, and
starts the same launchd service. Existing Agent PIDs, native/HAPI identities,
Hub and Monitor must remain unchanged. Every command needs private evidence.
`restore-live --journal ...` restores that exact signed bundle and service,
keeping all post-cut database writes; it never restores database backups.
Failure before swap may leave the old service unloaded: inspect the journal
and bootstrap the unchanged old service, rather than launching a second Runner.

References: [Apple file permissions](https://developer.apple.com/forums/thread/678819),
[Apple code signing requirements and self-signed identities](https://developer.apple.com/library/archive/documentation/Security/Conceptual/CodeSigningGuide/Procedures/Procedures.html).
