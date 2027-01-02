# Boxes

A session runs in a **box**, a Podman container of its own, or **directly on the machine**, as all did before. The project says which (`place`). New projects use boxes. Projects from before stay on the machine.

Everything here was tried with Podman 6.2 and real Claude Code before it was written down.

## Words

- **Box**: the container of one session. It can be deleted and made again at any time.
- **Home**: what stays, in `DATA_DIR/boxes/<thread>`: `home` is mounted at `/home/agent` and holds the repositories, `talk` holds the conversations of the agents.
- **System session**: one without a project that works directly on the machine, in the home directory (`HOME`). One without a project in a box has no repositories.
- **Direct**: a user may run things directly on a machine. Administrators with access to it always may; others need a row in `direct_runs`.

## How a session names its box

Before it exists, the checkout in `Target` is `BOX`. The hub stores `boxOf(threadId)` as `checkout_id` and `BOX_HOME` as path in the segment, `worktree` false, `branch` null. It sends `run.start` with that checkout and a `BoxSpec`. `inBox()` gives the thread back. A project for boxes has `checkout_id` `box:<its own id>`, the same as `key`, and an empty path.

## The container

- Always through `podman.ts`, never with `podman` directly: the daemon has `NoNewPrivileges`, with which rootless Podman cannot start by itself.
- `run -d --init --userns keep-id --security-opt no-new-privileges --cap-drop ALL`, with limits for memory and processes, `sleep infinity` as command, and labels for the installation (`DATA_DIR`) and the thread. Never touch a container without our label.
- `keep-id` makes files in the home belong to the daemon's user, and processes in the box have that user's id on the host. So the scan of `/proc` in `env.ts` (`quiesce`) finds and ends them, if `SESSIONS_RUN_ID` is given to them with `exec -e`. Killing the `podman exec` client does NOT end the process in the box.
- All logins allowed by `logins` are in every box, and each turn says which one it uses. Each login's folder is mounted as a folder, never only its file: programs replace that file when a login renews itself. Over `projects` in each Claude login the one `talk` folder of the session is mounted, so a login can be changed without copying, and no box sees the conversation of another. Claude needs `--allow-account-switch` for that (the `carried` flag). Codex needs the same for its own folders.
- Never mounted: the daemon's settings and credential, its database, the Podman socket, the user's home.
- How Git in the box reaches repositories is in [access.md](access.md). Name and email come from the Git settings of the daemon's user. Repositories are cloned inside the box, never on the host. What is in a box is not trusted: the daemon must not run Git of the host in a folder a box can write to, because its config and hooks can run commands. It runs Git inside the box.

## Terminal

`script` on the machine gives the terminal, and in it `podman exec -it` leads into the box, so the image needs nothing but a shell. Ending that `podman` does not end the shell, so it is found by `SESSIONS_RUN_ID`, like all that runs in a box. Podman holds back the first of its detach keys, Ctrl+P by default, and an empty `--detach-keys` is ignored over the socket, so these are keys that nobody types. A terminal that is looked at, was typed in during the last two minutes, or has a program running keeps the box from stopping. Moving the box ends it.

## Previews

`https://<port>-<name>.<PREVIEW_HOST>`, one label, where `name` is unique to the session. Never under the address of the app: a page there could act as the user. Without `PREVIEW_HOST` there are none. Only the owner of the session sees them, through a cookie of that preview address alone, which the app gives out with a link that works once. The hub passes the connection on with the `pipe_*` frames; the daemon reaches the port with `podman exec -i` and a small program in the box, so nothing is published on the host.

## Requests

| Request | |
|---|---|
| `POST /projects` | `{machineId, checkoutId}` for a folder, or `{machineId, name, repos, image?}` for boxes |
| `PUT /projects/:id` | also `place`, `repos`, `image`, `logins`, all optional |
| `GET /projects/:id/key` | `{publicKey}`, to add at GitHub or elsewhere |
| `POST /threads` | `target.checkoutId` is `box`; `projectId` or null |
| `POST /threads/:id/box/stop` | |
| `DELETE /threads/:id` | 409 with `{error, repos}` if the box has work that is nowhere else, unless `?force=1` |
| `GET`, `POST /machines/:id/access` | each user has `direct`; `{userId, direct: boolean}` changes it, for administrators |

Types are in `packages/protocol/index.ts`. Inventory has `boxes`, with the repositories and ports of each running box. `ThreadSummary` has `box` and `preview`, `MachineView` has `direct`, `ProjectView` has `place`, `repos`, `image` and `logins`.

## Not in the first version

Sub-sessions from within a box (Claude's own subagents work), and containers inside a box. Each is refused with a plain sentence, never silently ignored.
