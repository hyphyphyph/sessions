# Trust model

- **The hub is trusted with content.** It stores transcripts, diffs, commands and approvals in PostgreSQL and its operator can read them. This is not end-to-end encryption. Backups contain the same data.
- **Provider credentials stay on the execution machine.** The hub sees only labels, CLI versions and sign-in status.
- **Machine access is shell access** to the daemon's OS user. Logins and projects are conveniences, not isolation: everyone with access to a machine can start sessions in every Git repository found in its projects folder, by default the home directory. Sessions start only in projects the machine reports, or without a project in the home directory. The hub can also list the names of subfolders of the projects folder and create new, empty folders and projects in them. The machine refuses hidden folders, links and anything outside.
- **Threads are private to their owner.** Administrators manage machines and grants but cannot open other people's threads in the app. Losing access to any machine a thread used hides the whole thread; an outage does not.

## How long can removed access last?

| Change | Effect |
| --- | --- |
| Grant or group mapping removed in Sessions, machine disconnected | Immediate: views close, approvals are cancelled, runs are stopped. An offline machine gets the stop when it reconnects. |
| Session ended at the provider with back-channel logout | Immediate for that browser session |
| Group removed at the provider while signed in | Up to `CLAIMS_REFRESH_SECONDS` (10 minutes) plus a 30 second sweep |
| No session left to refresh, or the provider is unreachable | Group access expires after `GROUPS_TTL_SECONDS` (12 hours). Direct grants stay until removed in Sessions. |

Disabling a person at the provider blocks new sign-ins. Also revoke their direct grants.

## Execution

- Children get an allowlisted environment plus their own `CLAUDE_CONFIG_DIR` or `CODEX_HOME`. API keys in the daemon's environment are not passed on, and a subscription login that reports API-key authentication is refused.
- Claude loads project settings and `CLAUDE.md`, so allow rules committed to a repository apply. User-level Claude settings are not loaded. A repository only has to be in the projects folder to be offered, so start sessions only in ones you trust.
- Claude runs in its default permission mode, Codex as `untrusted` with a `workspace-write` sandbox. `--permission` can change this per login, locally on the machine.
- Each session can be set to Ask, Allow edits (file edits in the project) or Allow everything. Allow everything runs every command as the daemon's OS user without asking, and for Codex without a sandbox. Anyone who controls the account or the hub can choose it, and nothing on the machine prevents that. New sessions start from the login's default, normally Ask. Questions, plans and Claude deny rules still apply. Changes are audited, take effect during a running turn, and do not follow a session to another login or machine.
- A session without a project starts in the home directory, and several can run there at once. Claude can read everything below the folder it starts in without asking, which here includes files such as `~/.ssh`; Codex can do that in any session. Allow edits leaves out everything with a hidden file or folder in its path, such as `~/.bashrc` or `~/.ssh`: those edits are still asked about. Claude settings and `CLAUDE.md` in the home directory are not loaded, and Codex always asks as `untrusted`, whatever `--permission` says.
- A project can set the permission its new sessions start with, including Allow everything. It is filled in on the new-session page, where it is visible before sending, and does not carry over to another machine, or to another login when the project names one. Changes are in the audit log. Projects are private to their owner.
- A project's setup command runs in each new worktree as the daemon's OS user, without asking and outside the agent's sandbox, whatever the session's permission. Only the project's owner can set it, and changes are in the audit log. Its output is part of the conversation. The files to copy must be regular files inside the project, without links, and existing files are not overwritten; the agent can read the copies, including secrets in a file such as `.env`.
- Deleting a branch on the Branches page also deletes the worktree that has it checked out, including one made outside Sessions, with its ignored files. Uncommitted changes need a confirmation that shows how many there are; if the number has changed since, nothing is deleted. Locked worktrees and the repository's own folder are refused. Each deletion is in the audit log.
- An agent can ask to start sub-sessions, through a tool that talks to the daemon over a socket in the daemon's private folder, for the length of a turn. The daemon asks the user, showing every task, unless the session is set to Allow everything; then up to 20 agents can start without anyone being asked. They get the login, model and permission of the parent, and cannot start others. The parent can message them without asking, which is the agent's own text and not the user's; the conversation marks it.
- The work of sub-sessions is committed without running hooks or signing, leaving out new files that look like credentials, and merged only into a parent that has a worktree of its own. A sub-session's worktree and branch are deleted without asking, but only when every commit is in the parent's branch and nothing is uncommitted; ignored files in it are lost. Starting, merging and deleting are in the audit log. Results go to the parent as text written by other agents, so a sub-session that was misled by something it read can mislead the parent.
- A terminal is a shell as the daemon's OS user, outside any agent, sandbox or approval, for everyone with access to the machine. It adds no power that access did not already give, but anyone who takes over a signed-in browser can use it directly. Each person only reaches their own terminal in the app; people who share a machine share its OS user. Losing access ends the terminal and everything started in it, also if the hub or machine was away at the time; signing out only hides it. Opening a new one is in the audit log, what is typed and shown is not: it passes through the hub without being stored, and the last 200,000 to 400,000 characters of output are kept in the daemon's memory. Output is not redacted. API keys from the daemon's environment are not in it, but the shell reads the user's own profile files.
- A schedule starts sessions without anyone present, with the access its owner has at that moment. Signing out does not stop it; removing access to the machine does, and access through a group ends when the group membership the hub last saw expires. With Allow everything, commands run unattended. Creating, changing and deleting a schedule is in the audit log.
- Opening a project's branches runs `git fetch --prune`, and deleting one on the remote runs `git push`, both with the Git credentials of the daemon's OS user and without running hooks. Only the commits shown to the user are deleted; if a branch has moved since, it is refused. Deletions are in the audit log with their commit ids.
- Everyone with access to a machine sees the plan and used limits of the logins on it. The hub gets no account name or address for this, only a hash that is the same wherever the account is signed in. Someone who already knows the address and organization could recognize it.
- When a turn ends, processes it started are terminated, found by an inherited `SESSIONS_RUN_ID`. A process that deliberately clears its environment escapes this.
- Images an agent shows are copied to the hub without a separate approval, readable only by the session's owner. By path, the daemon reads only regular image files, checked by content, inside the project (the home directory without one) or the temporary folder, also after symlinks. Remote images are never loaded. Redaction does not apply to what a picture shows.
- Redaction of credentials in output is pattern-based and best effort.

## Updates

A daemon installs whatever client its own hub serves, without asking, over the same HTTPS origin it is enrolled with. Whoever controls the hub can therefore run code as the daemon's user. The checksum guards against incomplete or mismatched downloads, not against a malicious hub. A version that does not start is not installed.

## Connections

The daemon opens one outbound WebSocket. Its 256-bit credential is generated locally, stored with mode 0600, and only a hash reaches the hub. Pairing codes last five minutes and work once. Events are journaled on the machine until the hub confirms them, and a run whose machine is unreachable is shown as unknown, never as finished.
