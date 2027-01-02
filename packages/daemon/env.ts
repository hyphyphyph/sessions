import { execFile } from 'node:child_process'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { basename } from 'node:path'
import { DATA_DIR, type LocalProfile } from './config.ts'

const KEEP = ['HOME', 'PATH', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'TMPDIR', 'SSH_AUTH_SOCK', 'XDG_RUNTIME_DIR', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'SSL_CERT_FILE', 'NODE_EXTRA_CA_CERTS']
/** Child environments are built from an allowlist, so API keys or another login's variables can never leak in. */
export function baseEnv(): Record<string, string> {
  const e: Record<string, string> = { TERM: 'dumb' }
  for (const k of KEEP) if (process.env[k] !== undefined) e[k] = process.env[k]!
  return e
}
export function profileEnv(p: LocalProfile, runId?: string): Record<string, string> {
  return { ...baseEnv(), [p.adapter === 'claude' ? 'CLAUDE_CONFIG_DIR' : 'CODEX_HOME']: p.configDir, ...(runId ? { SESSIONS_RUN_ID: runId } : {}) }
}
/** Marks what belongs to this installation, so that the daemon can find leftovers of its own and never touches anything else. */
export const OWNED = { SESSIONS_OWNER: DATA_DIR }
export function exec(cmd: string, args: string[], env: Record<string, string>, cwd = '/', timeout = 20_000): Promise<{ code: number; out: string; err: string }> {
  return new Promise((ok) => execFile(cmd, args, { env, cwd, timeout, maxBuffer: 1_000_000 }, (e: any, out, err) => ok({ code: e ? (typeof e.code === 'number' ? e.code : e.code === 'ENOENT' ? 127 : 1) : 0, out: String(out), err: String(err) })))
}

/** Names one process for good: a number alone is used again after it has ended. */
export function procId(pid: number): string | null {
  try {
    const f = readFileSync(`/proc/${pid}/stat`, 'utf8').split(/\) (?!.*\) )/s)[1]!.split(' ')
    return 'ZX'.includes(f[0]!) ? null : readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() + ':' + f[19]
  } catch { return null }
}
/** Everything of this installation that runs for a turn: its process (`host`) and what that has started. */
export function owned(): { pid: number; run: string; host: boolean }[] {
  const tag = `SESSIONS_OWNER=${DATA_DIR}`, uid = process.getuid!(), found: { pid: number; run: string; host: boolean }[] = []
  for (const d of readdirSync('/proc')) {
    if (!/^\d+$/.test(d) || Number(d) === process.pid) continue
    try {
      if (statSync('/proc/' + d).uid !== uid) continue
      const e = readFileSync(`/proc/${d}/environ`, 'utf8').split('\0'); if (!e.includes(tag) || !procId(Number(d))) continue
      const of = (k: string) => e.find((x) => x.startsWith(k + '='))?.slice(k.length + 1), host = of('SESSIONS_TURN'), run = host ?? of('SESSIONS_RUN_ID')
      if (run) found.push({ pid: Number(d), run, host: !!host })
    } catch { /* exited while scanning */ }
  }
  return found
}
/** In the process of a turn: its systemd group, which also holds programs that have cleared their environment.
 *  Only the one made for it: a daemon that was started by an agent is in the group of that agent's turn, which must not end with a turn of this one. */
let group: string | undefined
export function useGroup(unit: string) { try { const g = readFileSync('/proc/self/cgroup', 'utf8').match(/^0::(.*)$/m)![1]!; if (basename(g) === unit) group = `/sys/fs/cgroup${g}/cgroup.procs` } catch { /* no groups here */ } }

/** Every process started for a run inherits SESSIONS_RUN_ID, so children are found even after they detach. */
export function runProcesses(runId: string): number[] {
  const tag = Buffer.from(`SESSIONS_RUN_ID=${runId}\0`), uid = process.getuid!(), found: number[] = []
  for (const d of readdirSync('/proc')) {
    if (!/^\d+$/.test(d) || Number(d) === process.pid) continue
    try {
      if (statSync('/proc/' + d).uid !== uid || !readFileSync(`/proc/${d}/environ`).includes(tag)) continue
      if (/^\d+ \(.*\) [ZX]/s.test(readFileSync(`/proc/${d}/stat`, 'utf8'))) continue
      found.push(Number(d))
    } catch { /* exited while scanning */ }
  }
  if (group) try { for (const p of readFileSync(group, 'utf8').split('\n').map(Number)) if (p && p !== process.pid && !found.includes(p) && procId(p)) found.push(p) } catch { /* gone */ }
  return found
}
/** Terminates everything belonging to a run and confirms it is gone. */
export async function quiesce(runId: string, graceMs = 2500): Promise<{ stopped: number; remaining: number }> {
  const first = runProcesses(runId)
  let left = first
  for (const p of left) try { process.kill(p, 'SIGTERM') } catch { /* gone */ }
  for (const end = Date.now() + graceMs; left.length && Date.now() < end;) { await new Promise((r) => setTimeout(r, 60)); left = runProcesses(runId) }
  for (let i = 0; left.length && i < 20; i++) {
    for (const p of left) try { process.kill(p, 'SIGKILL') } catch { /* gone */ }
    await new Promise((r) => setTimeout(r, 60)); left = runProcesses(runId)
  }
  return { stopped: first.length, remaining: left.length }
}
