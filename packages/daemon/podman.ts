import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { DATA_DIR } from './config.ts'
import { baseEnv, exec } from './env.ts'

/** Podman is always used through its socket, which systemd serves. The daemon itself may not gain privileges, and Podman without root needs that to start. */
const SOCKET = process.env.SESSIONS_PODMAN ?? join(process.env.XDG_RUNTIME_DIR ?? `/run/user/${process.getuid!()}`, 'podman/podman.sock')
/** All that `podman` is given. */
export const podmanArgs = (a: string[]) => ['--url', 'unix://' + SOCKET, ...a]
export const podman = (a: string[], timeout = 60_000) => exec('podman', podmanArgs(a), baseEnv(), '/', timeout)
export const spawnPodman = (a: string[], o: SpawnOptions = {}): ChildProcess => spawn('podman', podmanArgs(a), { cwd: '/', env: baseEnv(), ...o })
/** What is missing, or null. */
export async function trouble(): Promise<string | null> {
  if ((await exec('podman', ['--version'], baseEnv())).code) return 'Podman is not installed. Install it with the package manager of the machine.'
  if (!existsSync(SOCKET)) return 'Podman is not reachable. On the machine, run: systemctl --user enable --now podman.socket'
  const r = await podman(['info', '--format', '{{.Host.Security.Rootless}}'], 15_000)
  return r.code ? 'Podman does not answer. On the machine, run: podman info' : r.out.trim() === 'true' ? null : 'Podman runs as root there. JibJarb only uses it without root.'
}
/** The label on everything made here. It names the data folder, so that installations on one machine leave each other alone. The uninstaller looks for it too. */
export const OWNER = 'jibjarb.data'
/** The container of a session. Only tests have two machines with one Podman, where a session that moves would have the same name twice. */
export const nameOf = (thread: string) => `${process.env.SESSIONS_BOX_NAME ?? 'jibjarb-'}${thread}`
/** What stays when the container goes: `home` with the repositories, and `talk` with the conversations. */
export const dirOf = (thread: string) => join(DATA_DIR, 'boxes', thread)
