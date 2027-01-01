import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, readlinkSync } from 'node:fs'
import { userInfo } from 'node:os'
import { StringDecoder } from 'node:string_decoder'
import { TERM_WINDOW, type ToDaemon, type ToHub } from '../protocol/index.ts'
import { baseEnv, quiesce } from './env.ts'

const KEEP = 200_000, MAX = 20
type Size = { cols: number; rows: number }
type Term = { tag: string; p: ChildProcess; /** The recent output, to draw the screen again. */ past: string; watched: boolean; /** Sent and not drawn yet. */ ahead: number; size: Size; shell?: number; tty?: string; input: number }

/** `script` is on practically every Linux and gives a real terminal, so nothing has to be compiled on the machine. */
export const terminalSupport = (() => {
  let known: { sudo: boolean } | undefined, asked = false
  return () => {
    if (!asked) { asked = true; try { if (execFileSync('script', ['--version'], { stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }).includes('util-linux')) known = { sudo: !/^NoNewPrivs:\s*1/m.test(readFileSync('/proc/self/status', 'utf8')) } } catch { /* not there */ } }
    return known
  }
})()
/** The fields of a process after its name: state, parent, group, session, terminal, and the group in the foreground. */
const stat = (pid: number | string) => { try { return readFileSync(`/proc/${pid}/stat`, 'utf8').split(/\) (?!.*\) )/s)[1]!.split(' ') } catch { return null } }

/** One shell for each person. It stays when the browser goes away, until it is closed, ends, or the daemon stops. */
export class Terminals {
  send: (m: ToHub) => void = () => {}
  private all = new Map<string, Term>()

  open(owner: string, size: Size, home: string): { created: boolean } {
    const had = this.all.get(owner), t = had ?? this.start(owner, size, home)
    t.watched = true; t.ahead = t.past.length; t.p.stdout!.resume()
    this.send({ t: 'term', owner, data: t.past, reset: true, fresh: !had })
    if (had) { // a program that draws the whole screen does so again when the size changes
      if (this.program(t)) this.fit(t, { cols: size.cols, rows: Math.max(1, size.rows - 1) })
      this.fit(t, size)
    }
    return { created: !had }
  }
  private start(owner: string, size: Size, home: string): Term {
    if (!terminalSupport()) throw new Error('This machine has no `script` command from util-linux, which a terminal needs.')
    if (this.all.size >= MAX) throw new Error('Too many terminals are open on this machine.')
    const tag = 'terminal-' + randomUUID(), sh = process.env.SHELL || userInfo().shell || '/bin/sh'
    const p = spawn('script', ['-qfec', `stty sane rows ${size.rows} cols ${size.cols}; exec "$SHELL" -l`, '/dev/null'], { cwd: home, env: { ...baseEnv(), SHELL: existsSync(sh) ? sh : '/bin/sh', TERM: 'xterm-256color', COLORTERM: 'truecolor', SESSIONS_RUN_ID: tag }, stdio: ['pipe', 'pipe', 'ignore'] })
    const t: Term = { tag, p, past: '', watched: false, ahead: 0, size, input: Date.now() }, text = new StringDecoder('utf8')
    this.all.set(owner, t)
    p.stdin!.on('error', () => {})
    p.stdout!.on('data', (d: Buffer) => {
      const data = text.write(d); if (!data) return
      t.past += data; if (t.past.length > KEEP * 2) { const cut = t.past.slice(-KEEP); t.past = cut.slice(cut.indexOf('\n') + 1) }
      if (!t.watched) return
      this.send({ t: 'term', owner, data }); t.ahead += data.length
      if (t.ahead > TERM_WINDOW) p.stdout!.pause() // the program waits until the browser has caught up
    })
    let over = false
    const end = (code: number | null) => { if (over) return; over = true; if (this.all.get(owner) === t) this.all.delete(owner); if (t.watched) this.send({ t: 'term_end', owner, code }) }
    p.on('error', () => end(null)); p.on('close', (code) => end(code))
    void this.find(t)
    return t
  }
  /** The shell and its terminal, which exist a moment after the start. */
  private async find(t: Term) {
    for (let i = 0; i < 200 && t.p.exitCode === null; i++) {
      try {
        const pid = Number(readFileSync(`/proc/${t.p.pid}/task/${t.p.pid}/children`, 'utf8').trim().split(' ')[0]), tty = pid ? readlinkSync(`/proc/${pid}/fd/0`) : ''
        if (tty.startsWith('/dev/pts/')) { t.shell = pid; t.tty = tty; this.fit(t, t.size, true); return }
      } catch { /* not yet */ }
      await new Promise((r) => setTimeout(r, 15))
    }
  }
  private sizing: Promise<unknown> = Promise.resolve()
  private fit(t: Term, size: Size, always = false) {
    if (!always && size.cols === t.size.cols && size.rows === t.size.rows) return
    t.size = size; if (!t.tty) return
    // In order, or the last one to finish would win.
    this.sizing = this.sizing.then(() => new Promise<void>((ok) => { const p = spawn('stty', ['-F', t.tty!, 'rows', String(size.rows), 'cols', String(size.cols)], { stdio: 'ignore' }); p.on('error', () => ok()); p.on('close', () => ok()) }))
  }
  /** Whether something other than the shell itself has the terminal. */
  private program(t: Term) { const s = t.shell && stat(t.shell); return !!s && Number(s[5]) > 0 && Number(s[5]) !== t.shell }

  handle(m: Extract<ToDaemon, { owner: string }>) {
    const t = this.all.get(m.owner); if (!t) return
    if (m.t === 'term_in') { t.input = Date.now(); t.p.stdin!.write(m.data) }
    else if (m.t === 'term_size') this.fit(t, { cols: m.cols, rows: m.rows })
    else if (m.t === 'term_seen') { t.ahead = Math.max(0, t.ahead - m.n); if (t.ahead < TERM_WINDOW / 4) t.p.stdout!.resume() }
    else if (m.t === 'term_leave') this.leave(t)
    else this.hangUp(t)
  }
  private leave(t: Term) { t.watched = false; t.ahead = 0; t.p.stdout!.resume() }
  /** The hub is gone, so nobody is looking. */
  leaveAll() { for (const t of this.all.values()) this.leave(t) }
  /** Like closing a terminal window: what was made to survive that, such as tmux, does. */
  private hangUp(t: Term) {
    this.drain(t); try { if (t.shell) process.kill(t.shell, 'SIGHUP') } catch { /* gone */ }
    setTimeout(() => { if (t.p.exitCode === null && t.p.signalCode === null) t.p.kill('SIGKILL') }, t.shell ? 1000 : 0).unref() // takes the terminal away from a shell that stays
  }
  private drain(t: Term) { t.ahead = 0; t.p.stdout!.resume() }
  private async kill(owner: string, t: Term) { this.drain(t); await quiesce(t.tag, 500); if (t.p.exitCode === null && t.p.signalCode === null) t.p.kill('SIGKILL'); if (this.all.get(owner) === t) this.all.delete(owner) }
  async keep(owners: string[]) { await Promise.all([...this.all].filter(([o]) => !owners.includes(o)).map(([o, t]) => this.kill(o, t))) }
  /** Something would be lost by restarting: a program in the foreground, a job in the background, or someone typed just now. */
  busy() {
    if (!this.all.size) return false
    for (const t of this.all.values()) if (Date.now() - t.input < 2 * 60_000 || this.program(t)) return true
    const shells = new Set([...this.all.values()].map((t) => t.shell))
    return readdirSync('/proc').some((d) => { if (!/^\d+$/.test(d) || shells.has(Number(d))) return false; const s = stat(d); return !!s && shells.has(Number(s[3])) && !['Z', 'X'].includes(s[0]!) })
  }
}
