# Trust model

- **The hub is trusted with content.** It stores transcripts, diffs, commands and approvals in PostgreSQL and its operator can read them. This is not end-to-end encryption. Backups contain the same data.
- **Provider credentials stay on the execution machine.** The hub sees only labels, CLI versions and sign-in status.
- **The hub holds the access to Git repositories** that boxes use: SSH keys and the connection to GitHub, see [Git access](#git-access).
- **Machine access is shell access** to the daemon's OS user, for those who may run things directly on it. Others are kept in [boxes](#boxes), with the limits described there. Logins and projects are conveniences, not isolation: everyone with access to a machine can start sessions in every Git repository found in its projects folder, by default the home directory. Sessions start only in projects the machine reports, or without a project in the home directory. The hub can also list the names of subfolders of the projects folder and create new, empty folders and projects in them. The machine refuses hidden folders, links and anything outside.
- **Threads are private to their owner.** Administrators manage machines and grants but cannot open other people's threads in the app. Losing access to any machine a thread used hides the whole thread; an outage does not.

## Boxes

A session runs in a box, a Podman container of its own without root, or directly on the machine. See [boxes.md](boxes.md) for how they are made.

**What a box protects.** The agent, and everything it starts, sees the home of its box and not the home directory of the machine, other boxes, the daemon's settings, credential and database, or the Podman socket. It has no capabilities, cannot gain privileges, and has limits for memory and the number of processes. So a mistake, or an agent misled by something it read, destroys at most what is in the box and what it can reach with its logins and keys and over the network.

**What it does not protect.**

- **The logins in it.** All logins of the machine are in every box, unless the project names the ones it may have. Every program in the box can read and use them, and send them elsewhere. Name only the needed ones for repositories you do not fully trust. The settings files that name commands are read-only in a box, but the rest of a login's folder is not, because the programs renew their sign-in there. Something hostile could leave a plugin, skill or MCP server in it, for when you use the same login outside of a box.
- **What its Git access reaches.** Every program in the box can use it while a turn runs, see [Git access](#git-access). Give a key write access only where agents should push.
- **The network.** A box reaches the internet and the network of the machine, including other computers there, and services of the machine that listen on all addresses, such as a database without a password. Bind those to `127.0.0.1`, or protect them with a firewall or password.
- **The kernel.** It is shared with the machine. A box is not a virtual machine, and a flaw in the kernel or Podman can lead out of it, to the daemon's OS user.
- **Storage.** There is no limit for how much a box writes to disk.

**What is in a box is not trusted.** An agent, or something it ran, may have changed every file in it. The daemon does not run Git or other programs of the machine in its folders, because settings and hooks there can name commands: it runs them inside the box. Keep to that yourself. If you open `~/.local/share/sessions/boxes/…/home` on the machine, do not run Git, an editor that runs tasks, or scripts there.

**The image** is built on each machine from a text in the daemon. Its base and uv are pinned by their checksum; packages of Debian and GitHub's `gh` are the newest when it is built, checked by the signatures of their publishers. It is not built again by itself when those have security updates, only when an update of JibJarb changes the text. An image you name for a project is downloaded and used as it is.

**Previews** show pages that an agent made. They have addresses of their own, never below that of the app, because a page there could act as you. Only the owner of the session can open them, through a cookie that counts for that one address, which the app gives out with a link that works once. Nothing is published on the machine: the hub passes the connection on and can see what is in it. Do not enter passwords there that you would not give to the agent.

**Directly on the machine** there is no such border. The agent is a program of the daemon's OS user, held back only by its own permissions and, for Codex, its sandbox. With Allow everything it can do all that user can. Administrators with access to the machine may always do this; everybody else needs to be allowed for each machine. Who had access to a machine before there were boxes keeps this until an administrator changes it. It is the same as giving them a shell. Everything under Execution about the home directory, worktrees, terminals and the files of the machine is about sessions of this kind.

To serve boxes, the daemon uses Podman through the socket of its own user. It adds no power: whatever reaches that socket already runs as that user. The daemon itself keeps `NoNewPrivileges`.

## Git access

For sessions in boxes. Those directly on a machine use what that machine has.

**What the hub holds**, in its database, sealed with `SESSION_SECRET` (AES-256-GCM):

- The private SSH key of each user, and of each project that has its own.
- The private key and the client secret of the GitHub app.
- For each account at GitLab, Forgejo or Gitea that a user connected, the access token they entered. It reaches all that its permissions allow there, not only the repositories of projects.
- For each user who connected GitHub, a token for 8 hours and one that renews it for 6 months.

Tokens for turns last an hour and are not stored on the hub. Nothing of this is in logs, in the audit log or in error messages. The audit log has who made, changed or removed a key, with its fingerprint, who connected or disconnected GitHub, and who registered or removed the app.

**Who takes over the hub** can do all that these allow: sign with every SSH key, and read and change the repositories in every installation of the app, also of people who do not use JibJarb at the moment. A copy of the database alone is not enough, and neither is `SESSION_SECRET` alone, so do not keep them together. If it happened: delete the app at GitHub, or its private keys and client secret, which ends all its tokens, and remove the SSH keys from the accounts that have them. Changing `SESSION_SECRET` does not help, because keys that were copied still work.

**What a box can do with an SSH key it cannot read.** The process of the turn is an SSH agent for the box and signs with the key, which is never in the box itself. So a program there cannot copy the key and use it later or elsewhere. But while the turn runs it can use it for everything the key reaches, not only for the repositories of the project: sign in with SSH anywhere the key was added, read, push, delete branches, and sign things. The key of a user reaches all that their account reaches. For a project you do not fully trust, give it a key of its own, and add that only where it is needed; its boxes then do not get the one of the user. A new key counts from the next time a turn asks for its access; remove the old one where you had added it.

**What a box can do with GitHub.** It gets tokens only for the repositories of its project, with writing only where the user may push, which the hub asks GitHub for again when it makes them (and remembers for up to a minute). Unlike SSH keys these can be read and copied in the box, and work anywhere until they end, at most an hour after they were made. That is also how long access can last after it was removed at GitHub, the turn was stopped, or the user disconnected. With writing they can change files, branches, tags, releases and pull requests, and workflows, which run with the secrets of the repository: protect branches where that matters. What they do is shown at GitHub as done by the app, not by the user, so rules there that name people do not see who it was. Repositories that are not in the project are out of reach for these tokens, but not for the SSH key.

**The app is public**, because one that is not can only be installed on the account that owns it. Others can install it at GitHub, which gives them nothing here, and gives this hub access to what they chose. What the browser says about an installation or a repository is never believed: only what GitHub answers with the token of the user. Coming back from GitHub only works once, in the browser session that left.

**GitLab, Forgejo and Gitea.** Only the hub uses these tokens: to list repositories, and to add or remove the SSH key. No box and no machine gets them. Disconnecting deletes the token here and takes the key out of the account, if the host answers; the token itself has to be deleted there. Users enter the addresses, so the hub checks where a connection really goes when it is made: to a private network only if an administrator connected that host, never to the addresses where clouds keep their metadata, without following redirects, and outside a private network only with https.

Disconnecting GitHub deletes the tokens here at once and ends the authorization at GitHub, if it answers. Otherwise end it there, under Settings, Applications. It does not uninstall the app from an account.

## How long can removed access last?

| Change | Effect |
| --- | --- |
| Grant or group mapping removed in JibJarb, machine disconnected | Immediate: views close, approvals are cancelled, runs are stopped. An offline machine gets the stop when it reconnects. |
| Access to a repository removed at GitHub, or GitHub disconnected | No new tokens after at most a minute. Those that turns have work for up to an hour. |
| SSH key changed or taken from a project | A turn that runs keeps the old one until it asks again. Remove it at the host to end it at once. |
| Session ended at the provider with back-channel logout | Immediate for that browser session |
| Group removed at the provider while signed in | Up to `CLAIMS_REFRESH_SECONDS` (10 minutes) plus a 30 second sweep |
| No session left to refresh, or the provider is unreachable | Group access expires after `GROUPS_TTL_SECONDS` (12 hours). Direct grants stay until removed in JibJarb. |

Disabling a person at the provider blocks new sign-ins. Also revoke their direct grants.

## Execution

- Children get an allowlisted environment plus their own `CLAUDE_CONFIG_DIR` or `CODEX_HOME`. API keys in the daemon's environment are not passed on, and a subscription login that reports API-key authentication is refused.
- Claude loads project settings and `CLAUDE.md`, so allow rules committed to a repository apply. User-level Claude settings are not loaded. A repository only has to be in the projects folder to be offered, so start sessions only in ones you trust.
- Claude runs in its default permission mode, Codex as `untrusted` with a `workspace-write` sandbox. `--permission` can change this per login, locally on the machine.
- Each session can be set to Ask, Allow edits (file edits in the project) or Allow everything. Allow everything runs every command as the daemon's OS user without asking, and for Codex without a sandbox. Anyone who controls the account or the hub can choose it, and nothing on the machine prevents that. New sessions start from the login's default, normally Ask. Questions, plans and Claude deny rules still apply. Changes are audited, take effect during a running turn, and do not follow a session to another login or machine.
- A session without a project starts in the home directory, and several can run there at once. Claude can read everything below the folder it starts in without asking, which here includes files such as `~/.ssh`; Codex can do that in any session. Allow edits leaves out everything with a hidden file or folder in its path, such as `~/.bashrc` or `~/.ssh`: those edits are still asked about. Claude settings and `CLAUDE.md` in the home directory are not loaded, and Codex always asks as `untrusted`, whatever `--permission` says.
- A project can set the permission its new sessions start with, including Allow everything. It is filled in on the new-session page, where it is visible before sending, and does not carry over to another machine, or to another login when the project names one. Changes are in the audit log. Projects are private to their owner.
- A project's setup command runs in each new worktree as the daemon's OS user, without asking and outside the agent's sandbox, whatever the session's permission. Only the project's owner can set it, and changes are in the audit log. Its output is part of the conversation. The files to copy must be regular files inside the project, without links, and existing files are not overwritten; the agent can read the copies, including secrets in a file such as `.env`.
- The Worktrees page lists, to everyone with access to a machine, the worktrees there that JibJarb or its agents made, that a session works in or that a project starts in. Of the others, only their number is shown. Opening it runs `git fetch --prune` in the repositories of those it lists. Of sessions that belong to others, only whether one uses a worktree is shown. Deleting one follows the rules below; it is also refused if a project starts its sessions in it. The sessions of the person who deletes it are archived, and a message to one makes the worktree again, which runs the setup command again. Everyone with access to the machine can also rename those made by JibJarb.
- While a turn runs in a repository, the daemon lists its branches and worktrees every few seconds and notes which are new, to show what agents make by themselves. It also reads which branch each known folder is on. Commands of the agent that mention Git are kept in the daemon's private folder until the turn ends, to tell sessions in the same repository apart. Which session made something is shown only to its owner, who can also read the uncommitted changes in such a worktree. The descriptions of running subagents go to the hub with the session.
- Deleting a branch on the Branches page also deletes the worktree that has it checked out, including one made outside JibJarb, with its ignored files. Uncommitted changes need a confirmation that shows how many there are; if the number has changed since, nothing is deleted. Locked worktrees and the repository's own folder are refused. Each deletion is in the audit log.
- An agent can ask to start sub-sessions, through a tool that talks to the daemon over a socket in the daemon's private folder, for the length of a turn. The daemon asks the user, showing every task, unless the session is set to Allow everything; then up to 20 agents can start without anyone being asked. They get the login, model and permission of the parent, and cannot start others. The parent can message them without asking, which is the agent's own text and not the user's; the conversation marks it.
- The work of sub-sessions is committed without running hooks or signing, leaving out new files that look like credentials, and merged only into a parent that has a worktree of its own. A sub-session's worktree and branch are deleted without asking, but only when every commit is in the parent's branch and nothing is uncommitted; ignored files in it are lost. Starting, merging and deleting are in the audit log. Results go to the parent as text written by other agents, so a sub-session that was misled by something it read can mislead the parent.
- A terminal is a shell as the daemon's OS user, outside any agent, sandbox or approval, for everyone with access to the machine. It adds no power that access did not already give, but anyone who takes over a signed-in browser can use it directly. Each person only reaches their own terminal in the app; people who share a machine share its OS user. Losing access ends the terminal and everything started in it, also if the hub or machine was away at the time; signing out only hides it. Opening a new one is in the audit log, what is typed and shown is not: it passes through the hub without being stored, and the last 200,000 to 400,000 characters of output are kept in the daemon's memory. Output is not redacted. API keys from the daemon's environment are not in it, but the shell reads the user's own profile files.
- A schedule starts sessions without anyone present, with the access its owner has at that moment. Signing out does not stop it; removing access to the machine does, and access through a group ends when the group membership the hub last saw expires. With Allow everything, commands run unattended. Creating, changing and deleting a schedule is in the audit log.
- Opening a project's branches runs `git fetch --prune`, and deleting one on the remote runs `git push`, both with the Git credentials of the daemon's OS user and without running hooks. Only the commits shown to the user are deleted; if a branch has moved since, it is refused. Deletions are in the audit log with their commit ids.
- Everyone with access to a machine sees the plan and used limits of the logins on it. The hub gets no account name or address for this, only a hash that is the same wherever the account is signed in. Someone who already knows the address and organization could recognize it.
- Each turn runs in a process of its own, as the daemon's OS user, which the daemon reaches over a socket in its private folder. It is recorded in the daemon's database before it starts, with its process ID and start time, so that a number used again is never mistaken for it. At its start and every minute, the daemon compares the record with what runs: a turn whose process is gone is reported as interrupted, and processes of a turn that is over are stopped. It only touches processes that carry the mark of its own data folder.
- A turn goes on while the daemon is away, for at most 15 minutes. Then it ends itself and everything it started. Until the daemon is back, nobody can stop it from the app, and removed access takes effect only then. On the machine, `systemctl --user stop 'jibjarb-turn-*.scope'` ends all turns.
- When a turn ends, processes it started are terminated, found by an inherited `SESSIONS_RUN_ID` and, under systemd, by the group of the turn, which also holds processes that clear their environment. Without systemd, those escape.
- After a turn was cut short, the hub sends the agent a message to continue, without asking and with the permission the session has. The conversation marks it as not written by the user.
- Attached files that are not images are stored on the hub as they are and only ever offered as a download, never opened as a page. On the machine they are in the daemon's private data folder (`files/`, by session), readable by everything that runs as its OS user. Claude may read, and with Allow edits change, the folder of its own session without asking. The daemon deletes it once the session has not worked for 30 days; deleting the session on the hub does not. Files are not scanned, and an agent can be misled by what is in them.
- Images an agent shows are copied to the hub without a separate approval, readable only by the session's owner. By path, the daemon reads only regular image files, checked by content, inside the project (the home directory without one) or the temporary folder, also after symlinks. Remote images are never loaded. Redaction does not apply to what a picture shows.
- Redaction of credentials in output is pattern-based and best effort.

## Updates

A daemon installs whatever client its own hub serves, without asking, over the same HTTPS origin it is enrolled with. Whoever controls the hub can therefore run code as the daemon's user. The checksum guards against incomplete or mismatched downloads, not against a malicious hub. A version that does not start is not installed.

## Connections

The daemon opens one outbound WebSocket. Its 256-bit credential is generated locally, stored with mode 0600, and only a hash reaches the hub. Pairing codes last five minutes and work once. Events are journaled on the machine until the hub confirms them, and a run whose machine is unreachable is shown as unknown, never as finished.
