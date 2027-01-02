import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { closeSync, openSync, rmSync, statSync } from 'node:fs'
import { connect, type Socket } from 'node:net'
import { join } from 'node:path'
import type { RpcParams, SubAsk } from '../protocol/index.ts'
import { DATA_DIR, type LocalProfile } from './config.ts'
import { shut } from './access.ts'
import { sweepFiles } from './files.ts'
import { baseEnv, exec, OWNED, owned, procId, quiesce } from './env.ts'
import type { RunRow, Store, TurnRow } from './store.ts'
import { lines, socketAt, tell, type FromTurn, type Hub, type Orders, type Spec, type ToTurn } from './wire.ts'

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))
/** How long a process may take until it can be reached, and after Stop until it is ended by force. */
const PATIENCE = 30_000, LOG = join(DATA_DIR, 'turns.log')
const unitOf = (run: string) => `jibjarb-turn-${run}.scope`
type Turn = { run: RunRow; conn: Socket | null; child?: ChildProcess; stopped: boolean; calls: Map<number, { ok: (d: any) => void; no: (e: Error) => void }>; /** Once it can be reached, or is over. */ met: Promise<void>; meet: () => void; over: Promise<void>; end: () => void }

/** The daemon's side of the turns. Each is carried out by a process of its own, which is recorded before it exists, so after any crash both can be compared: what is recorded and runs is reconnected, what is recorded and gone is reported, and what runs without need is stopped. */
export class Turns {
  private live = new Map<string, Turn>(); private n = 0; private leaving = false
  private hub: Hub = { images: false, background: false, subs: false }
  private askHub: ((runId: string, ask: SubAsk) => Promise<string>) | null = null
  constructor(private store: Store, private onEvent: () => void, private onEnd: () => void) {}

  /** Whether systemd gives each turn a group of its own. Without one, the turns of a service end together with it. */
  private scopes?: Promise<boolean>
  private scoped() { return this.scopes ??= exec('systemd-run', ['--user', '--scope', '--quiet', '--collect', `--unit=jibjarb-probe-${randomUUID()}.scope`, 'true'], this.env(), '/', 5000).then((r) => r.code === 0) }
  private env() { return { ...baseEnv(), ...(process.env.DBUS_SESSION_BUS_ADDRESS ? { DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS } : {}) } }
  /** Turns go on while the daemon restarts. */
  async survive() { return process.env.SYSTEMD_EXEC_PID !== String(process.pid) || await this.scoped() }

  // ---------- what the daemon was asked for ----------
  async start(run: RpcParams<'run.start'>, profile: LocalProfile, c: { id: string; path: string; worktree: boolean }, box?: Spec['box']) {
    const unit = await this.scoped() ? unitOf(run.runId) : null, spec: Spec = { run, profile, worktree: c.worktree, hub: this.hub, carried: !!run.nativeId && this.store.carried(run.nativeId, profile.id), box }
    if (!this.store.begin({ id: run.runId, thread: run.threadId, generation: run.generation, checkout: c.id }, { path: c.path, sock: 'r' + randomUUID().replaceAll('-', '').slice(0, 12), unit, spec: JSON.stringify(spec) })) return false
    const t = this.know(this.store.run(run.runId)!); this.launch(t); void this.follow(t); return true
  }
  async order(method: Orders, p: { runId: string; generation: number; files?: unknown[] }): Promise<{ ok: true }> {
    const t = this.live.get(p.runId); if (!t || t.run.generation !== p.generation || !this.store.isRunning(p.runId)) throw new Error('This turn is not running.')
    // One started before this daemon may be of an older version, which would drop the files without a word. The message then waits for the next turn.
    if (p.files?.length && !t.child) throw new Error('This turn cannot take files.')
    await Promise.race([t.met, wait(10_000)])
    if (!t.conn) throw new Error(this.live.has(p.runId) ? 'This turn cannot be reached right now. Try again.' : 'This turn is not running.')
    const id = ++this.n
    return new Promise((ok, no) => { t.calls.set(id, { ok, no }); tell(t.conn!, { t: 'req', id, method, params: p }) })
  }
  async cancel(p: { runId: string; generation: number }): Promise<{ ok: true }> {
    const t = this.live.get(p.runId); if (!t || t.run.generation !== p.generation) return { ok: true }
    if (!t.stopped) { t.stopped = true; void Promise.race([t.over, wait(PATIENCE)]).then(async () => { if (this.live.has(p.runId)) await this.lost(t, 'cancelled') }) }
    await this.order('run.cancel', p).catch(() => {}); return { ok: true }
  }
  /** What the connected hub understands. Null without a connection. */
  connected(hub: Omit<Hub, 'subs'> | null, askHub: Turns['askHub'] = null) {
    this.hub = { ...(hub ?? this.hub), subs: !!askHub }; this.askHub = askHub
    for (const t of this.live.values()) if (t.conn) tell(t.conn, { t: 'hub', hub: this.hub })
  }
  async stopAll(reason: 'cancelled' | 'interrupted') {
    const all = [...this.live.values()]
    await Promise.all(all.map(async (t) => {
      await Promise.race([t.met, wait(5000)]); if (t.conn) tell(t.conn, { t: 'stop', reason })
      await Promise.race([t.over, wait(15_000)]); if (this.live.has(t.run.id)) await this.lost(t, reason)
    }))
  }
  /** Before a restart: the turns are left alone. */
  leave() { this.leaving = true; for (const t of this.live.values()) t.conn?.destroy() }

  // ---------- the processes ----------
  private know(run: RunRow) {
    let meet = () => {}, end = () => {}; const met = new Promise<void>((r) => { meet = r }), over = new Promise<void>((r) => { end = r })
    const t: Turn = { run, conn: null, stopped: false, calls: new Map(), met, meet, over, end }; this.live.set(run.id, t); return t
  }
  private launch(t: Turn) {
    const { unit } = this.store.turn(t.run.id)!, cmd = [process.execPath, ...process.execArgv, process.argv[1]!, 'turn', t.run.id]
    if (unit) cmd.unshift('systemd-run', '--user', '--scope', '--quiet', '--collect', `--unit=${unit}`, '-p', 'TimeoutStopSec=15', '--')
    const big = (() => { try { return statSync(LOG).size > 1_000_000 } catch { return false } })(), log = openSync(LOG, big ? 'w' : 'a', 0o600)
    try {
      t.child = spawn(cmd[0]!, cmd.slice(1), { cwd: '/', env: { ...process.env, ...OWNED, SESSIONS_TURN: t.run.id }, detached: true, stdio: ['ignore', log, log] })
      t.child.on('error', (e) => console.error('turn:', e.message)); t.child.unref()
    } finally { closeSync(log) }
  }
  private alive(t: Turn) {
    const r = this.store.turn(t.run.id); if (!r) return false
    if (r.pid) return procId(r.pid) === r.start
    return t.child ? !!t.child.pid && t.child.exitCode === null && t.child.signalCode === null : owned().some((p) => p.host && p.run === t.run.id)
  }
  /** Stays connected to one turn until it is over. */
  private async follow(t: Turn) {
    const id = t.run.id, sock = this.store.turn(id)!.sock
    for (let since = Date.now(), first = true; !this.leaving && this.live.has(id);) {
      if (!this.store.isRunning(id)) return this.ended(t)
      const s = await new Promise<Socket | null>((ok) => { const s = connect(socketAt(sock)); s.once('connect', () => ok(s)); s.once('error', () => ok(null)) })
      if (s) { await this.talk(t, s); since = Date.now(); first = false; continue }
      if (!this.alive(t) || Date.now() - since > PATIENCE) { if (this.store.isRunning(id)) return this.lost(t); continue }
      await wait(first && Date.now() - since < 3000 ? 15 : 100)
    }
  }
  private talk(t: Turn, s: Socket) {
    return new Promise<void>((ok) => {
      t.conn = s; s.on('error', () => {})
      s.on('close', () => { t.conn = null; for (const c of t.calls.values()) c.no(new Error('This turn is ending or cannot be reached right now.')); t.calls.clear(); ok() })
      lines(s, (l) => {
        let m: FromTurn; try { m = JSON.parse(l) } catch { return }
        if (m.t === 'new') this.onEvent()
        else if (m.t === 'res') { const c = t.calls.get(m.id); t.calls.delete(m.id); if (m.ok) c?.ok(m.data); else c?.no(new Error(m.error)) }
        else if (m.t === 'ask') { const { id, ask } = m, say = (ok: boolean, text: string) => { const a: ToTurn = { t: 'answer', id, ok, text }; tell(s, a) }; if (this.askHub) this.askHub(t.run.id, ask).then((x) => say(true, x), (e) => say(false, e.message)); else say(false, 'The hub cannot be reached. Try again later.') }
      })
      if (this.leaving) return void s.destroy()
      tell(s, { t: 'hub', hub: this.hub }); t.meet(); this.onEvent()
    })
  }
  private ended(t: Turn) {
    if (!this.live.delete(t.run.id)) return
    const r = this.store.turn(t.run.id); if (r) { this.store.drop(t.run.id); rmSync(socketAt(r.sock), { force: true }) }
    t.conn?.destroy(); t.meet(); t.end(); this.onEvent(); this.onEnd()
  }
  /** Stops all of a turn by force, its process first, so that it cannot start anything more. */
  private async clear(id: string, r: TurnRow | undefined, child?: ChildProcess) {
    if (r?.pid && procId(r.pid) === r.start) try { process.kill(r.pid, 'SIGKILL') } catch { /* gone */ }
    child?.kill('SIGKILL'); for (const p of owned()) if (p.host && p.run === id) try { process.kill(p.pid, 'SIGKILL') } catch { /* gone */ }
    const q = await quiesce(id); if (r?.unit) await this.close(r.unit)
    rmSync(join(DATA_DIR, 'scratch', id), { recursive: true, force: true })
    // What Git could use in its box goes too, unless another turn is already working there.
    const thread = this.store.run(id)?.thread; if (thread && !this.store.running().some((r) => r.thread === thread && r.id !== id)) try { shut(thread) } catch (e: any) { console.error('turn', id, e.code) }
    return q
  }
  private async close(unit: string) { await exec('systemctl', ['--user', 'kill', '--signal=KILL', unit], this.env()); await exec('systemctl', ['--user', 'stop', unit], this.env()) }
  /** Its process is gone, or has to go, without having ended the turn. */
  private async lost(t: Turn, status: 'cancelled' | 'interrupted' = t.stopped ? 'cancelled' : 'interrupted') {
    const { id, thread, generation } = t.run, q = await this.clear(id, this.store.turn(id), t.child)
    this.store.finish(id, status, { id: randomUUID(), runId: id, threadId: thread, generation, at: Date.now(), body: { type: 'run_finished', status, error: status === 'cancelled' ? undefined : `This turn was cut short: its process has ended, for example because the machine restarted.${q.stopped ? ` ${q.stopped} leftover process(es) were stopped.` : ''} Check the files before continuing.` } })
    this.ended(t)
  }

  // ---------- comparing both sides ----------
  /** At the start of the daemon, before it connects to the hub, and then every minute. */
  async check() {
    const settled: Promise<unknown>[] = []
    for (const run of this.store.running()) {
      if (this.live.has(run.id)) continue
      const t = this.know(run), r = this.store.turn(run.id)
      // Recorded, and the daemon ended before there was a process. Much later, nobody expects it to start any more.
      if (r?.spec && !this.alive(t) && Date.now() - run.started < 120_000) this.launch(t)
      settled.push(r ? (void this.follow(t), Promise.race([t.met, wait(5000)])) : this.lost(t)) // one of a daemon from before turns had their own process
    }
    await Promise.all(settled); sweepFiles()
    void this.sweep().catch((e) => console.error('Looking for leftovers failed:', e.message))
  }
  private async sweep() {
    const units = new Map<string, string>() // turns from before the app was renamed have another prefix
    const look = async () => {
      const runs = new Set(owned().map((p) => p.run).filter((r) => !r.startsWith('box-'))) // those get an image, which may take long
      if (this.scopes && await this.scopes) for (const [, unit, id] of (await exec('systemctl', ['--user', 'list-units', '--plain', '--no-legend', 'jibjarb-turn-*.scope', 'sessions-turn-*.scope'], this.env())).out.matchAll(/^\s*((?:jibjarb|sessions)-turn-(\S+)\.scope)/gm)) if (this.store.run(id!)) { runs.add(id!); units.set(id!, unit!) } // others belong to another installation
      return new Set([...runs].filter((id) => !this.live.has(id) && !this.store.isRunning(id)))
    }
    const first = await look(); if (!first.size) return
    await wait(3000) // one that is just ending needs a moment
    const still = await look()
    for (const id of first) if (still.has(id)) { console.error('Stopping what was left of turn', id); await this.clear(id, { ...(this.store.turn(id) ?? { run: id, path: '', sock: '', pid: null, start: null, spec: null }), unit: await this.scoped() ? units.get(id) ?? unitOf(id) : null }); this.store.drop(id) }
  }
}
