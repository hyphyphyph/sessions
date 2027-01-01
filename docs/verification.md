# Verification status

Last run: 2026-12-30 on one Arch Linux host with Node 26.15, Claude Code 2.1.358, Codex 0.180.0, Keycloak 26.8.4, PostgreSQL 19.0.

## Automated: `pnpm test`

46 tests against real PostgreSQL, a real OIDC provider library, the real hub and separate daemon processes. **Providers are simulated here**; commands, Git transfers and process handling are real. Includes the opening demo in Chromium at desktop and phone sizes; screenshots go to `test-results/`.

## Automated: CI

Every pull request and push to `main` runs the tests, builds the Docker image and starts the compose stack with it (`deploy/smoke.sh`): health, web app, daemon downloads, `backup.sh` and `restore.sh`. Sign-in and a connected daemon are not part of that check, and the arm64 image is built but not run.

## Live checks

| Command | What was real | Not covered |
| --- | --- | --- |
| `LIVE_CLAUDE_DIR=~/.claude pnpm check:live` | Claude Code on a subscription: approval, diff, exact resume, portable handoff between two daemons, stop, reading an attached image, a question card, plan mode with approval, context usage | Both daemons ran on one host with one login |
| `CODEX_BIN=codex pnpm check:codex` | Codex binary and app-server protocol: approval, denial, resume, interrupt | The model was a local fake; no ChatGPT login. Images, effort, plan mode and step lists were not exercised |
| `pnpm check:keycloak` | Keycloak sign-in, group mapping, group removal, session end, sign-out | |

## Still unverified

- Two different Claude subscriptions at once: `LIVE_CLAUDE_DIR=~/.claude-personal LIVE_CLAUDE_DIR_2=~/.claude-work pnpm check:live`
- Codex on a real ChatGPT login, and a live Claude to Codex handoff. On a machine with both: `sessions doctor --live`, then hand a thread over in the app and have it run the tests.
- Branches with a real remote such as GitHub, over SSH or HTTPS. Tests use a bare repository on disk.
- The model list and used limits of a real Codex login. Claude Code marks its own call for used limits as experimental; if it changes, the numbers disappear and nothing else is affected. The one of Claude Code was checked once by hand against version 2.1.358.
- Images, effort, plan mode and step lists with a real Codex model, and the effort setting with real Claude through the hub.
- Sessions in a new worktree with real Claude or Codex. Tests use simulated agents with real Git. Codex may ask before it commits there, since the repository data is outside the worktree.
- The terminal in Firefox, Safari or on a physical phone, and with shells other than bash.
- Two physical hosts, TLS through Caddy, and a physical phone.
- Real usage-limit responses from either provider.

## Known limits in 0.1

- Two sessions cannot run in the same checkout at once. The second is refused; start it in a new worktree to work in parallel.
- Worktrees stay until their branch is deleted on the Branches page, and schedules cannot use them.
- Submodules, changed symbolic links, shallow clones and changes over 10 MB cannot move between machines.
- One follow-up can be queued per session. It is sent only after a turn that completed; otherwise it waits for you.
- Codex plan mode is a read-only turn. It has no separate plan approval; send the next message without Plan to start the work.
