import { randomUUID } from 'node:crypto'
import { mkdirSync, rmSync } from 'node:fs'
import { createServer, type Socket } from 'node:net'
import { join } from 'node:path'
import { BOX_HOME, HOME, LIMITS, Rpc, SubAsk, type DaemonBody, type Permission, type WorktreeSetup } from '../protocol/index.ts'
import { Reach, type Asked } from './access.ts'
import { DATA_DIR } from './config.ts'
import { inside, open, type Box, type Step } from './box.ts'
import { furnish } from './furnish.ts'
import { Store, type RunRow, type TurnRow } from './store.ts'
import { OWNED, procId, profileEnv, quiesce, useGroup } from './env.ts'
import { bound, clean, TextBatch } from './redact.ts'
import * as git from './git.ts'
import { uncommitted } from './subs.ts'
import { serveTools } from './tools.ts'
import * as worktrees from './worktrees.ts'
import { closeFiles, filesOf, keepFiles, openFiles } from './files.ts'
import { ImageRefs, readImage, sniff } from './images.ts'
import { hint } from './watch.ts'
import { Trace } from './trace.ts'
import { adapterFor } from './adapters/index.ts'
import type { Answer, Approval, Running } from './adapters/types.ts'
import { lines, socketAt, tell, type FromTurn, type Hub, type Orders, type Spec, type ToTurn } from './wire.ts'

const APPROVAL_TTL = Number(process.env.SESSIONS_APPROVAL_TTL_MS ?? 30 * 60_000)
/** How long a turn goes on without a daemon. Nobody could stop it or answer it any longer than that. */
const ALONE = Number(process.env.SESSIONS_ALONE_MS ?? 15 * 60_000)

/** One turn, in a process of its own (`jibjarb turn <id>`), so that the daemon can be restarted, updated or crash meanwhile. Everything that happens goes into the journal; the daemon passes it on. */
class Turn {
  private running?: Running; private permission: Permission | null; private auto = new Set<string>(); /** Messages handed to the agent during the turn. The text is there until it has read them. */ private said = new Map<string, string | null>()
  private asks = new Map<string, (d: 'allow' | 'deny' | 'expired' | 'cancelled', a?: Omit<Answer, 'decision'>) => void>()
  private cancelled = false; private reason: 'cancelled' | 'interrupted' = 'cancelled'; private why = ''
  /** It has answered and waits for background tasks. */
  private resting = false
  /** It was stopped then, so nothing was cut short but those. */
  private rested = false
  private box?: Box; private reach?: Reach
  private runId: string; private path: string; private files: string; private hub: Hub
  constructor(private store: Store, private row: RunRow, private at: TurnRow, private spec: Spec) { this.runId = row.id; this.files = filesOf(row.thread); this.path = at.path; this.permission = spec.run.permission ?? null; this.hub = spec.hub }

  // ---------- the daemon ----------
  private daemons = new Set<Socket>(); private alone?: NodeJS.Timeout; private asked = new Map<string, (a: { ok: boolean; text: string } | null) => void>()
  private tell(m: FromTurn) { for (const s of this.daemons) tell(s, m) }
  private listen() {
    const left = () => { clearTimeout(this.alone); if (!this.daemons.size) { this.hub = { ...this.hub, subs: false }; this.alone = setTimeout(() => this.cancel('interrupted', 'The daemon of this machine was gone for too long, so this turn was ended.'), ALONE) } }
    const srv = createServer((s) => {
      this.daemons.add(s); clearTimeout(this.alone); s.on('error', () => {}); tell(s, { t: 'new' }) // what was written before this was accepted
      s.on('close', () => { this.daemons.delete(s); for (const f of [...this.asked.values()]) f(null); left() })
      lines(s, (l) => {
        let m: ToTurn; try { m = JSON.parse(l) } catch { return }
        if (m.t === 'hub') this.hub = m.hub
        else if (m.t === 'answer') this.asked.get(m.id)?.(m)
        else if (m.t === 'stop') this.cancel(m.reason, 'The daemon shut down during this turn.')
        else if (m.t === 'req') {
          const { id, method, params } = m
          void (async () => this.orders[method](Rpc[method].parse(params) as any))().then((data) => tell(s, { t: 'res', id, ok: true, data }), (e) => tell(s, { t: 'res', id, ok: false, error: e.issues ? 'The hub sent an invalid request.' : clean(String(e.message)).slice(0, 1500) }))
        }
      })
    })
    left(); srv.on('error', (e) => { console.error(this.runId, e.message); process.exit(1) }); srv.listen(socketAt(this.at.sock))
  }
  private orders: { [K in Orders]: (p: any) => unknown } = {
    'run.cancel': () => { this.cancel('cancelled'); return { ok: true } },
    'run.say': async (p) => {
      if (this.said.has(p.actionId)) return { ok: true }
      const rested = this.resting; this.said.set(p.actionId, p.text); this.resting = false // before, because it may rest again at once
      // The note about files is for the agent only. The conversation shows them by themselves.
      if (this.cancelled || !await this.running?.say?.(p.files?.length ? { ...p, text: (p.text + this.keep(p.files)).trim() } : p)) { this.said.delete(p.actionId); this.resting ||= rested; throw new Error('The agent cannot take a message now.') }
      return { ok: true }
    },
    'run.permission': async (p) => {
      this.permission = p.permission
      if (this.permission === 'all') for (const id of [...this.auto]) this.asks.get(id)?.('allow')
      await this.running?.permissionChanged?.(); return { ok: true }
    },
    'approval.resolve': (p) => {
      const f = this.asks.get(p.approvalId); if (!f) throw new Error('This request is no longer waiting.')
      f(p.decision, { message: p.message, answers: p.answers }); return { ok: true }
    },
  }
  /** Passes a question of an agent's tool on to the hub. A daemon that is just restarting is waited for. */
  private async askHub(ask: SubAsk): Promise<string> {
    for (const end = Date.now() + 30_000; !this.hub.subs; await new Promise((r) => setTimeout(r, 100))) if (this.cancelled || Date.now() > end) throw new Error('The hub cannot be reached. Try again later.')
    const a = await this.send(ask); if (!a) throw new Error('The hub did not confirm this. Look at list_subsessions before you try again.')
    if (!a.ok) throw new Error(a.text); return a.text
  }
  private send(ask: SubAsk) { const id = randomUUID(); return new Promise<Asked>((ok) => { this.asked.set(id, (a) => { this.asked.delete(id); ok(a) }); this.tell({ t: 'ask', id, ask }) }) }

  // ---------- the work ----------
  private keep(files: Parameters<typeof keepFiles>[1]) { return keepFiles(this.files, files, this.box?.seen(this.files)) }
  /** Something the daemon does before the agent starts, shown like a step of it. */
  private step: Step = async (name, summary, f) => {
    const item = 'step-' + randomUUID(); this.emit({ type: 'tool_started', item, name, summary: clean(summary).slice(0, 4000) })
    const r = await f().catch((e) => ({ code: 1, out: String(e.message) }))
    this.emit({ type: 'tool_finished', item, status: r.code || this.cancelled ? 'failed' : 'completed', exitCode: r.code, output: bound(clean(r.out.trim()), LIMITS.output - 200) }); return r
  }
  private wrap(body: DaemonBody) { return { id: randomUUID(), runId: this.runId, threadId: this.row.thread, generation: this.row.generation, at: Date.now(), body } }
  private news = false
  private emit(body: DaemonBody) { const h = body.type === 'tool_started' ? hint(body.summary) : body.type === 'tool_finished' && /worktree(Path|Branch)/.test(body.output ?? '') ? body.output!.slice(-4000) : body.type === 'agents' ? body.agents.map((a) => `agent-${a.id} agent-${a.id.slice(0, 8)}`).join(' ') : ''; if (h) this.store.hint(this.runId, h); this.store.put(this.wrap(body)); if (!this.news) { this.news = true; setImmediate(() => { this.news = false; this.tell({ t: 'new' }) }) } }

  /** What an agent asked for with a tool. Starting others is asked about like a command, because of what it uses up. */
  private async useTool(mode: string, ask: (q: Approval) => Promise<Answer>, tool: string, input: unknown): Promise<string> {
    if (tool === 'access') throw new Error('There is no such tool.') // only this process itself may ask that: the answer is secret
    const q = SubAsk.safeParse({ tool, input }); if (!q.success) throw new Error(q.error.issues.map((i) => `${i.path.slice(1).join('.') || tool}: ${i.message}`).join('; '))
    if (q.data.tool === 'start_subsessions') {
      const { tasks, ignore_uncommitted } = q.data.input, n = await uncommitted(this.path)
      if (n && !ignore_uncommitted) throw new Error(`There are ${n} uncommitted changes, which sub-sessions would not see. Commit what they need, or call this again with ignore_uncommitted if they do not need it. Do not commit changes of the user without asking.`)
      const d = await ask({ tool: 'Sub-sessions', command: clean(tasks.map((t) => `${t.name}\n${t.prompt}`).join('\n\n')), reason: `Starts ${tasks.length} ${tasks.length === 1 ? 'agent' : 'agents'}, each in its own worktree.`, auto: mode !== 'plan', canReply: true })
      if (d.decision !== 'allow') return 'The user denied this.' + (d.message ? ` They said: ${d.message}` : ' Do not retry it; explain or ask how to continue.')
    }
    return this.askHub(q.data)
  }
  /** Shown as the first step of the turn. A failure is reported and the agent still starts: it may be able to help. */
  private async makeReady(checkout: string) {
    const w = this.store.worktrees().find((x) => x.id === checkout); if (!w?.setup) return
    const s = JSON.parse(w.setup) as WorktreeSetup & { from: string }, item = 'setup-' + this.runId, command = s.command.trim()
    this.emit({ type: 'tool_started', item, name: 'Setup', summary: clean(command || `Copy ${s.copy.join(', ')}`).slice(0, 4000) })
    let notes: string[] = [], r = { code: 0, out: '' }
    if (s.copy.length) try { notes = worktrees.copyFiles(s.from, w.path, s.copy) } catch { notes = [`${s.from} could not be read, so nothing was copied.`] }
    if (command && !this.cancelled) r = await worktrees.setup(w.path, command, this.runId)
    this.emit({ type: 'tool_finished', item, status: r.code || this.cancelled ? 'failed' : 'completed', exitCode: command ? r.code : undefined, output: bound(clean([...notes, r.out.trim()].filter(Boolean).join('\n')), LIMITS.output - 200) })
    if (this.cancelled) return // the next turn does it again
    this.store.db.prepare('update worktrees set setup=null where id=?').run(w.id)
    if (r.code) this.emit({ type: 'notice', level: 'warn', code: 'setup', message: `The setup command of this project failed with exit code ${r.code}. The agent starts anyway.`, recovery: 'Change the command in the project settings. It runs once in each new worktree.' })
  }

  async run() {
    this.listen()
    const { run: p, profile, worktree } = this.spec, home = p.checkoutId === HOME
    const t0 = Date.now(), refs = new ImageRefs(); let shown = 0
    const show = (item: string, i: { name: string; data: string } | null, src?: string) => { if (i && this.hub.images && shown < LIMITS.shown) { shown++; this.emit({ type: 'image', item, src, ...i }) } }
    const look = (path: string) => this.box ? this.box.image(path) : readImage(this.path, path)
    const text = new TextBatch((item, delta) => {
      for (let i = 0; i < delta.length; i += 50_000) this.emit({ type: 'text', item, delta: delta.slice(i, i + 50_000) })
      // Copied now: the agent may overwrite or delete the file later in the turn.
      for (const src of refs.push(item, delta)) show(item, look(src), src)
    })
    let scratch = join(DATA_DIR, 'scratch', this.runId), folders: string[] | undefined, login = profile, served: Awaited<ReturnType<typeof serveTools>> = null
    let out: Awaited<Running['done']>, trace: Trace | undefined
    /** Commands that run now, and those whose changes are being looked at. */
    const commands = new Set<string>(), looking = new Set<Promise<void>>()
    const put = (b: DaemonBody) => {
      if (b.type === 'tool_started' && /^(Bash|Command)$/.test(b.name)) commands.add(b.item)
      const command = b.type === 'tool_finished' && commands.delete(b.item)
      if (b.type !== 'tool_finished' || !trace || b.status === 'declined' || (!command && !b.files?.length)) return this.emit(b)
      // What an edit reports itself is only taken note of.
      const found = trace.changes(); if (!command) return this.emit(b)
      const p = found.then((files) => this.emit(files.length ? { ...b, files } : b)); looking.add(p); void p.finally(() => looking.delete(p))
    }
    try {
      if (this.spec.box) {
        login = inside(profile); const o = { thread: this.row.thread, ...this.spec.box, runId: this.runId, step: this.step, over: () => this.cancelled }
        this.reach = new Reach({ ...o, hub: () => !this.hub.subs ? 'away' : this.hub.access ? 'ready' : 'old', ask: () => this.send({ tool: 'access', input: {} }), tell: (message, recovery) => this.emit({ type: 'notice', level: 'warn', code: 'access', message, recovery }) })
        this.box = await open(this.store, o); this.files = this.box.files; rmSync(this.box.scratch, { recursive: true, force: true }); scratch = join(this.box.scratch, this.runId)
        this.box.gh = () => this.reach!.gh; if (!this.cancelled) await this.reach.into()
        if (!this.cancelled) folders = await furnish(this.store, this.box, { ...o, tell: (message, recovery) => this.emit({ type: 'notice', level: 'warn', code: 'setup', message, recovery }) })
      }
      mkdirSync(scratch, { recursive: true, mode: 0o700 }); openFiles(this.files)
      const prompt = p.files?.length ? (p.prompt + this.keep(p.files)).trim() : p.prompt
      if (worktree) await this.makeReady(p.checkoutId)
      if (this.cancelled) throw new Error('')
      if (!home && !this.box && p.mode !== 'plan') { trace = new Trace(this.path, join(scratch, '.trace')); await trace.ready() }
      const ask = (q: Approval): Promise<Answer> => {
          text.flush(true)
          if (this.cancelled) return Promise.resolve({ decision: 'deny' })
          const level = this.permission ?? (profile.permission === 'acceptEdits' ? 'edits' : null)
          if ((level === 'all' && (q.auto || q.edit)) || (level === 'edits' && q.edit)) return Promise.resolve({ decision: 'allow' })
          return new Promise((ok) => {
            const approvalId = randomUUID(), expiresAt = Date.now() + APPROVAL_TTL
            const settle: Parameters<typeof this.asks.set>[1] = (d, x) => { if (!this.asks.delete(approvalId)) return; this.auto.delete(approvalId); clearTimeout(t); this.emit({ type: 'approval_resolved', approvalId, decision: d, reply: clean(x?.answers ? Object.values(x.answers).join(' · ') : x?.message ?? '').slice(0, 8000) || null }); ok({ ...x, decision: d === 'allow' ? 'allow' : 'deny' }) }
            const t = setTimeout(() => settle('expired'), APPROVAL_TTL)
            this.asks.set(approvalId, settle); if (q.auto) this.auto.add(approvalId)
            this.emit({ type: 'approval_requested', approvalId, item: q.item, tool: q.tool, command: bound(q.command, 90_000), cwd: q.cwd ?? (this.box ? BOX_HOME : this.path), reason: q.reason?.slice(0, 4000), questions: q.questions, canReply: q.canReply, expiresAt })
          })
        }
      // Not from a box: a sub-session works in a worktree beside this one, which a box does not have.
      if (p.tools && !this.box && this.spec.hub.subs && await git.maybe(this.path, ['rev-parse', '--verify', '-q', 'HEAD'])) served = await serveTools((tool, input) => this.useTool(p.mode, ask, tool, input))
      this.running = adapterFor(profile).start({
        background: this.hub.background ? (tasks) => { text.flush(true); this.resting = !!tasks; this.emit({ type: 'background', tasks: tasks && tasks.slice(0, 20).map((t) => clean(t).slice(0, 300)) }) } : undefined,
        agents: this.hub.agents ? (l) => { text.flush(true); this.emit({ type: 'agents', agents: l.slice(0, 50).map((a) => ({ id: a.id.slice(0, 200), name: clean(a.name).slice(0, 300), kind: a.kind?.slice(0, 100) })) }) } : undefined,
        read: (actionId) => { const t = this.said.get(actionId); if (t == null) return; this.said.set(actionId, null); text.flush(true); this.emit({ type: 'said', actionId, text: t }) },
        tools: served?.tools, nested: this.spec.hub.subs,
        runId: this.runId, prompt, mode: p.mode, effort: p.effort, images: p.images, scratch, files: this.box?.seen(this.files) ?? this.files, cwd: this.box ? BOX_HOME : this.path, box: this.box, folders, home, model: p.model, nativeId: p.nativeId, carried: this.spec.carried, profile: login, env: this.box ? this.box.env(this.runId, login) : { ...profileEnv(profile, this.runId), ...OWNED }, permission: () => this.permission,
        emit: (b) => { text.flush(true); put(b) }, text: (i, d) => text.push(i, d),
        image: (item, i) => { text.flush(true); show(item, 'path' in i ? look(i.path) : sniff(i.data)) },
        ask,
      })
      if (this.cancelled) this.running.cancel()
      out = await this.running.done
    } catch (e: any) { out = { status: 'failed', error: clean(e.message ?? 'Unknown error').slice(0, 2000) } }
    for (const f of [...this.asks.values()]) f('cancelled')
    text.flush(true); await Promise.all(looking); await trace?.end()
    rmSync(scratch, { recursive: true, force: true }); if (!this.box) closeFiles(this.files); served?.close()
    // The turn is over only when nothing it started is still running.
    const q = await quiesce(this.runId, out.status === 'completed' ? 4000 : 2500)
    if (q.remaining) this.emit({ type: 'notice', level: 'error', code: 'not_quiet', message: `${q.remaining} process(es) from this turn could not be stopped. The files may still change.` })
    await this.reach?.close().catch((e) => console.error(this.runId, e.code)) // before the next turn in this box can begin
    const status = this.cancelled && !(this.rested && this.reason === 'cancelled') ? this.reason : this.rested ? 'completed' : out.status
    this.store.finish(this.runId, status, this.wrap({ type: 'run_finished', status, error: status === 'interrupted' ? `${this.why} Check the files before continuing.` : out.error, nativeId: out.nativeId, durationMs: Date.now() - t0, usage: out.usage }))
    this.tell({ t: 'new' }); rmSync(socketAt(this.at.sock), { force: true })
    await Promise.race([Promise.all([...this.daemons].map((s) => new Promise<void>((ok) => s.end(ok)))), new Promise((r) => setTimeout(r, 500))])
  }
  cancel(reason: 'cancelled' | 'interrupted', why = '') {
    if (this.cancelled) return
    this.cancelled = true; this.reason = reason; this.why = why; this.rested = this.resting
    for (const f of [...this.asks.values()]) f('cancelled')
    this.running?.cancel()
    // Backstop for an agent or command that ignores the polite request.
    setTimeout(() => void quiesce(this.runId), 1500)
  }
}

export async function carryOut(id: string) {
  const store = new Store(), row = store.run(id), me = procId(process.pid)
  const spec = row?.status === 'running' && me ? store.claim(id, process.pid, me) : null; if (!row || !spec) return
  const own = store.turn(id)?.unit; if (own) useGroup(own)
  const s: Spec = JSON.parse(spec), t = new Turn(store, row, store.turn(id)!, s)
  // In memory from here on: an update replaces the files while this runs.
  if (s.profile.adapter === 'claude' && !s.profile.simulated) void import('@anthropic-ai/claude-agent-sdk').catch(() => {})
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(sig, () => t.cancel('interrupted', 'The machine was shut down, or something else ended this turn.'))
  await t.run()
}
