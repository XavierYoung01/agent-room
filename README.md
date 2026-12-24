# Agent Room

A Room-first website/PWA for collaborating with Claude, Codex and Pi Agents. Rooms own
the workspace, roster and communication. Each Agent keeps its original provider
session and bound HAPI identity. Independent Sessions/Workspaces pages, native
mobile applications and Web Terminal integration are retired.

## Supported agents

| Agent | Room native provider | Runner adapter | Notes |
| --- | --- | --- | --- |
| Claude | yes | Claude Agent SDK | Native Room member; sessions keep their provider identity. |
| Codex | yes | Codex App Server | Native Room member; sessions keep their provider identity. |
| Pi | yes | Pi runtime | Native Room member. Create a new Pi conversation; adopting an external Pi session is not supported. |
| Antigravity (`agy`) | no | Antigravity adapter | Runner session flavor only; it is not a Room-native provider and cannot be created as a native Room member. |

```text
Web / PWA
    |
    v
Room Hub -- identities, permissions, messages, delivery and receipts
    |
    v
Local Runner -- provider adapters
    |-- Codex App Server
    |-- Claude Agent SDK
    |-- Pi runtime
    `-- Antigravity (agy) session adapter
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
