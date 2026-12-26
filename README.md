# Agent Room

A Room-first website/PWA for collaborating with Claude and Codex Agents. Rooms own
the workspace, roster and communication. Each Agent keeps its original provider
session and bound HAPI identity. Independent Sessions/Workspaces pages, native
mobile applications and Web Terminal integration are retired.

```text
Web / PWA
    |
    v
Room Hub -- identities, permissions, messages, delivery and receipts
    |
    v
Local Runner -- provider adapters
    |-- Codex App Server
    `-- Claude Agent SDK
```

## Development

Use Node.js, Bun (the packageManager version in package.json), and on macOS the
Xcode command-line tools for the image normalizer. Install dependencies with
`bun install --frozen-lockfile`. No credentials or production state are included.

```sh
node scripts/project.mjs typecheck all
node scripts/project.mjs dev hub
# In a second terminal:
node scripts/project.mjs dev web
```

The launcher validates package/configuration paths and invokes tools directly.
It never runs a Bun script inside a missing workspace. Focus tests explicitly:

```sh
node scripts/project.mjs test hub src/web/routes/voice.test.ts
node scripts/project.mjs test cli src/rooms/nativeEnrollment.test.ts
node scripts/project.mjs test web src/routes/RoomReminders.test.tsx
```

Some historical transport/route test fixtures still describe retired Web Terminal
behavior. They are recorded locally; a focused passing check is not a claim that
every repository test passes. Provider upgrades require regression checks for the
affected paths, not a speculative exhaustive model matrix.

## Build

```sh
node scripts/project.mjs build exe
```

This builds Web, generates the embedded asset imports, then compiles the host
executable under `cli/dist-exe/`. Mac bundles also contain
`ops/rooms/room-image-normalize`; do not distribute just the executable and omit
the helper. Current Room image normalization is verified on macOS. Building an
executable does not install, restart services, migrate a database, or deploy it.

Runtime configuration comes from the operator's environment/state directory.
Follow the deployment process for exact prior/source/asset pins, fresh backups,
health/identity checks and a same-schema rollback that retains post-cut writes.
Machine-specific deployment scripts and credentials are intentionally excluded.

## Local file links

Agents use Markdown links such as `[Task plan](</actual/path/docs/plan.md>)`
in private replies and Room messages. The link destination is the exact file
on the original Agent's registered local Runner. Preview and Download open
the current file for the Room owner.

To allow files under the same directories in every Room, set
`room-file-roots.json` in the Hub data directory to a JSON array of real
absolute directory paths, for example `["/Users/operator/Projects"]`.
These directories apply to registered local Runners. Use the absolute file
path in the message. Paths that resolve through symbolic links are rejected.

To register a stable symbolic link to storage, add an object to the array in
`room-file-root-aliases.json` with absolute `path` and `target` fields. Use
`mountPoint` for a removable volume. Room checks that the link still resolves
to the configured target and that the volume is mounted. Both the stable path
and the real path can be used in messages.

The host operator can authorize a path outside the Agent's workspace by
adding an entry to `room-file-grants.json` in the Hub data directory:

```json
[
  {
    "roomId": "<room-id>",
    "machineId": "<registered-local-runner-id>",
    "kind": "file",
    "path": "/actual/path/docs/plan.md"
  }
]
```

Use `"kind": "directory"` with an absolute real directory path to authorize
its files in that Room. For removable volumes, set `"mountPoint"` to the actual
mount point, such as `"/Volumes/Research Drive"`. The grant is checked when the
link opens. Remove the entry to revoke it. Keep this local configuration
private. Filesystem permissions continue to apply.

## Project records and publication

See `docs/agent/GLOBAL.md` for the architectural entry point,
`docs/agent/decisions/` for decisions, and `docs/agent/UI-SYSTEM.md` for UI rules.
The private GitHub branch is a filtered current-source snapshot. Local history,
operational logs, raw task worklogs, runtime databases, media and backups remain
local. `.gitignore` is not sufficient to sanitize existing Git history.

`scripts/publish-snapshot.py` prepares the filtered branch without changing the
working branch. It requires a clean tree and a successful Gitleaks scan before
creating the snapshot commit; it never pushes or creates a GitHub repository.

Agent Room derives from [tiann/hapi](https://github.com/tiann/hapi), licensed under
AGPL-3.0-only. See LICENSE and NOTICE. Third-party tool licenses remain alongside
the bundled archives. Internal HAPI protocol/package names are retained where
required for adapter compatibility.
