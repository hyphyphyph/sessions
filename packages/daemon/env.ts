import { execFile } from 'node:child_process'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import type { LocalProfile } from './config.ts'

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
export function exec(cmd: string, args: string[], env: Record<string, string>, cwd = '/', timeout = 20_000): Promise<{ code: number; out: string }> {
  return new Promise((ok) => execFile(cmd, args, { env, cwd, timeout, maxBuffer: 1_000_000 }, (e: any, out) => ok({ code: e ? (typeof e.code === 'number' ? e.code : e.code === 'ENOENT' ? 127 : 1) : 0, out: String(out) })))
}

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
