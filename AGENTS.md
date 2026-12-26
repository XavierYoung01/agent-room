# Agent Room

Room is the only website/PWA entry. CLI provider adapters and the local Runner execute Claude/Codex; Hub owns Room records, bound identities and delivery; Web provides Room and native conversation UI. Independent HAPI Sessions/Workspaces/native apps and Web Terminal are retired.

## Work and records
- Complete the user-authorized scope; preserve unrelated changes. Deployment, commit and cleanup authorization comes from the current conversation.
- Use docs/agent/GLOBAL.md for bounded current state and the relevant pending task. Follow project-docs ownership and immutable decision/history rules.
- Git branch agent-room/current is the current product plus project records; historical implementations are archive branches, not extra working directories.
- Release builds and private evidence live under ~/Library/Application Support/AgentRoom/builds, outside Projects.

## Implementation
- TypeScript strict, 4-space indentation; @/* means the package src directory. Shared contracts are in shared/src.
- Preserve namespace isolation, per-provider permission catalogs, versioned metadata, fixed native/HAPI IDs and control epochs.
- Connectivity, native turn, context usage, limits and lifecycle are different states. Unknown never proves idle, recovery or completed work; never replay uncertain deliveries.
- No test input, approval, Stop or deletion against production Agents. Use isolated databases, providers and browser fixtures.
- Keep existing UI tokens and typography; inspect desktop and mobile screenshots for layout changes.

## Verification and release
- NEVER run Bun workspace typecheck scripts: missing child package.json can recurse into the root and exhaust memory.
- Run package checks directly: node ../node_modules/typescript/bin/tsc --noEmit -p tsconfig.json from web/, hub/ or cli/.
- Run focused tests through explicit executables/configuration; exclude process-spawning Runner integration suites unless a private, serial fixture is configured.
- Build Web with its direct Vite executable, generate embedded assets, then compile via cli/scripts/build-executable.ts.
- In isolated builds, resolve workspace package links to that checkout and verify the compiled binary's changed route behavior before release; source-file pins alone do not prove what Bun bundled.
- Pin actual current, source and assets; take fresh three-DB backups, verify staged/dry/active health and identities. Same-schema rollback must retain post-cut writes; never restore a database backup as a routine rollback.
- Never claim broader tests, paid-provider behavior or actual owner/mobile interaction than evidence supports.
