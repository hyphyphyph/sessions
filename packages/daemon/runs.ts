import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, realpathSync, rmdirSync, rmSync } from 'node:fs'
import { hostname, userInfo } from 'node:os'
import { dirname, join } from 'node:path'
import { HOME, LIMITS, Rpc, SubAsk, type Checkout, type DaemonBody, type Inventory, type Permission, type RpcName, type RpcParams, type RpcResult, type WorktreeSetup } from '../protocol/index.ts'
import { DATA_DIR, loadConfig, saveConfig, SIMULATE, VERSION, type Config, type LocalProfile, type LocalProject } from './config.ts'
import { Store } from './store.ts'
import { profileEnv, quiesce } from './env.ts'
import { bound, clean, TextBatch } from './redact.ts'
import { deleteBranch, listBranches } from './branches.ts'
import * as git from './git.ts'
import { merge, tidy, uncommitted } from './subs.ts'
import { serveTools } from './tools.ts'
import { Terminals, terminalSupport } from './terminals.ts'
import * as worktrees from './worktrees.ts'
import { activeAt, create, createFolder, discover, each, homeFolder, list, projectsFolder } from './projects.ts'
import { ImageRefs, readImage, sniff } from './images.ts'
import { claude } from './adapters/claude.ts'
import { codex } from './adapters/codex.ts'
import { simulated } from './adapters/simulated.ts'
import type { Adapter, Answer, Approval, Checked, Running } from './adapters/types.ts'

export const adapterFor = (p: LocalProfile): Adapter => p.simulated ? simulated : p.adapter === 'claude' ? claude : codex
export const usable = (p: LocalProfile) => !p.simulated || SIMULATE
const MAX_CHECKOUTS = 500 // the protocol's limit
const APPROVAL_TTL = Number(process.env.SESSIONS_APPROVAL_TTL_MS ?? 30 * 60_000)

type Active = { runId: string; thread: string; generation: number; path: string; permission: Permission | null; auto: Set<string>; running?: Running; asks: Map<string, (d: 'allow' | 'deny' | 'expired' | 'cancelled', a?: Omit<Answer, 'decision'>) => void>; cancelled: boolean; /** It has answered and waits for background tasks. */ resting?: boolean; /** It was stopped then, so nothing was cut short but those. */ rested?: boolean; said?: Set<string>; reason?: 'cancelled' | 'interrupted' }

export class Runner {
  store = new Store()
  active = new Map<string, Active>()
  health = new Map<string, Checked>()
  onEvent = () => {}
  /** Requests being answered, so a restart does not cut one short. */
  calls = 0
  closing = false
  /** Passes a question of an agent's tool on to the hub. Null while the hub does not know sub-sessions. */
  askHub: ((runId: string, ask: SubAsk) => Promise<string>) | null = null
  terminals = new Terminals()
  /** Whether the connected hub accepts images. */
  images = false
  /** Whether it can show that an agent only waits for background tasks. */
  background = false
  self: () => Pick<Inventory, 'build' | 'selfUpdate' | 'update'> = () => ({})
  onUpdate = () => {}
  onInventory: (now?: Inventory) => void = () => {}
  constructor(public cfg: Config) {}

  private emit(a: { runId: string; thread: string; generation: number }, body: DaemonBody) { this.store.put(this.wrap(a, body)); this.onEvent() }
  private wrap(a: { runId: string; thread: string; generation: number }, body: DaemonBody) { return { id: randomUUID(), runId: a.runId, threadId: a.thread, generation: a.generation, at: Date.now(), body } }

  /** Work that was running when the previous daemon died is stopped and reported, never resumed silently. */
  async recover() {
    for (const r of this.store.running()) {
      const q = await quiesce(r.id)
      this.store.finish(r.id, 'interrupted', this.wrap({ runId: r.id, thread: r.thread, generation: r.generation }, { type: 'run_finished', status: 'interrupted', error: `The daemon restarted during this turn.${q.stopped ? ` ${q.stopped} leftover process(es) were stopped.` : ''} Check the files before continuing.` }))
    }
    this.onEvent()
  }

  /** Repositories found in the projects folder, and those created while a search was running. */
  private found: LocalProject[] = []; private made: LocalProject[] = []; private scanning?: Promise<void>
  scan() {
    return this.scanning ??= (async () => {
      this.made = []
      const folder = projectsFolder(this.cfg.folder), l = folder ? await discover(folder, MAX_CHECKOUTS) : []
      this.found = [...l, ...this.made.filter((p) => !l.some((x) => x.id === p.id))]
    })().catch((e) => console.error('Looking for projects failed:', e.message)).finally(() => { this.scanning = undefined })
  }
  /** The checkout of a repository on this machine, also one that was cloned a moment ago. */
  private async project(projectId: string) {
    const find = () => this.checkouts().find((c) => !c.worktree && c.projectId === projectId)
    return find() ?? (await this.scan(), find())
  }
  checkouts(): { id: string; projectId: string; label: string; path: string; worktree: boolean }[] {
    const plain = (p: LocalProject) => ({ id: p.id, projectId: p.projectId, label: p.label, path: p.root, worktree: false })
    const own = [...this.cfg.projects.map(plain), ...this.store.worktrees().map((w) => ({ id: w.id, projectId: w.projectId, label: w.label, path: w.path, worktree: true }))], paths = new Set(own.map((c) => c.path))
    return [...own, ...this.found.filter((p) => !paths.has(p.root)).map(plain)]
  }
  /** Only paths registered or found on this machine resolve, and a path that has since become a symlink elsewhere is refused. */
  private checkout(id: string) {
    if (id === HOME) return { id, projectId: HOME, label: 'Home', path: homeFolder() ?? (() => { throw new Error('This machine has no home directory.') })(), worktree: false }
    const c = this.checkouts().find((x) => x.id === id)
    if (!c) throw new Error('That checkout is not registered on this machine.')
    if (this.removing.has(c.path)) throw new Error('This worktree is being deleted.')
    let real; try { real = realpathSync(c.path) } catch { throw new Error(`${c.path} no longer exists.`) }
    if (real !== c.path) throw new Error(`${c.path} now points somewhere else. Register it again.`)
    return c
  }
  private folder() { const f = projectsFolder(this.cfg.folder); if (!f) throw new Error('The projects folder of this machine does not exist.'); return f }
  private last: Promise<unknown> = Promise.resolve()
  /** One at a time, so an older answer never arrives after a newer one. */
  inventory(): Promise<Inventory> { const next = this.last.then(() => this.read()); this.last = next.catch(() => {}); return next }
  private async read(): Promise<Inventory> {
    const checkouts = await each(this.checkouts().filter((c) => existsSync(c.path)).slice(0, MAX_CHECKOUTS), async (c): Promise<Checkout> => ({ id: c.id, projectId: c.projectId, project: c.label, path: c.path, branch: await git.branch(c.path), worktree: c.worktree, activeAt: activeAt(c.path) }))
    return {
      folder: projectsFolder(this.cfg.folder) ?? undefined, home: homeFolder(),
      hostname: hostname(), osUser: userInfo().username, daemonVersion: VERSION, branches: true, worktrees: true, subs: true, terminal: homeFolder() ? terminalSupport() : undefined, ...this.self(), checkouts,
      profiles: this.cfg.profiles.filter(usable).map((p) => ({ id: p.id, label: p.label, adapter: p.adapter, simulated: p.simulated, permission: p.permission === 'acceptEdits' ? 'edits' as const : 'ask' as const, ...(this.health.get(p.id) ?? { status: 'checking' as const, models: [], efforts: [] }) })),
    }
  }
  /** Takes over changed logins and projects. Turns already running keep the login and checkout they started with. */
  reload(next: Config) {
    const same = new Set(this.cfg.profiles.map((p) => JSON.stringify(p))), kept = new Set(next.profiles.filter((p) => same.has(JSON.stringify(p))).map((p) => p.id))
    for (const id of this.health.keys()) if (!kept.has(id)) this.health.delete(id)
    this.cfg = { ...this.cfg, profiles: next.profiles, projects: next.projects, folder: next.folder }
    this.onInventory(); void this.checkProfiles()
  }
  async checkProfiles() {
    await Promise.all([this.scan(), ...this.cfg.profiles.filter(usable).map(async (p) => {
      const h = await adapterFor(p).check(p).catch((e) => ({ status: 'error' as const, fix: clean(e.message).slice(0, 300), models: [], efforts: [] }))
      if (this.cfg.profiles.includes(p)) this.health.set(p.id, h) // a reload during the check makes its result stale
    })])
    this.onInventory()
  }

  async handle(method: RpcName, raw: unknown): Promise<unknown> {
    const params = Rpc[method].parse(raw)
    this.calls++
    try { return await (this.methods[method] as (p: any) => unknown)(params) } finally { this.calls-- }
  }
  private methods: { [K in RpcName]: (p: RpcParams<K>) => Promise<RpcResult[K]> | RpcResult[K] } = {
    'run.start': async (p) => {
      await this.held.get(p.checkoutId) // the results of sub-sessions are being merged there
      if (this.store.run(p.runId)) return { accepted: true } // redelivery: never launch twice
      if (this.closing) throw new Error('The daemon is restarting. Send this again in a few seconds.')
      const profile = this.cfg.profiles.find((x) => x.id === p.profileId && usable(x))
      if (!profile) throw new Error('That login is not configured on this machine.')
      const c = this.checkout(p.checkoutId)
      if (c.id !== HOME && [...this.active.values()].some((a) => a.path === c.path)) throw new Error('Another turn is still using this checkout.')
      if (!this.store.begin({ id: p.runId, thread: p.threadId, generation: p.generation, checkout: c.id })) throw new Error('This turn is stale and was not started.')
      if (c.worktree) this.store.db.prepare('update worktrees set used=1 where id=?').run(c.id)
      const a: Active = { runId: p.runId, thread: p.threadId, generation: p.generation, path: c.path, permission: p.permission ?? null, auto: new Set(), asks: new Map(), cancelled: false }
      this.active.set(p.runId, a)
      void this.execute(a, p, profile, c)
      return { accepted: true }
    },
    'run.cancel': (p) => { const a = this.active.get(p.runId); if (a && a.generation === p.generation) this.cancel(a, 'cancelled'); return { ok: true } },
    'run.say': (p) => {
      const a = this.active.get(p.runId); if (!a || a.generation !== p.generation) throw new Error('This turn is not running.')
      const said = a.said ??= new Set(); if (said.has(p.actionId)) return { ok: true }
      if (!a.resting || a.cancelled || !a.running?.say?.(p)) throw new Error('The agent is working.')
      said.add(p.actionId); a.resting = false; this.emit(a, { type: 'said', actionId: p.actionId, text: p.text }); return { ok: true }
    },
    'run.permission': async (p) => {
      const a = this.active.get(p.runId)
      if (!a || a.generation !== p.generation) throw new Error('This turn is not running.')
      a.permission = p.permission
      await this.permissionChanged(a)
      return { ok: true }
    },
    'runs.status': (p) => Object.fromEntries(p.runIds.map((id) => [id, (this.store.run(id)?.status ?? 'missing') as 'running'])),
    'approval.resolve': (p) => {
      const a = this.active.get(p.runId), f = a?.generation === p.generation ? a.asks.get(p.approvalId) : undefined
      if (!f) throw new Error('This request is no longer waiting.')
      f(p.decision, { message: p.message, answers: p.answers }); return { ok: true }
    },
    // The home directory is not treated as a repository, even if it is one: listing and comparing all of it would take very long.
    'files.search': async (p) => ({ files: p.checkoutId === HOME ? [] : await git.searchFiles(this.checkout(p.checkoutId).path, p.query) }),
    'checkout.diff': (p) => p.checkoutId === HOME ? { files: [], truncated: false, branch: null, head: null } : git.checkoutDiff(this.checkout(p.checkoutId).path),
    'handoff.inspect': (p) => { if (p.checkoutId === HOME) return { projectId: HOME, head: null, branch: null, files: [], untracked: [], blockers: [], patchBytes: 0, digest: HOME }; const c = this.checkout(p.checkoutId); return git.inspect(c.path, c.projectId) },
    'handoff.check': async (p) => { const r = await this.project(p.projectId); return r ? { blockers: await git.checkBase(this.checkout(r.id).path, p.base), checkoutId: r.id } : { blockers: [`This project was not found on the destination. Clone it there${this.cfg.folder ? ` into ${this.cfg.folder}` : ', in the home directory'}.`], checkoutId: null } },
    'handoff.export': (p) => { const c = this.checkout(p.checkoutId); if ([...this.active.values()].some((a) => a.path === c.path)) throw new Error('The source checkout is still in use.'); return git.exportBundle(c.path, c.projectId, p.digest, p.untracked) },
    'handoff.prepare': async ({ handoffId, bundle }) => {
      const had = this.store.worktrees().find((w) => w.id === handoffId)
      if (had) return { checkoutId: had.id }
      const r = await this.project(bundle.projectId)
      if (!r) throw new Error('This project was not found on the destination.')
      const repo = this.checkout(r.id).path, path = join(realpathSync(DATA_DIR), 'worktrees', handoffId.slice(0, 13), git.projectName(repo)), branch = `sessions/${handoffId.slice(0, 13)}`
      const digest = await git.prepareWorktree(repo, path, branch, bundle)
      this.store.db.prepare('insert into worktrees(id,project,projectId,label,path,repo,branch,digest) values (?,?,?,?,?,?,?,?)').run(handoffId, r.id, r.projectId, r.label, path, repo, branch, digest)
      this.onInventory(await this.inventory())
      return { checkoutId: handoffId }
    },
    'handoff.discard': async (p) => {
      const w = this.store.worktrees().find((x) => x.id === p.handoffId)
      if (w && !w.used) { await git.removeWorktree(w.repo, w.path, w.branch); this.store.db.prepare('delete from worktrees where id=?').run(w.id); this.onInventory() }
      return { ok: true }
    },
    'branches.list': (p) => listBranches(this.checkout(p.checkoutId).path, p.fetch, this.busy),
    'branches.delete': async (p) => {
      const cwd = this.checkout(p.checkoutId).path, tree = p.local ? p.worktree?.path : undefined
      if (!tree) return deleteBranch(cwd, p, this.busy)
      if (this.removing.has(tree)) throw new Error('This worktree is being deleted.')
      this.removing.add(tree) // no turn starts in it from here on
      try { return await deleteBranch(cwd, p, this.busy) } finally {
        this.removing.delete(tree)
        if (!existsSync(tree)) { if (this.store.db.prepare('delete from worktrees where path=?').run(tree).changes) try { rmdirSync(dirname(tree)) } catch {} // the folder made for it, unless something is left in it
          this.found = this.found.filter((x) => x.root !== tree); this.onInventory(await this.inventory()) }
      }
    },
    'sub.merge': (p) => this.hold([p.child, p.into], (child, into) => merge(child, p.merge ? into : null, into, p.name)),
    'sub.tidy': (p) => this.hold([p.child, p.into], async (child, into) => {
      const why = await tidy(child, into), gone = !existsSync(child)
      if (gone) { this.store.db.prepare('delete from worktrees where path=?').run(child); this.onInventory(await this.inventory()) }
      return { gone, why }
    }),
    'worktree.look': (p) => worktrees.look(this.checkout(p.checkoutId).path),
    'worktree.create': (p) => this.addWorktree(p),
    'projects.scan': () => { void this.scan().then(() => this.onInventory()); return { ok: true } },
    'folders.list': async ({ path }) => ({ folders: await list(this.folder(), path) }),
    'folders.create': ({ name, in: path }) => { createFolder(this.folder(), path, name); return { ok: true } },
    'projects.create': async ({ name, in: path }) => {
      const deep = path.includes('/') ? loadConfig() : null, p = await create(this.folder(), path, name)
      if (deep) { saveConfig({ ...deep, projects: [...deep.projects, p] }); this.cfg.projects = [...this.cfg.projects, p] } // the search would not get that far down
      this.made.push(p); this.found = [p, ...this.found]
      this.onInventory(await this.inventory())
      return { checkoutId: p.id }
    },
    'terminal.open': (p) => { if (this.closing) throw new Error('The daemon is restarting. Try again in a few seconds.'); return this.terminals.open(p.owner, { cols: p.cols, rows: p.rows }, this.checkout(HOME).path) },
    'terminal.keep': async (p) => { await this.terminals.keep(p.owners); return { ok: true } },
    'profiles.check': async () => { await this.checkProfiles(); return { ok: true } },
    'daemon.update': () => { this.onUpdate(); return { ok: true } },
  }

  /** Folders in which no turn may start until something is done. */
  private held = new Map<string, Promise<unknown>>()
  private async hold<T>(ids: string[], f: (...paths: string[]) => Promise<T>): Promise<T> {
    while (ids.some((i) => this.held.has(i))) await Promise.all(ids.map((i) => this.held.get(i)))
    const paths = ids.map((i) => this.checkout(i).path)
    if (paths.some((p) => this.busy(p))) throw new Error('A turn is still running there.')
    const now = f(...paths), over = now.then(() => {}, () => {})
    for (const i of ids) this.held.set(i, over)
    try { return await now } finally { for (const i of ids) this.held.delete(i) }
  }
  /** What an agent asked for with a tool. Starting others is asked about like a command, because of what it uses up. */
  private async useTool(a: Active, mode: string, ask: (q: Approval) => Promise<Answer>, tool: string, input: unknown): Promise<string> {
    const q = SubAsk.safeParse({ tool, input }); if (!q.success) throw new Error(q.error.issues.map((i) => `${i.path.slice(1).join('.') || tool}: ${i.message}`).join('; '))
    if (!this.askHub || a.cancelled) throw new Error('The hub cannot be reached. Try again later.')
    if (q.data.tool === 'start_subsessions') {
      const { tasks, ignore_uncommitted } = q.data.input, n = await uncommitted(a.path)
      if (n && !ignore_uncommitted) throw new Error(`There are ${n} uncommitted changes, which sub-sessions would not see. Commit what they need, or call this again with ignore_uncommitted if they do not need it. Do not commit changes of the user without asking.`)
      const d = await ask({ tool: 'Sub-sessions', command: clean(tasks.map((t) => `${t.name}\n${t.prompt}`).join('\n\n')), reason: `Starts ${tasks.length} ${tasks.length === 1 ? 'agent' : 'agents'}, each in its own worktree.`, auto: mode !== 'plan', canReply: true })
      if (d.decision !== 'allow') return 'The user denied this.' + (d.message ? ` They said: ${d.message}` : ' Do not retry it; explain or ask how to continue.')
      if (!this.askHub) throw new Error('The hub cannot be reached. Look at list_subsessions before you try again.')
    }
    return this.askHub(a.runId, q.data)
  }
  private removing = new Set<string>()
  private busy = (path: string) => [...this.active.values()].some((a) => a.path === path || a.path.startsWith(path + '/'))
  private adding: Promise<unknown> = Promise.resolve()
  /** One at a time, so that asking twice for the same one makes it once. */
  private addWorktree(p: RpcParams<'worktree.create'>): Promise<{ checkoutId: string }> {
    const next = this.adding.then(async () => {
      if (this.store.worktrees().some((w) => w.id === p.id)) return { checkoutId: p.id }
      const c = this.checkout(p.checkoutId), from = this.store.worktrees().find((w) => w.id === c.id), repo = from?.repo ?? c.path, key = p.id.replace(/[^A-Za-z0-9]/g, '').slice(-12)
      const path = join(realpathSync(DATA_DIR), 'worktrees', key, git.projectName(repo)), branch = await worktrees.add(repo, c.path, path, p.name, key.slice(-5).toLowerCase(), p.from)
      try { this.store.db.prepare('insert into worktrees(id,project,projectId,label,path,repo,branch,digest,setup) values (?,?,?,?,?,?,?,?,?)').run(p.id, from?.project ?? c.id, c.projectId, c.label, path, repo, branch, '', p.setup.command.trim() || p.setup.copy.length ? JSON.stringify({ ...p.setup, from: c.path }) : null) } catch (e) { await git.removeWorktree(repo, path, branch); throw e }
      this.onInventory(await this.inventory())
      return { checkoutId: p.id }
    })
    this.adding = next.catch(() => {}); return next
  }
  /** Shown as the first step of the turn. A failure is reported and the agent still starts: it may be able to help. */
  private async makeReady(a: Active, checkout: string) {
    const w = this.store.worktrees().find((x) => x.id === checkout); if (!w?.setup) return
    const s = JSON.parse(w.setup) as WorktreeSetup & { from: string }, item = 'setup-' + a.runId, command = s.command.trim()
    this.emit(a, { type: 'tool_started', item, name: 'Setup', summary: clean(command || `Copy ${s.copy.join(', ')}`).slice(0, 4000) })
    let notes: string[] = [], r = { code: 0, out: '' }
    if (s.copy.length) try { notes = worktrees.copyFiles(s.from, w.path, s.copy) } catch { notes = [`${s.from} could not be read, so nothing was copied.`] }
    if (command && !a.cancelled) r = await worktrees.setup(w.path, command, a.runId)
    this.emit(a, { type: 'tool_finished', item, status: r.code || a.cancelled ? 'failed' : 'completed', exitCode: command ? r.code : undefined, output: bound(clean([...notes, r.out.trim()].filter(Boolean).join('\n')), LIMITS.output - 200) })
    if (a.cancelled) return // the next turn does it again
    this.store.db.prepare('update worktrees set setup=null where id=?').run(w.id)
    if (r.code) this.emit(a, { type: 'notice', level: 'warn', code: 'setup', message: `The setup command of this project failed with exit code ${r.code}. The agent starts anyway.`, recovery: 'Change the command in the project settings. It runs once in each new worktree.' })
  }

  private async permissionChanged(a: Active) {
    if (a.permission === 'all') for (const id of [...a.auto]) a.asks.get(id)?.('allow')
    await a.running?.permissionChanged?.()
  }

  private async execute(a: Active, p: RpcParams<'run.start'>, profile: LocalProfile, c: { id: string; worktree: boolean }) {
    const home = c.id === HOME
    const t0 = Date.now(), refs = new ImageRefs(); let shown = 0
    const show = (item: string, i: { name: string; data: string } | null, src?: string) => { if (i && this.images && shown < LIMITS.shown) { shown++; this.emit(a, { type: 'image', item, src, ...i }) } }
    const text = new TextBatch((item, delta) => {
      for (let i = 0; i < delta.length; i += 50_000) this.emit(a, { type: 'text', item, delta: delta.slice(i, i + 50_000) })
      // Copied now: the agent may overwrite or delete the file later in the turn.
      for (const src of refs.push(item, delta)) show(item, readImage(a.path, src), src)
    })
    const scratch = join(DATA_DIR, 'scratch', a.runId); let served: Awaited<ReturnType<typeof serveTools>> = null
    let out: Awaited<Running['done']>
    try {
      mkdirSync(scratch, { recursive: true, mode: 0o700 })
      if (c.worktree) await this.makeReady(a, c.id)
      if (a.cancelled) throw new Error('')
      const ask = (q: Approval): Promise<Answer> => {
          text.flush(true)
          if (a.cancelled) return Promise.resolve({ decision: 'deny' })
          const level = a.permission ?? (profile.permission === 'acceptEdits' ? 'edits' : null)
          if ((level === 'all' && (q.auto || q.edit)) || (level === 'edits' && q.edit)) return Promise.resolve({ decision: 'allow' })
          return new Promise((ok) => {
            const approvalId = randomUUID(), expiresAt = Date.now() + APPROVAL_TTL
            const settle: Parameters<typeof a.asks.set>[1] = (d, x) => { if (!a.asks.delete(approvalId)) return; a.auto.delete(approvalId); clearTimeout(t); this.emit(a, { type: 'approval_resolved', approvalId, decision: d, reply: clean(x?.answers ? Object.values(x.answers).join(' · ') : x?.message ?? '').slice(0, 8000) || null }); ok({ ...x, decision: d === 'allow' ? 'allow' : 'deny' }) }
            const t = setTimeout(() => settle('expired'), APPROVAL_TTL)
            a.asks.set(approvalId, settle); if (q.auto) a.auto.add(approvalId)
            this.emit(a, { type: 'approval_requested', approvalId, item: q.item, tool: q.tool, command: bound(q.command, 90_000), cwd: q.cwd ?? a.path, reason: q.reason?.slice(0, 4000), questions: q.questions, canReply: q.canReply, expiresAt })
          })
        }
      if (p.tools && this.askHub && await git.maybe(a.path, ['rev-parse', '--verify', '-q', 'HEAD'])) served = await serveTools((tool, input) => this.useTool(a, p.mode, ask, tool, input))
      a.running = adapterFor(profile).start({
        background: this.background ? (tasks) => { text.flush(true); a.resting = !!tasks; this.emit(a, { type: 'background', tasks: tasks && tasks.slice(0, 20).map((t) => clean(t).slice(0, 300)) }) } : undefined,
        tools: served?.tools, nested: !!this.askHub,
        runId: a.runId, prompt: p.prompt, mode: p.mode, effort: p.effort, images: p.images, scratch, cwd: a.path, home, model: p.model, nativeId: p.nativeId, profile, env: profileEnv(profile, a.runId), permission: () => a.permission,
        emit: (b) => { text.flush(true); this.emit(a, b) }, text: (i, d) => text.push(i, d),
        image: (item, i) => { text.flush(true); show(item, 'path' in i ? readImage(a.path, i.path) : sniff(i.data)) },
        ask,
      })
      if (a.cancelled) a.running.cancel()
      out = await a.running.done
    } catch (e: any) { out = { status: 'failed', error: clean(e.message ?? 'Unknown error').slice(0, 2000) } }
    for (const f of [...a.asks.values()]) f('cancelled')
    text.flush(true)
    rmSync(scratch, { recursive: true, force: true }); served?.close()
    // The turn is over only when nothing it started is still running.
    const q = await quiesce(a.runId, out.status === 'completed' ? 4000 : 2500)
    if (q.remaining) this.emit(a, { type: 'notice', level: 'error', code: 'not_quiet', message: `${q.remaining} process(es) from this turn could not be stopped. The files may still change.` })
    const status = a.cancelled && !(a.rested && a.reason === 'cancelled') ? a.reason! : a.rested ? 'completed' : out.status
    this.active.delete(a.runId)
    this.store.finish(a.runId, status, this.wrap(a, { type: 'run_finished', status, error: status === 'interrupted' ? 'The daemon shut down during this turn. Check the files before continuing.' : out.error, nativeId: out.nativeId, durationMs: Date.now() - t0, usage: out.usage }))
    this.onEvent(); this.onInventory()
  }
  private cancel(a: Active, reason: 'cancelled' | 'interrupted') {
    if (a.cancelled) return
    a.cancelled = true; a.reason = reason; a.rested = a.resting
    for (const f of [...a.asks.values()]) f('cancelled')
    a.running?.cancel()
    // Backstop for an agent or command that ignores the polite request.
    setTimeout(() => { if (this.active.has(a.runId)) void quiesce(a.runId) }, 1500)
  }
  async stopAll(reason: 'cancelled' | 'interrupted') {
    for (const a of this.active.values()) this.cancel(a, reason)
    await this.terminals.keep([])
    for (const end = Date.now() + 15_000; this.active.size && Date.now() < end;) await new Promise((r) => setTimeout(r, 50))
  }
}
