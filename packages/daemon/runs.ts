import { existsSync, realpathSync, rmdirSync } from 'node:fs'
import { hostname, userInfo } from 'node:os'
import { dirname, join } from 'node:path'
import { BOX, HOME, inBox, Rpc, type BoxSpec, type Checkout, type Inventory, type RpcName, type RpcParams, type RpcResult } from '../protocol/index.ts'
import { DATA_DIR, loadConfig, loadCredential, saveConfig, VERSION, type Config, type LocalProject } from './config.ts'
import { publicKey } from './box.ts'
import { Boxes } from './boxes.ts'
import { dirOf } from './podman.ts'
import { Store } from './store.ts'
import { clean } from './redact.ts'
import { deleteBranch, listBranches, removeTree } from './branches.ts'
import * as git from './git.ts'
import { choose, friendly } from './names.ts'
import { merge, tidy } from './subs.ts'
import { Terminals, terminalSupport } from './terminals.ts'
import { deleteTree, listTrees } from './trees.ts'
import * as worktrees from './worktrees.ts'
import { activeAt, create, createFolder, discover, each, homeFolder, list, projectsFolder } from './projects.ts'
import { adapterFor, usable } from './adapters/index.ts'
import type { Checked } from './adapters/types.ts'
import { Turns } from './turns.ts'
import { Watch } from './watch.ts'
import { Pipes } from './pipes.ts'

const MAX_CHECKOUTS = 500 // the protocol's limit
export class Runner {
  store = new Store()
  health = new Map<string, Checked>()
  onEvent = () => {}
  turns = new Turns(this.store, () => this.onEvent(), () => { void this.watch.check().then(() => this.onInventory()) })
  watch = new Watch(this.store, { places: () => this.checkouts().map((c) => c.path), changed: () => this.onInventory(), ours: (x) => x.kind === 'tree' ? x.name.startsWith(this.root() + '/') : x.name.startsWith('sessions/') && this.store.folder(x.name.slice(9)) })
  /** Requests being answered, so a restart does not cut one short. */
  calls = 0
  closing = false
  terminals = new Terminals()
  pipes = new Pipes()
  boxes = new Boxes(this.store, { logins: (s) => this.logins(s), changed: () => this.onInventory(), terminals: this.terminals })
  self: () => Pick<Inventory, 'build' | 'selfUpdate' | 'update'> = () => ({})
  onUpdate = () => {}
  onInventory: (now?: Inventory) => void = () => {}
  constructor(public cfg: Config) {}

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
    if (inBox(id)) throw new Error('A session in a box cannot do this yet.')
    const c = this.checkouts().find((x) => x.id === id)
    if (!c) throw new Error('That checkout is not registered on this machine.')
    if (this.removing.has(c.path)) throw new Error('This worktree is being deleted.')
    let real; try { real = realpathSync(c.path) } catch { throw new Error(`${c.path} no longer exists.`) }
    if (real !== c.path) throw new Error(`${c.path} now points somewhere else. Register it again.`)
    return c
  }
  /** The logins a box gets, always in the same order, so that it is not made again without need. */
  private logins(s: BoxSpec) { return this.cfg.profiles.filter((p) => usable(p) && (!s.logins || s.logins.includes(p.id))).sort((a, b) => a.id < b.id ? -1 : 1) }
  /** Where boxes pass through on their way to another machine. */
  private hub() { if (this.closing) throw new Error('The daemon is restarting. Try again in a few seconds.'); return { url: this.cfg.hub!, bearer: `${this.cfg.machineId}.${loadCredential()}` } }
  private folder() { const f = projectsFolder(this.cfg.folder); if (!f) throw new Error('The projects folder of this machine does not exist.'); return f }
  private last: Promise<unknown> = Promise.resolve()
  /** One at a time, so an older answer never arrives after a newer one. */
  inventory(): Promise<Inventory> { const next = this.last.then(() => this.read()); this.last = next.catch(() => {}); return next }
  private async read(): Promise<Inventory> {
    const checkouts = await each(this.checkouts().filter((c) => existsSync(c.path)).slice(0, MAX_CHECKOUTS), async (c): Promise<Checkout> => ({ id: c.id, projectId: c.projectId, project: c.label, path: c.path, branch: await git.branch(c.path), worktree: c.worktree, name: c.worktree ? this.store.named(c.id)?.name : undefined, activeAt: activeAt(c.path) }))
    return {
      folder: projectsFolder(this.cfg.folder) ?? undefined, home: homeFolder(),
      hostname: hostname(), osUser: userInfo().username, daemonVersion: VERSION, branches: true, worktrees: true, trees: true, named: true, made: this.watch.made(), subs: true, files: true, carry: true, access: true, moves: true, terminal: homeFolder() ? terminalSupport() : undefined, boxes: await this.boxes.view(), ...this.self(), checkouts,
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
      const thread = inBox(p.checkoutId)
      if (thread) {
        await this.boxes.start(thread, p.box, profile, async (box) => { if (!(await this.turns.start(p, profile, { id: p.checkoutId, path: join(dirOf(thread), 'home'), worktree: false }, box))) throw new Error('This turn is stale and was not started.') })
        void this.boxes.tick(); return { accepted: true }
      }
      const c = this.checkout(p.checkoutId)
      if (c.id !== HOME && this.store.paths().includes(c.path)) throw new Error('Another turn is still using this checkout.')
      if (c.id !== HOME) await this.watch.before(c.path)
      if (!(await this.turns.start(p, profile, c))) throw new Error('This turn is stale and was not started.')
      if (c.id !== HOME) this.watch.started(p.runId, p.threadId, c.path)
      if (c.worktree) this.store.db.prepare('update worktrees set used=1 where id=?').run(c.id)
      return { accepted: true }
    },
    'run.cancel': (p) => this.turns.cancel(p),
    'run.say': (p) => this.turns.order('run.say', p),
    'run.permission': (p) => this.turns.order('run.permission', p),
    'runs.status': (p) => Object.fromEntries(p.runIds.map((id) => [id, (this.store.run(id)?.status ?? 'missing') as 'running'])),
    'approval.resolve': (p) => this.turns.order('approval.resolve', p),
    // The home directory is not treated as a repository, even if it is one: listing and comparing all of it would take very long.
    'files.search': async (p) => ({ files: p.checkoutId === HOME ? [] : inBox(p.checkoutId) ? await this.boxes.search(inBox(p.checkoutId)!, p.query) : await git.searchFiles(this.checkout(p.checkoutId).path, p.query) }),
    'checkout.diff': (p) => p.checkoutId === HOME ? { files: [], truncated: false, branch: null, head: null } : inBox(p.checkoutId) && !p.tree ? this.boxes.diff(inBox(p.checkoutId)!) : git.checkoutDiff(p.tree ? this.madeTree(p.tree) : this.checkout(p.checkoutId).path),
    'handoff.inspect': (p) => { const own = p.checkoutId === HOME ? HOME : inBox(p.checkoutId) ? BOX : null; if (own) return { projectId: own, head: null, branch: null, files: [], untracked: [], blockers: [], patchBytes: 0, digest: own }; const c = this.checkout(p.checkoutId); return git.inspect(c.path, c.projectId) },
    'handoff.check': async (p) => { const r = await this.project(p.projectId); return r ? { blockers: await git.checkBase(this.checkout(r.id).path, p.base), checkoutId: r.id } : { blockers: [`This project was not found on the destination. Clone it there${this.cfg.folder ? ` into ${this.cfg.folder}` : ', in the home directory'}.`], checkoutId: null } },
    'handoff.export': (p) => { const c = this.checkout(p.checkoutId); if (this.store.paths().includes(c.path)) throw new Error('The source checkout is still in use.'); return git.exportBundle(c.path, c.projectId, p.digest, p.untracked) },
    'handoff.prepare': async ({ handoffId, bundle }) => {
      const had = this.store.worktrees().find((w) => w.id === handoffId)
      if (had) return { checkoutId: had.id }
      const r = await this.project(bundle.projectId)
      if (!r) throw new Error('This project was not found on the destination.')
      const repo = this.checkout(r.id).path, name = await this.place(handoffId, repo), path = join(this.root(), name, git.projectName(repo)), branch = `sessions/${name}`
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
    'handoff.carry': async (p) => {
      const [from, to] = [p.from, p.to].map((id) => this.cfg.profiles.find((x) => x.id === id && usable(x)))
      if (!from || !to) return { possible: false }
      const a = adapterFor(to), possible = a === adapterFor(from) && from.adapter === to.adapter && !!(await a.carry?.(from, to, p.nativeId, p.copy, this.boxes.holds(p.nativeId, to)))
      if (possible && p.copy) this.store.carry(p.nativeId, to.id)
      return { possible }
    },
    'branches.list': (p) => listBranches(this.checkout(p.checkoutId).path, p.fetch, this.busy),
    'branches.delete': async (p) => {
      const cwd = this.checkout(p.checkoutId).path, tree = p.local ? p.worktree?.path : undefined
      if (!tree) return deleteBranch(cwd, p, this.busy)
      return this.remove(tree, () => deleteBranch(cwd, p, this.busy))
    },
    'worktrees.list': async (p) => { const ids = new Map(this.store.worktrees().map((w) => [w.path, w.id])), known = p.known && new Set([...p.known, ...ids.keys(), ...this.store.made().filter((m) => m.kind === 'tree').map((m) => m.name)]), l = await listTrees(this.places(), p.fetch, this.busy, known && ((path) => known.has(path))); return { ...l, trees: l.trees.map((t) => { const id = ids.get(t.path); return { ...t, name: id && this.store.named(id)?.name } }) } },
    'worktrees.rename': async (p) => {
      const w = this.store.worktrees().find((w) => w.path === p.path); if (!w) throw new Error('This worktree was not made by JibJarb, or it was deleted.')
      this.store.rename(w.id, p.name); this.onInventory(await this.inventory()); return { ok: true }
    },
    'worktrees.delete': (p) => this.remove(p.path, () => deleteTree(this.places(), p, this.busy)),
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
    'terminal.box': async (p) => {
      const ready = () => { if (this.closing) throw new Error('The daemon is restarting. Try again in a few seconds.') }; ready()
      const b = await this.boxes.enter(p.thread); ready(); return this.terminals.open(p.owner, { cols: p.cols, rows: p.rows }, b)
    },
    'terminal.keep': async (p) => { await this.terminals.keep(p.owners); return { ok: true } },
    'box.look': (p) => this.boxes.measure(p.thread),
    'box.send': (p) => this.boxes.send(p.thread, p.move, this.hub()),
    'box.receive': (p) => this.boxes.receive(p.thread, p.move, p.box, this.hub()),
    'box.drop': (p) => { this.boxes.drop(p.move); return { ok: true } },
    'box.key': async (p) => ({ publicKey: await publicKey(p.key) }),
    'box.delete': (p) => this.boxes.delete(p.thread, p.force),
    'box.stop': async (p) => { await this.boxes.stop(p.thread, (r) => this.turns.cancel(r)); return { ok: true } },
    'box.keep': (p) => { void this.boxes.keep(p.threads); return { ok: true } },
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
  private removing = new Set<string>()
  /** Deletes a worktree with `f`, and forgets it once it is gone. */
  private async remove<T>(tree: string, f: () => Promise<T>): Promise<T> {
    if (this.removing.has(tree)) throw new Error('This worktree is being deleted.')
    this.removing.add(tree) // no turn starts in it from here on
    try { return await f() } finally {
      this.removing.delete(tree)
      if (!existsSync(tree)) { if (this.store.db.prepare('delete from worktrees where path=?').run(tree).changes) try { rmdirSync(dirname(tree)) } catch {} // the folder made for it, unless something is left in it
        this.found = this.found.filter((x) => x.root !== tree); this.onInventory(await this.inventory()) }
    }
  }
  /** Every folder that may belong to a repository with worktrees. */
  private places() { return [...this.checkouts().filter((c) => !c.worktree), ...this.store.worktrees().map((w) => ({ path: w.repo, label: w.label }))] }
  private busy = (path: string) => this.store.paths().some((p) => p === path || p.startsWith(path + '/')) || this.store.made().some((m) => m.kind === 'tree' && m.name === path && this.store.running().some((r) => r.thread === m.thread))
  /** Only a worktree that a session made, never just any folder. */
  private madeTree(path: string) { if (!this.store.made().some((m) => m.kind === 'tree' && m.name === path && m.thread) || !existsSync(path) || realpathSync(path) !== path) throw new Error('This worktree does not exist any more.'); return path }
  private root() { return join(realpathSync(DATA_DIR), 'worktrees') }
  /** The folder and branch name of a worktree: the one it had, the one the user wants, or a friendly one. */
  private async place(id: string, repo: string, wanted?: string) {
    return this.store.named(id)?.folder ?? choose(this.root(), wanted, async (n) => !!(await git.maybe(repo, ['rev-parse', '--verify', '-q', `refs/heads/sessions/${n}`])), (folder, name) => this.store.take(id, folder, name))
  }
  private adding: Promise<unknown> = Promise.resolve()
  /** One at a time, so that asking twice for the same one makes it once. */
  private addWorktree(p: RpcParams<'worktree.create'>): Promise<{ checkoutId: string }> {
    const next = this.adding.then(async () => {
      const had = this.store.worktrees().find((w) => w.id === p.id)
      if (had && existsSync(had.path)) return { checkoutId: p.id }
      if (had) { await removeTree(had.repo, had.path).catch(() => {}); this.store.db.prepare('delete from worktrees where id=?').run(had.id) } // deleted by hand
      const c = this.checkout(p.checkoutId), from = this.store.worktrees().find((w) => w.id === c.id), repo = from?.repo ?? c.path, old = p.id.startsWith('wt-') ? p.id.slice(-12) : p.id.slice(0, 13)
      // One that was deleted comes back at the same path, where the agent finds its conversation.
      if (p.again && !this.store.named(p.id)) this.store.take(p.id, old, friendly()) // deleted before they had names
      const name = await this.place(p.id, repo, p.label), path = join(this.root(), name, git.projectName(repo)), branch = await worktrees.add(repo, c.path, path, name, p.from, p.again)
      try { this.store.db.prepare('insert into worktrees(id,project,projectId,label,path,repo,branch,digest,setup) values (?,?,?,?,?,?,?,?,?)').run(p.id, from?.project ?? c.id, c.projectId, c.label, path, repo, branch, '', p.setup.command.trim() || p.setup.copy.length ? JSON.stringify({ ...p.setup, from: c.path }) : null) } catch (e) { await git.removeWorktree(repo, path, branch); throw e }
      this.onInventory(await this.inventory())
      return { checkoutId: p.id }
    })
    this.adding = next.catch(() => {}); return next
  }
  async stopAll(reason: 'cancelled' | 'interrupted') { await Promise.all([this.turns.stopAll(reason), this.terminals.keep([])]) }
}
