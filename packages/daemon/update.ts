import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { UpdateState } from '../protocol/index.ts'
import { baseEnv } from './env.ts'
import { clean } from './redact.ts'

const LIB = join(homedir(), '.local/lib/sessions/sessions.mjs')
const hash = (f: string) => { try { return createHash('sha256').update(readFileSync(f)).digest('hex') } catch { return undefined } }

/** Keeps the installed client identical to the one its hub serves. The hub names a build; this installs it, waits for quiet, then restarts. */
export class Updater {
  /** Read at start, before an update can replace the file. */
  readonly build = hash(process.argv[1] ?? '')
  /** Only the service systemd started from the installer's own path: anything else would not come back, or not as the new version. */
  readonly able: boolean
  state?: UpdateState
  private target?: string; private working = false
  constructor(private hub: string, private o: { busy: () => boolean; prepare: () => Promise<unknown>; changed: () => void; restart: () => void }) {
    let own = false; try { own = realpathSync(process.argv[1]!) === realpathSync(LIB) } catch { /* not installed */ }
    this.able = own && process.env.SYSTEMD_EXEC_PID === String(process.pid)
  }
  private set(s?: UpdateState) { this.state = s; this.o.changed() }

  /** Called on every connection. A build that failed is not tried again until someone asks. */
  offer(target: string | undefined, again = false) {
    if (!target || !this.able || this.working) return
    if (target === this.build) { this.target = target; if (this.state) this.set(); return }
    if (this.state?.state === 'failed' && this.target === target && !again) return
    this.target = target; this.working = true
    void this.run(target).catch((e) => { console.error('update failed:', e.message); this.set({ state: 'failed', error: clean(String(e.message)).slice(0, 500) }) }).finally(() => { this.working = false })
  }
  retry() { this.offer(this.target, true) }

  private async run(target: string) {
    if (hash(LIB) !== target) {
      console.log('updating to the version on the hub'); this.set({ state: 'installing' })
      await this.o.prepare()
      const r = await fetch(new URL('/download/install.sh', this.hub), { signal: AbortSignal.timeout(30_000) }).catch((e) => { throw new Error(`The installer could not be downloaded: ${e.cause?.message ?? e.message}`) })
      if (!r.ok) throw new Error(`The hub answered ${r.status} for the installer.`)
      await this.install(await r.text(), target)
      if (hash(LIB) !== target) throw new Error('The installed file is not the version the hub announced.')
    }
    this.set({ state: 'waiting' })
    for (let quiet = 0; quiet < 3;) { await new Promise((ok) => setTimeout(ok, 500)); quiet = this.o.busy() ? 0 : quiet + 1 }
    console.log('restarting into the new version'); this.set({ state: 'restarting' })
    await new Promise((ok) => setTimeout(ok, 300)) // lets the hub hear why the connection ends
    this.o.restart()
  }
  private install(script: string, target: string) {
    const extra = Object.fromEntries(['XDG_CONFIG_HOME', 'DBUS_SESSION_BUS_ADDRESS'].flatMap((k) => process.env[k] ? [[k, process.env[k]!]] : []))
    return new Promise<void>((ok, no) => {
      const p = spawn('/bin/sh', ['-s'], { cwd: homedir(), env: { ...baseEnv(), ...extra, SESSIONS_HUB: this.hub, SESSIONS_BUILD: target }, stdio: ['pipe', 'ignore', 'pipe'], timeout: 300_000 })
      let err = ''
      p.stderr.on('data', (d) => { err = (err + d).slice(-2000) }); p.stdin.on('error', () => {})
      p.on('error', no); p.on('close', (code) => code === 0 ? ok() : no(new Error(err.trim() || `The installer stopped with code ${code ?? 'timeout'}.`)))
      p.stdin.end(script)
    })
  }
}
