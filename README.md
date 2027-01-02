# JibJarb

Run Claude Code and Codex on your own Linux machines and pick the conversation up from any browser. One self-hosted hub, one small daemon per machine, your existing subscriptions. Apache-2.0.

At every prompt you see the machine, provider and login that will receive it. JibJarb never switches login by itself.

The app used to be called Sessions. With the update to the new name, each machine replaces the `sessions` command and service by `jibjarb` on its own. The settings folder becomes `~/.config/jibjarb`; `~/.config/sessions` stays as a link to it, because turns that are running and older versions use that path. The data folder `~/.local/share/sessions` and branches keep their names, since conversations and worktrees are bound to them, and so do the `SESSIONS_` variables.

## Try it locally

Needs Node 24+, pnpm and git. No Docker, database or identity provider required.

    pnpm install && pnpm dev

This starts a throwaway hub, sign-in page and two daemons with **simulated** providers.

## Deploy the hub

1. Register a confidential client with your OpenID provider. Authorization code flow, PKCE S256, callback `https://YOUR_HOST/auth/callback`, optional back-channel logout `https://YOUR_HOST/auth/backchannel-logout`. Add a `groups` claim if you want group-based access.
2. `cp deploy/.env.example deploy/.env && chmod 600 deploy/.env`, then fill it in.
3. `docker network create edge` if you do not have a shared proxy network yet. Attach your Caddy to it and add `deploy/Caddyfile.example`.
4. `docker compose -f deploy/compose.yaml up -d --build`

CI publishes the hub image for amd64 and arm64. To use it instead of building, set `HUB_IMAGE=ghcr.io/hyphyphyph/sessions:main` in `deploy/.env`, then run `docker compose -f deploy/compose.yaml pull hub` and step 4 without `--build`. While the package is private, `docker login ghcr.io` first with a token that has `read:packages`.

**Previews** are optional. They show what listens on a port in a box, each at an address of its own, `https://<port>-<name>.preview.example.com`. Set `PREVIEW_HOST=preview.example.com` in `deploy/.env`, add a DNS record for `*.preview.example.com` that leads to the same proxy, and the second part of `deploy/Caddyfile.example` for the certificates. The names are not below the address of the app, because a page there could act as you. Without `PREVIEW_HOST` there are no previews.

**GitLab, Forgejo and Gitea** need no setup, also on servers of your own: each person connects their account in the Git settings with an access token. An address in a private network has to be connected by an administrator first.

**GitHub** is optional. With it, people choose repositories from a list, and boxes get access to exactly those of their project, without any keys. Without it, boxes use SSH keys, which work with any host.

1. As an administrator, open the Git settings and set up GitHub. This registers a GitHub App of your own, for your account or an organization where you may do that, with everything filled in. Only its name can need a change, because names are unique at GitHub.
2. Each person connects GitHub there, and installs the app on the accounts whose repositories they want to use. For an organization, its owners may have to agree.

The browser has to reach both the hub and GitHub, and the hub has to reach `github.com` and `api.github.com`; GitHub never calls the hub. For GitHub Enterprise set `GITHUB_URL` in `deploy/.env`. To start over, remove the app in the settings, which disconnects everybody, and delete it at GitHub too. Keep `SESSION_SECRET`: with another one, all SSH keys and connections have to be made again. See [Git access](docs/security.md#git-access) for what the hub holds then.

Migrations run at start. Back up with `deploy/backup.sh`, restore with `deploy/restore.sh FILE --yes`. Upgrade by pulling, then repeating step 4. Machines follow by themselves: each daemon installs the version its hub serves and restarts by itself. Running turns go on meanwhile, on the version they started with; only a terminal in use is waited for. Where systemd cannot give each turn a group of its own, the restart waits until no turn is running. The app shows a message meanwhile, with instructions for daemons that cannot (older ones, or those not run by the installed systemd service).

## Add a machine

As the unprivileged user that should run the agents (Node 24+, npm, git, and the provider CLIs):

    curl -fsSL https://YOUR_HOST/download/install.sh | sh
    jibjarb enroll https://YOUR_HOST
    jibjarb profile add personal --adapter claude
    jibjarb login personal
    jibjarb profile add work --adapter claude
    jibjarb login work
    jibjarb doctor --live
    systemctl --user enable --now jibjarb
    loginctl enable-linger

For [boxes](#boxes) the machine also needs Podman, without root, and the service `podman.socket` of that user. Boxes were tried with Podman 6.2; a much older one, as in Debian 12 or Ubuntu 24.04, may not be enough. The installer turns the socket on if Podman is there, and otherwise says which commands to run on Debian, Ubuntu, Fedora or Arch. Only those need root. Without Podman everything else works, and sessions run directly on the machine. An update turns the socket on again; to keep it off, run `systemctl --user mask podman.socket`.

Enter the code from `enroll` under Machines, Add machine. An existing login directory can be reused with `--dir ~/.claude`. Codex works the same way with `--adapter codex`. Remove the daemon with `curl -fsSL https://YOUR_HOST/download/uninstall.sh | sh`. It also removes the containers and the image of its boxes, but not what is in their homes: it says where they are. Git repositories in the home directory, or one folder deeper such as `~/code/outboard`, show up as projects by themselves. Hidden folders and links are skipped. Use `jibjarb project folder ~/code` to look, and create new projects, somewhere else, and `jibjarb project add PATH` for a single project outside that folder. New project, on the new-session page, asks for a name, makes the folder and runs `git init`. The location is where the last one went, or else where most projects are; Change lets you go to another folder or make one.

**Add a login** under Machines writes the commands for another account. Logins and projects can be added or removed while the daemon runs; it picks up the change within a few seconds.

The menu beside the message box sets what a session may do without asking: Ask, Allow edits or Allow everything. The last one runs every command as the daemon's user without a prompt. See [the trust model](docs/security.md).

Access to a machine means shell access as that user, for those who may run things directly on it. A box holds an agent back from the rest of the machine, but not from the logins in it. For people who do not trust each other, use a separate OS account or container per person, each with its own daemon.

## Boxes

A session of a new project runs in a **box**: a Podman container of its own, with its own copy of the repositories. Agents in different boxes do not get in each other's way, and an agent sees only what is in its box, not your home directory or other sessions. Projects from before boxes stay directly on the machine.

- **What is in it.** Debian with Git, Node, pnpm, Python, uv, compilers, the usual tools, and all that Chromium needs for screenshots. An agent can install more without root: `npm install -g`, `pnpm add -g`, `pip install` and `uv tool install` put it in its home. There is no `sudo`, so packages of Debian cannot be added; for those, name an image of your own in the project. It needs at least Node, Git, an SSH client and bash, and has to work for any user without root. Browsers are not in the image, because each version of Playwright wants its own: `npx playwright install chromium` gets it, without `--with-deps`.
- **What stays.** The container can be deleted and made again at any time. The home stays, in `~/.local/share/sessions/boxes`, with the repositories and the conversations. Deleting a session deletes its box. If that has work that is nowhere else, such as commits that were not pushed, you are asked first.
- **Several repositories.** A project can have more than one. Each box gets a clone of all of them, next to each other, so one session can change a program and its library together.
- **Private repositories.** For GitHub, connect it in the Git settings and choose the repositories, see [above](#deploy-the-hub). For any other host, or without that, you have one SSH key, the same on every machine: add its public half, shown in the Git settings, to your account there, and use the SSH address of the repository, such as `git@gitlab.com:you/app.git`. A project can have a key of its own instead, to limit what its boxes reach, for example as a deploy key with write access if agents should push. GitHub takes a deploy key for one repository only. Keys that machines made for projects before keep working. Boxes can use the key, but not read it, and the SSH keys of the machine are not in them.
- **Logins.** All logins of the machine are in every box, so that a session can change between them, unless the project names the ones it may have.
- **Previews.** When a program in a box listens on a port, such as a development server, you can open it in the browser. Only the owner of the session can. This needs `PREVIEW_HOST`, see above.
- **Directly on the machine.** A project can also work in a folder of the machine, as all did before, and a session without a project can work in the home directory. Administrators with access to the machine may always do that. Others only if an administrator allows it for that machine, because it is the same as a shell there.
- **The first box takes a few minutes**, because each machine builds the image itself: about two and a half minutes and 1.2 GB where we measured. An update that changes the image builds it again.
- **Not possible yet:** sub-sessions from within a box (the subagents of Claude work), moving a box to another machine, and containers inside a box.

## Writing a message

- Paste, drop or attach up to 6 files, 12 MB together. They are stored on the hub with the conversation. The model sees images directly (PNG, JPEG, WebP, GIF; 4 MB each). Any other file (10 MB) is saved on the machine, outside the project, and the agent gets its path; what it can open depends on the agent and the programs there. It can go back to the file in later turns, until the session has not worked for 30 days. When a session continues on another machine, its files do not go along: attach them again.
- Images the agent shows appear in the conversation; click one to enlarge it. This covers images returned by tools, such as screenshots, and `![description](path)` for files in the project or the temporary folder (8 MB each, 30 per turn). A copy is kept on the hub, so it stays when the file changes. Images from other websites are not loaded.
- The sidebar lists your projects. The one you are in is open; the others take two lines each, with the session that matters most: one that needs you, else one that works, else the latest. Click that line to go there, or the tile with the letters to open the project, which then stays open until you close it. A project opens by itself when a session in it needs your answer. The dot on a tile says what goes on inside: yellow needs you, green works, a green ring works in the background, red has lost its machine. **Hide sidebar** leaves only the tiles.
- A project holds what its sessions start with: machine, folder, login, model and permissions. The **+** next to a project in the sidebar starts a session with these; the cog changes them. A session can use another folder, machine or login and still belongs to its project. Changing the defaults does not affect existing sessions. Unless the project settings name a login, a new session uses the one you chose last, on any device, in any project, or with **Continue on…**. **New project**, below the projects in the sidebar, lists the repositories on the machine to choose from, and can create a new one. A session started from the list of folders goes to the project for that folder, which is added if needed.
- **Worktrees** let several sessions of one project work at the same time. Under **Works in** on the new-session page, choose New worktree: the session gets its own copy of the files on its own branch, made from the branch you pick. Give it a name, or it gets a friendly one such as `brisk-otter`; its folder and its branch, `sessions/brisk-otter`, are called the same. Sub-sessions use the name of their task. Uncommitted changes in the project folder are not in it. Project settings can make this the default, run a setup command in each new worktree, such as `pnpm install`, and copy ignored files such as `.env` into it. The setup is the first step of the session; if it fails, you see why and the agent still starts. These sessions have a branch icon in the sidebar. Schedules always use the project folder.
- **What you asked** stays in one line at the top while you read a long answer. Click it to go to your message; **Jump to latest** brings you back.
- **Sub-sessions** let one session split its work. Ask for it, for example "do these in parallel, with one agent each". The agent proposes the tasks, and after your OK each becomes a session of its own, under the first one in the sidebar, with its own worktree and branch made from the latest commit of the parent. The sidebar shows their number beside the first one; click it to show or hide them all. While they are hidden, the first one says when one works or needs you. You can open each, write to it, stop it or archive it. What one asks is also shown in the parent. Up to four work at a time and the rest wait; the project settings change the number.
  - When all are finished, their work is committed and merged, one after the other, into the branch of the parent, never directly into `main`. The parent gets a message with the results, resolves conflicts, and checks that everything works together. Worktrees and branches that are merged are deleted; the conversations stay. What failed, was stopped or could not be merged is kept.
  - Use a worktree for the parent. If it works in the project folder, nothing is merged there by itself: the agent asks you first.
  - If you stop the parent, the sub-sessions go on, and the results wait until you choose **Merge and continue**. Writing to a sub-session whose worktree is deleted brings the worktree back, made from what the parent has now.
  - Subagents that Claude starts by itself are not sessions. What they do is shown inside their row in the conversation, and how many work now at the top of the session and in the sidebar, also while they run in the background. Those of Codex are not shown.
- **No project**, above the list on the new-session page, runs a session in the home directory of a machine, for work that belongs to no repository. Several can run there at once. Such a session can continue on another machine; only the conversation moves, not files. There is no file search with `@` and no list of changes.
- The branch icon next to a project in the sidebar lists its branches on the machine and on the remote, and which are merged into the default branch, also by squash or rebase where Git can tell. They can be deleted one by one, or all merged ones together. You choose whether to delete on the machine, the remote or both, and get a warning if commits would be lost. A branch that has a worktree is deleted together with it: you see how many uncommitted changes would be lost, and Delete merged leaves out worktrees that have any. The default branch, the branch the project folder is on, and a worktree where a session is working stay.
- The top of a session shows the branch it works on and the name of its worktree. The name opens **Worktrees**, also in the sidebar: the worktrees of each project that JibJarb or its agents made or that a session works in, on all your machines. Worktrees you made yourself for other things are only counted. It shows which are merged, which have uncommitted changes, and which session works in them. The pencil changes what one is called; its folder and branch stay. **Clean up** lists them all and has checked those that are not needed any more: their work is merged and nothing is uncommitted. A session that is still open does not prevent that, unless nothing was committed in it yet. Check or uncheck any of them, or all at once; it says what would be lost. Merged branches go too unless you choose to keep them, and branches that are not merged stay. The sessions are archived, and get a new worktree if you write to them again: from their branch if you kept it, or else from what the project folder has then. Machines that are offline are left out.
- Agents switch branches, and make branches and worktrees, without being asked. The top of a session shows **what is really there**, a few seconds after it happens: the branch its folder is on now, in color when it is not the one the session began on, and for example `3 agents · +1 worktree · +2 branches`. Click it for the list, and for the changes in such a worktree. JibJarb compares what Git has before and during a turn, so it does not matter how the agent did it; what you make by hand in the same repository meanwhile can be counted too. When several sessions work in one repository, something is shown only where their commands tell whose it is. What is deleted disappears from the list. Repositories other than the one the session works in are not watched, and neither are sessions without a project.
- To archive a session, point at it in the sidebar and press the box. On a phone it is in the menu of the session. **Show archived** lists them, and brings them back the same way.
- **Schedules** run a prompt by themselves, on certain days or every few hours, on one or more machines, in a project or without one. Each run is a new session. The hub keeps the time, so no browser has to be open. If a machine is offline or another session is working in the folder, it keeps trying for an hour. The previous session is archived once the next one starts, if it completed and nobody wrote in it; this can be turned off.
- **Usage** in the sidebar has a bar for each account, showing the limit that will stop it first; the name is in the tooltip. Every account has its own color, which also marks its sessions when more than one is in use. Opening it shows how much of its plan limits each account has used and when they reset, for every login on your machines. An account signed in on several machines is listed once. The numbers come from Claude Code and Codex every few minutes, without sending a message. They also appear next to each login when you choose where a session runs.
- `@` finds a file in the project. `/` opens commands. Up arrow in an empty box recalls earlier prompts.
- Shift twice, or Ctrl+K (⌘K), finds sessions by title or content and runs commands. `?` lists the shortcuts.
- Ctrl+E (⌘E) lists recent sessions under their projects, the project used last first, with the previous session picked, so Enter goes back to it. Ctrl+E again goes to the one before that. F2 goes to the next session that needs you. Alt+Enter shows what you can do here, such as allowing, denying, answering or retrying. Esc closes what is open, or goes back to the message box.
- Settings can turn on notifications for when a session needs you or finishes. They work while JibJarb is open in a background tab.
- **Terminal**, next to a machine under Machines, opens a shell there as the daemon's user, in the home directory. It keeps running when you close the page, and is shown again when you come back, also in another browser; each person has one on a machine, shown in one place at a time. **End terminal** closes it. All keys go to the shell except Shift twice, which opens the search; Ctrl+Shift+C copies. `sudo` does not work in it, because the installed service does not allow anything it starts to gain privileges. An update of the daemon waits while a program runs in a terminal or someone typed in the last two minutes, and otherwise ends it. It needs `script` from util-linux, which most Linux systems have.
- **Delete** in the session menu removes its messages and attachments from the hub. Files, worktrees and the agent's own session files on the machine stay, as do existing database backups.
- **Plan** (Shift+Tab) asks for a proposal before anything changes. Model and effort apply to the message you are sending. The models are the ones Claude Code or Codex reports for that login, with the effort levels each supports. The list is refreshed every few minutes.
- You can write while the agent works. It reads the message at its next step, such as after the command that runs now, and goes on in the same turn. Several in a row are fine. Until it has read one, the message is shown above the message box. If the turn stops or fails first, it waits there for you.
- Some messages go out when the turn completes instead, even with the browser closed: commands such as `/compact`, and for Codex a message with another model, effort or mode, which Codex cannot change during a turn.
- Claude can answer while a command or agent it started is still running. The session then says what runs in the background, and you can write at once: the message goes into the same turn, and the background work goes on. **Stop it** ends that work. Codex does not do this: what it leaves running is stopped when its turn ends.
- A turn does not depend on the daemon: it goes on while the daemon restarts, is updated or crashes, and what you missed is shown afterwards. If the turn itself is cut short, for example because the machine rebooted, the agent is told and goes on by itself once the machine is back. It does that once in a row, not after **Stop**, and not if the machine was away for more than an hour. Then the session waits for you.

## Moving a conversation

**Continue on** switches login or machine between turns. Another machine needs a clone of the same Git repository among its projects and the base commit present. Uncommitted changes move into a new worktree; existing checkouts are never touched.

All worktrees are under `~/.local/share/sessions/worktrees` and stay, also when the session is deleted, until you delete them under Worktrees or delete their branch. Only those of sub-sessions are deleted without you, once they are merged. The session can still be read, and gets a new worktree when you write to it.

See [docs/security.md](docs/security.md) for the trust model and [docs/verification.md](docs/verification.md) for what has and has not been tested.
