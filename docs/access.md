# How boxes reach Git repositories, and move

What a user sets up once works for all their projects, on every machine. Nothing is tied to a machine. Sessions that run directly on a machine use what that machine has, as before.

Tried in a real box before it was written down: an SSH agent made of a few lines of Node in front of `ssh-add` and `ssh-keygen -Y sign`, and Git and `gh` picking up a token that is replaced while the box runs.

## SSH keys, for any host

- Each user has one ed25519 key, made by the hub when it is first needed and sealed with `SESSION_SECRET` in `ssh_keys`. They add the public half to their account on each host. A project can have a key of its own instead, to limit what it reaches; its boxes then do not get the one of the user.
- The process of the turn is the SSH agent. Its socket is in the folder of the box that the daemon writes (`/jibjarb/in`, read-only in the box), named by `SSH_AUTH_SOCK`. It lists keys and signs with them, and refuses everything else. The key itself is never in the box, on the disk of the machine, in a log, or in `turns.spec`.
- Keys that machines made for projects before (`DATA_DIR/keys/<key>`) are offered by the same agent, after the others, so what was set up keeps working. They are no longer mounted. No new ones are made.
- The agent exists while a turn runs, which includes its background tasks. Looking at a box between turns needs no access.

## GitHub

- **App**: an administrator registers JibJarb once as a GitHub App, from a manifest: public (a private one cannot be installed on the organizations of others), webhook inactive, expiring user tokens, permissions `contents`, `pull_requests` and `workflows` to write, `metadata`, `actions` and `checks` to read. The secrets that come back are sealed in `github_app`.
- **User**: authorizes it (web flow, `state` bound to the session, PKCE S256), and chooses repositories where it is installed. Tokens are sealed in `github_users`. Using a refresh token ends the old pair, so only one renewal for a user at a time, in the database and not only in memory.
- **Never trust an `installation_id`** or the name of a repository from the browser. What a user may use is what `GET /user/installations` and `GET /user/installations/{id}/repositories` say with the token of that user, and whether they may push is `permissions.push` there. This is asked again when tokens are made, with a short cache, so that losing access at GitHub ends it here.
- **For a turn** the hub makes installation tokens, only for the repositories of the project (`repository_ids`), one for each installation and right: with `contents:write`, `pull_requests:write` and `workflows:write` where the user may push, and read where not. They last an hour; the process of the turn asks again ten minutes before. Commits carry the user's name from the Git settings as before. Pull requests are opened in the name of the app.
- A token is never given for a repository that is not in the project. A box without a project, or a repository that is not included, falls back to SSH for that address as it was entered.
- **In the box**: `in/github/<owner>/<name>` holds the token of each repository, replaced by renaming. A credential helper in the Git settings reads it by the path of the address (`useHttpPath`), in plain `sh`, as an image of the user may have nothing else. Addresses of these repositories with SSH are rewritten to https by `insteadOf`, only these. `GH_CONFIG_DIR` is `in/gh`, with the token of the first repository with a write token.
- Without access (the hub does not answer, GitHub is down) the turn starts anyway and says so in a notice.

## Other hosts

- Everything with SSH works with the key of the user: GitLab, Gitea, Forgejo, Tangled, or any server.
- **GitLab, Gitea and Forgejo** (`packages/hub/forges.ts`): an account is connected with its address and an access token. The hub finds out what runs there without sending the token. It lists the repositories and adds the SSH key of the user to the account, replaces it when the user makes a new one, and takes it out when the host is disconnected. If the token may not add keys (`read_api` at GitLab), the user adds the key by hand.
- The token never goes into a box, because unlike the tokens of a GitHub App it is not limited to the repositories of the project. It needs `api` at GitLab, and `write:user` with `read:repository` at Gitea and Forgejo.
- A project with a key of its own does not use the one in the account. That key has to be added by hand.
- Where a request really goes is checked when it connects (`packages/hub/outside.ts`), and redirects are not followed. Addresses in a private network only work once an administrator has connected that host, and those where clouds keep their metadata never do. Without https only hosts in the private network are allowed.
- Merge and pull requests there need no token: GitLab makes them from `git push -o merge_request.create`, Forgejo and Gitea from a push to `refs/for/<branch>/<topic>`. The guide in a new box tells the agent, for the hosts of its project.
- Tangled has no documented way for an app to add a key, or to open a pull request by pushing. A push of a branch prints the link to open one.
- `pnpm check:forges` tries all of this with real servers in containers, and `pnpm check:live-forge` with real Claude Code and two machines.

## Moving a box to another machine

- "Continue on" offers every machine with boxes ready and a login the project allows. Source and target have to be online, and no turn may run.
- `box.look` tells the preview the size and what would stay behind, and on the target what there is room for. `box.receive`: the target gets the image if need be, and asks the hub for the box with `GET /api/daemon/moves/<move>` (authorized like the daemon's connection, each once, only by the target of that move). Then the hub tells the source: `box.send` starts the box if needed and packs inside it, with `tar` there, never with a program of the machine: what is in a box is not trusted. It streams with `PUT` to the same address, only by the source. The hub passes the bytes on as they come, with the speed of the slower side, and never stores them. Both sides say size and SHA-256, and the hub compares them before anything changes. If one side fails or the user cancels, `box.drop` tells both, as a connection that only stands still would not.
- The target unpacks in a container that has nothing but the new, empty `home` and `talk`: no network, no login, no key, and all else read-only. They are in `boxes/.move-<move>` until all has arrived, and only then replace what may be there. Links among the folders of the conversations are deleted, because the daemon mounts those by their path.
- There is no limit for the whole, only for silence (2 minutes). A proxy in front of the hub must not store requests first or limit their size. Caddy does neither.
- `tar` is GNU's or the small one of BusyBox, which keeps whole seconds only. Without one the preview says so.
- What goes along: the whole home and the conversations. So all repositories with their unpushed commits, branches, stashes and uncommitted files, and ignored files such as `.env`. Left behind: folders that Git ignores and that can be made again (`node_modules`, `.venv`, `target`, `dist` and so on, which the preview names), and caches in the home. The setup command runs again.
- The same agent goes on with the conversation itself (`native`), another gets the written context, as when the login is changed in a box.
- Until the target has everything the session stays where it is, and a failure at any point leaves it usable there. The box on the source is stopped and kept until a turn has completed on the target, and then deleted. A move back replaces what was left there. Which copy is still to be deleted is a row in `moves`, which outlives the session, so a machine that was offline is told when it is back.

## Settings and losing them

Changing `SESSION_SECRET` makes the sealed keys and tokens unreadable. The user then sees that plainly, and can make a new key and connect again. `GITHUB_URL` and `GITHUB_API_URL` (default github.com) exist for GitHub Enterprise and for tests.

## Requests

| Request | |
|---|---|
| `GET /git` | `GitView` |
| `POST /git/key` | makes a new key for the user, `{publicKey}`; the old one stops working |
| `GET /projects/:id/key` | `{publicKey, own}`: the key its boxes use |
| `POST`, `DELETE /projects/:id/key` | gives the project a key of its own, or takes it away |
| `GET /git/github/repos?q=` | `{repos: GitHubRepo[]}`, the last changed first |
| `DELETE /git/github` | disconnects the user |
| `POST /git/hosts` | `{url, token}` → `{id}`: connects an account at GitLab, Gitea or Forgejo, or replaces its token |
| `DELETE /git/hosts/:id` | disconnects it and takes the key out of the account |
| `POST /git/hosts/:id/key` | tries again to add the key |
| `GET /git/hosts/:id/repos?q=` | `{repos: GitHubRepo[]}`, the last changed first |
| `POST /git/github/app` | administrators: `{organization?}` → `{url, manifest}`, which the page sends to GitHub as a form |
| `DELETE /git/github/app` | administrators: forgets the app |
| `GET /auth/github` | starts connecting; `/auth/github/callback`, `/auth/github/app` and `/auth/github/installed` are where GitHub returns to. All end at `/settings/git` |
| `POST /threads/:id/handoffs` | now also with another machine for a box. `HandoffPreview.inspection` stays null; `box` says how large it is and what stays behind |
