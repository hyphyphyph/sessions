# Verification status

Last run: 2027-01-01 on one Arch Linux host with Node 26.15, Claude Code 2.1.358, Codex 0.180.0, Keycloak 26.8.4, PostgreSQL 19.0.

## Automated: `pnpm test`

240 tests against real PostgreSQL, a real OIDC provider library, the real hub and separate daemon processes. **Providers are simulated here**; commands, Git transfers and process handling are real. Includes the opening demo in Chromium at desktop and phone sizes; screenshots go to `test-results/`. The test of the daemon as a systemd service is skipped where systemd has no session for the user.

The image of the boxes is tested with the real Podman, and skipped where its socket is not there: it is built, a container is started as [boxes.md](boxes.md) says, and in it the tools run, a repository is cloned, committed to and pushed, npm, pnpm, uv and pip install packages without root, a sandbox like the one of Codex can be made, and Chromium takes a screenshot. It also works with a user id other than the one of the machine. The installer and uninstaller are tested with stand-ins for Podman, systemd and the files in `/etc`.

Measured on 2027-01-02, amd64, Podman 6.2.1: the image has 1.24 GB (470 MB compressed) and takes 2 minutes 28 seconds to build, without the base image, which was there already.

## Automated: CI

Every pull request and push to `main` runs the tests, with Podman for those that need it, builds the Docker image and starts the compose stack with it (`deploy/smoke.sh`): health, web app, daemon downloads, `backup.sh` and `restore.sh`. Sign-in and a connected daemon are not part of that check, and the arm64 image is built but not run.

## Live checks

`pnpm check:live-boxes` runs real Claude Code in real boxes on two logins: a private repository with the key of the project, two sessions at once, a preview in Chromium, changing the login and back, a deleted container, approval, Stop and deletion. `pnpm check:upgrade` begins sessions of every kind with an older version (`OLD`), replaces the hub and then the daemon, and goes on with all of them.

| Command | What was real | Not covered |
| --- | --- | --- |
| `LIVE_CLAUDE_DIR=~/.claude pnpm check:live` | Claude Code on a subscription: approval, diff, exact resume, portable handoff between two daemons, stop, reading an attached image, a question card, plan mode with approval, context usage. With `LIVE_CLAUDE_DIR_2` set to a second subscription: a whole conversation goes to the other login and back | Both daemons ran on one host. A very long conversation was not moved |
| `LIVE_CLAUDE_DIR=~/.claude pnpm check:live-subs` | Claude Code (Haiku) splits a task into three sub-sessions in a worktree session; they are merged, cleaned up and reported, and it goes on. The steps of its own subagent are told apart | Conflicts and approvals were only tested with simulated agents |
| `LIVE_CLAUDE_DIR=~/.claude pnpm check:live-background` | Claude Code (Haiku) answers while its background command runs, gets a second message meanwhile, and the command finishes; one that never ends is stopped. Messages written while it works are read after the command that runs, in the same turn; one that was not read before Stop is kept; one written during the last answer is answered once | Images and plan mode in such a message |
| `LIVE_CLAUDE_DIR=~/.claude CODEX_BIN=codex pnpm check:live-restart` | Claude Code (Haiku) and the Codex program each run a command while the systemd service of the daemon is restarted; the same turn goes on and answers. A Claude turn whose processes were all killed is told to continue, and still knows the conversation | Codex had a local fake model. The reboot of a whole machine was only imitated |
| `CODEX_BIN=codex pnpm check:codex` | Codex binary and app-server protocol: approval, denial, resume, interrupt, the tools for sub-sessions, a commit in a worktree, messages during a turn | The model was a local fake; no ChatGPT login. Images, effort, plan mode and step lists were not exercised |
| `pnpm check:keycloak` | Keycloak sign-in, group mapping, group removal, session end, sign-out | |

## Still unverified

- Codex on a real ChatGPT login, and a live Claude to Codex handoff. On a machine with both: `jibjarb doctor --live`, then hand a thread over in the app and have it run the tests.
- Branches with a real remote such as GitHub, over SSH or HTTPS. Tests use a bare repository on disk.
- The model list and used limits of a real Codex login. Claude Code marks its own call for used limits as experimental; if it changes, the numbers disappear and nothing else is affected. The one of Claude Code was checked once by hand against version 2.1.358.
- Images, effort, plan mode and step lists with a real Codex model, and the effort setting with real Claude through the hub.
- Sub-sessions and worktrees with a real Codex model. Codex asks before it commits in a worktree unless the session is set to Allow everything, since the repository data is outside it. What Codex's own subagents do is not shown separately.
- The terminal in Firefox, Safari or on a physical phone, and with shells other than bash.
- Two physical hosts, TLS through Caddy, and a physical phone.
- Real usage-limit responses from either provider.
- The image of the boxes on arm64. Its parts exist for it, but it was only built on amd64.
- Boxes with Podman older than 6.2, and on Debian, Ubuntu and Fedora. CI is set up to use the Podman of Ubuntu, but this has not run yet. Ubuntu limits who may make user namespaces, which can prevent the sandbox of Codex inside a box.
- The commands that the installer names for Debian, Ubuntu, Fedora and Arch. They were not run on a fresh machine.
- Previews through Caddy, with a real certificate and DNS record.
- The real GitHub: setting up the app, connecting, and a turn with a push. Tests use a stand-in.
- Moving a box between two physical machines, and through a proxy.
- gitlab.com and codeberg.org themselves. `pnpm check:forges` uses servers of GitLab, Forgejo and Gitea in containers.

## Known limits in 0.1

- From within a box, an agent cannot start sub-sessions or containers, and a box cannot move to another machine. Packages of Debian cannot be added to one, because nothing in it has root.
- A whole conversation goes along only between Claude logins on the same machine, with a Claude Code that has `--allow-account-switch`. To another machine, or between Claude and Codex, the agent gets a summary of up to 24,000 characters.
- Two sessions cannot run in the same checkout at once. The second is refused; start it in a new worktree to work in parallel.
- Worktrees stay until they are deleted on the Worktrees page or their branch is on the Branches page, except those of merged sub-sessions, and schedules cannot use them.
- Sub-sessions work on the machine of their parent. One that is moved to another machine is not merged.
- Submodules, changed symbolic links, shallow clones and changes over 10 MB cannot move between machines.
- Up to twenty follow-ups can wait per session. One that the agent has been given cannot be edited or taken back. Those it has not read are sent after a turn that completed; otherwise they wait for you.
- Codex plan mode is a read-only turn. It has no separate plan approval; send the next message without Plan to start the work.
