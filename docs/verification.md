# Verification status

Last run: 2026-12-30 on one Arch Linux host with Node 26.15, Claude Code 2.1.358, Codex 0.180.0, Keycloak 26.8.4, PostgreSQL 19.0.

## Automated: `pnpm test`

45 tests against real PostgreSQL, a real OIDC provider library, the real hub and separate daemon processes. **Providers are simulated here**; commands, Git transfers and process handling are real. Includes the opening demo in Chromium at desktop and phone sizes; screenshots go to `test-results/`.

## Live checks

| Command | What was real | Not covered |
| --- | --- | --- |
| `LIVE_CLAUDE_DIR=~/.claude pnpm check:live` | Claude Code on a subscription: approval, diff, exact resume, portable handoff between two daemons, stop, reading an attached image, a question card, plan mode with approval, context usage | Both daemons ran on one host with one login |
| `CODEX_BIN=codex pnpm check:codex` | Codex binary and app-server protocol: approval, denial, resume, interrupt | The model was a local fake; no ChatGPT login. Images, effort, plan mode and step lists were not exercised |
| `pnpm check:keycloak` | Keycloak sign-in, group mapping, group removal, session end, sign-out | |

## Still unverified

- Two different Claude subscriptions at once: `LIVE_CLAUDE_DIR=~/.claude-personal LIVE_CLAUDE_DIR_2=~/.claude-work pnpm check:live`
- Codex on a real ChatGPT login, and a live Claude to Codex handoff. On a machine with both: `sessions doctor --live`, then hand a thread over in the app and have it run the tests.
- Images, effort, plan mode and step lists with a real Codex model, and the effort setting with real Claude through the hub.
- Two physical hosts, TLS through Caddy, and a physical phone.
- `docker compose up --build`, `backup.sh` and `restore.sh`. The compose file validates, and the same bundle and the same pg_dump/pg_restore options passed outside Docker.
- Real usage-limit responses from either provider.

## Known limits in 0.1

- Two sessions cannot run in the same checkout at once. The second is refused; register another worktree or clone to work in parallel.
- Handoff worktrees are not cleaned up automatically.
- Submodules, changed symbolic links, shallow clones and changes over 10 MB cannot move between machines.
- One follow-up can be queued per session. It is sent only after a turn that completed; otherwise it waits for you.
- Codex plan mode is a read-only turn. It has no separate plan approval; send the next message without Plan to start the work.
