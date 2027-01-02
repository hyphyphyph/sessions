import { randomUUID } from 'node:crypto'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { rename, rm, statfs } from 'node:fs/promises'
import { join } from 'node:path'
import { boxOf, BOX_HOME, inBox, LIMITS, type BoxRepo, type BoxSpec, type BoxState, type FileDiff, type Inventory } from '../protocol/index.ts'
import { adapterFor } from './adapters/index.ts'
import { DATA_DIR, type LocalProfile } from './config.ts'
import { rank, secretName, splitDiff } from './git.ts'
import { Box, container, getImage, imageOf, open, plain, type Step } from './box.ts'
import { GUIDES } from './furnish.ts'
import * as move from './move.ts'
import { dirOf, nameOf, OWNER, podman, trouble } from './podman.ts'
import { each } from './projects.ts'
import { terminalSupport } from './terminals.ts'
import type { Store } from './store.ts'

const EVERY = Number(process.env.SESSIONS_BOX_MS ?? 3000), IDLE = Number(process.env.SESSIONS_BOX_IDLE_MS ?? 30 * 60_000), MINUTE = 60_000

// ---------- Git, which only ever runs in the box ----------
/** Goes to each repository in the home, also to worktrees inside of one, with its folder in $d. Hidden folders of the home itself belong to programs. */
export const REPOS = (depth: number, work: string) => `export GIT_OPTIONAL_LOCKS=0 LC_ALL=C; git() { command git -c core.quotePath=false -c core.fsmonitor=false -c core.bigFileThreshold=1m "$@"; }
cd ${BOX_HOME} || exit 1
{ [ ! -e .git ] || echo ./.git; find . -maxdepth ${depth} \\( -name node_modules -o -path './.*' \\) -prune -o -name .git -print -prune 2>/dev/null; } | sort | head -n 100 | while IFS= read -r g; do d=\${g%/.git}; d=\${d#./}; ( cd -- "$d" 2>/dev/null || exit; ${work} ) </dev/null; done`
// What Git cannot tell counts as work, so that nothing is deleted because of an error.
const STATE = `b=$(git symbolic-ref --short -q HEAD); if s=$(git status --porcelain --no-renames 2>/dev/null); then n=$(printf '%s' "$s" | grep -c ''); else n=1; fi
r=; for x in HEAD refs/stash; do git rev-parse -q --verify "$x" >/dev/null 2>&1 && r="$r $x"; done; if [ -n "$r" ]; then a=$(git rev-list --count --branches $r --not --remotes 2>/dev/null || echo 1); else a=0; fi; printf '%s\\0%s\\0%s\\0%s\\0' "$d" "$b" "$n" "$a"`
// With an index of its own, in which new files are announced, one comparison shows everything and the repository stays as it is.
const DIFF = `b=$(git symbolic-ref --short -q HEAD); h=$(git rev-parse -q --verify HEAD); i=$(mktemp); x=$(git rev-parse --git-path index); if [ -f "$x" ]; then cp "$x" "$i"; else rm -f "$i"; fi
export GIT_INDEX_FILE="$i"; git add -N . >/dev/null 2>&1; printf '%s\\0%s\\0%s\\0%s\\0' "$1" "$d" "$b" "$h"; git diff --no-ext-diff --no-textconv --no-renames --no-color --src-prefix=a/ --dst-prefix=b/ -U3 "\${h:-$(git hash-object -t tree /dev/null)}" 2>/dev/null | head -c "$2"; rm -f "$i"`
const FILES = `printf '%s\\0%s\\0' "$1" "$d"; git ls-files -co --exclude-standard --deduplicate -z 2>/dev/null`
const num = (s: string) => Math.max(0, Math.trunc(Number(s)) || 0)
async function repos(b: Box, depth: number, ms: number): Promise<BoxRepo[]> {
  const r = await b.ask(REPOS(depth, STATE), [], { ms }); if (r.code) throw new Error(`The box could not be looked at. ${r.err.slice(-300)}`)
  const f = r.out.toString().split('\0'), out: BoxRepo[] = []
  for (let i = 0; i + 4 < f.length; i += 4) out.push({ path: f[i]!.slice(0, 1000), branch: f[i + 1]!.slice(0, 300) || null, changed: num(f[i + 2]!), ahead: num(f[i + 3]!) })
  return out.sort((a, b) => a.path < b.path ? -1 : 1)
}
/** Where programs in a box listen, from the kernel, so nothing has to be started for it. */
export function listening(pid: number): number[] {
  const all = new Set<number>()
  for (const f of ['tcp', 'tcp6']) try {
    for (const l of readFileSync(`/proc/${pid}/net/${f}`, 'utf8').split('\n').slice(1)) { const [, at, , state] = l.trim().split(/\s+/); if (state === '0A' && /^(0{8}|0100007F|0{32}|0{24}01000000|0{16}FFFF0000(0{8}|0100007F)):/.test(at!)) all.add(parseInt(at!.split(':')[1]!, 16)) }
  } catch { /* it has just ended */ }
  return [...all].sort((a, b) => a - b).slice(0, 50)
}

const quiet: Step = (_name, _summary, f) => f()
/** All boxes of this machine, for the daemon. Turns open theirs by themselves, in their own process. */
export class Boxes {
  constructor(private store: Store, private o: { logins: (s: BoxSpec) => LocalProfile[]; changed: () => void; /** The terminals in them. */ terminals: { uses: (thread: string) => boolean; leaveBox: (thread: string) => Promise<void> } }) {}

  // ---------- whether there can be any ----------
  private why: string | null = null; private asked?: Promise<void>; private at = 0
  check() { this.at = Date.now(); return this.asked = trouble().catch((e) => String(e.message)).then((w) => { const news = w !== this.why; this.why = w; if (news) this.o.changed() }) }
  async view(): Promise<NonNullable<Inventory['boxes']>> {
    await (this.asked ?? this.check())
    return { ready: !this.why, shell: !!terminalSupport(), ...(this.why ? { why: this.why.slice(0, 500) } : {}), list: this.store.boxes().slice(-1000).map((r) => this.state(r.thread, r.state)) }
  }
  private state(thread: string, repos: string): BoxState { const pid = this.up.get(thread); return { thread, running: !!pid, repos: JSON.parse(repos), ports: this.ports.get(thread) ?? [] } }

  // ---------- one thing at a time in each box ----------
  private last = new Map<string, Promise<unknown>>()
  lock<T>(thread: string, f: () => Promise<T>): Promise<T> {
    const next = (this.last.get(plain(thread)) ?? Promise.resolve()).then(f), over = next.then(() => {}, () => {}); this.last.set(thread, over)
    void over.then(() => { if (this.last.get(thread) === over) this.last.delete(thread) }); return next
  }
  runs(thread: string) { return this.store.running().filter((r) => r.checkout === boxOf(thread)) }
  private idle(thread: string) { if (this.runs(thread).length) throw new Error('A turn is still running in this box.') }

  // ---------- moving one to another machine ----------
  private moving = new Map<string, { id: string; stop: AbortController }>(); private cleared?: Promise<void>
  /** Under the lock for as long as it takes. What cannot wait for that is refused. */
  private async move<T>(thread: string, id: string, f: (stop: AbortSignal) => Promise<T>): Promise<T> {
    const stop = new AbortController(); this.still(plain(thread)); this.moving.set(thread, { id, stop })
    try { await this.cleared; return await this.lock(thread, async () => { this.idle(thread); await this.o.terminals.leaveBox(thread); return f(stop.signal) }) } finally { this.moving.delete(thread); this.used.set(thread, Date.now()) }
  }
  private still(thread: string) { if (this.moving.has(thread)) throw new Error('This box is just being moved. Try again in a moment.') }
  /** The hub has given up on it. */
  drop(id: string) { for (const m of this.moving.values()) if (m.id === id) m.stop.abort() }
  async measure(thread?: string): Promise<{ bytes: number; left: string[]; free: number }> {
    const b = thread ? await this.running(thread) : null, s = await statfs(DATA_DIR); return { ...(b ? await move.look(b) : { bytes: 0, left: [] }), free: s.bavail * s.bsize }
  }
  /** The box stays as it is. */
  send(thread: string, id: string, hub: move.Hub): Promise<move.Sum> {
    return this.move(thread, id, async (stop) => {
      const row = this.store.box(thread); if (!row || !existsSync(dirOf(thread))) throw new Error('The box of this session is not on this machine any more.')
      return move.send(await this.wake(thread, JSON.parse(row.spec)), hub, id, { cloned: JSON.parse(row.cloned), state: JSON.parse(row.state) }, stop)
    })
  }
  /** Beside what may be here from before, which is replaced only once all has arrived. */
  receive(thread: string, id: string, spec: BoxSpec, hub: move.Hub): Promise<move.Sum> {
    return this.move(thread, id, async (stop) => {
      if (this.why) { await this.check(); if (this.why) throw new Error(this.why) }
      plain(spec.key); const dir = join(DATA_DIR, 'boxes', '.move-' + plain(id)), image = imageOf(spec); await getImage(this.store, image, { runId: 'box-' + randomUUID(), step: quiet })
      try {
        const { head, ...sum } = await move.receive(hub, id, dir, image, stop); await this.erase(thread); await rename(dir, dirOf(thread))
        this.store.putBox({ thread, spec: JSON.stringify(spec), cloned: JSON.stringify(head.cloned), state: JSON.stringify(head.state) })
        // Its logins are others than the one the conversation began with, which Claude wants to be told.
        const talks = move.talks(dirOf(thread)); if (talks.length) for (const p of this.o.logins(spec)) if (p.adapter === 'claude' && await adapterFor(p).carry?.(p, p, talks[0]!, false, true).catch(() => false)) for (const n of talks) this.store.carry(n, p.id)
        this.unknown = true; this.o.changed(); return sum
      } finally { await move.wipe(dir).catch((e) => console.error('left from a move:', e.message)) }
    })
  }

  /** Before a turn. `go` records it, still under the lock, so that nothing stops or deletes the box in between. */
  async start(thread: string, asked: BoxSpec | undefined, profile: LocalProfile, go: (box: { spec: BoxSpec; logins: LocalProfile[] }) => Promise<void>) {
    this.still(thread)
    return this.lock(thread, async () => {
      const spec = asked ?? this.spec(thread); if (!spec) throw new Error('The hub did not say what this box is made of.')
      if (this.why) { await this.check(); if (this.why) throw new Error(this.why) }
      const logins = this.o.logins(spec); if (!logins.some((p) => p.id === profile.id)) throw new Error(`The project does not allow ${profile.label} in its boxes.`)
      if (this.runs(thread).length) throw new Error('Another turn is still using this box.')
      plain(spec.key); this.store.keepBox(thread, JSON.stringify(spec)); await go({ spec, logins })
    })
  }
  private spec(thread: string): BoxSpec | null { const r = this.store.box(thread); return r ? JSON.parse(r.spec) : null }
  /** The running box of a session, started if need be. Null if it never had one. */
  private async running(thread: string): Promise<Box | null> {
    const spec = this.spec(plain(thread)); if (!spec || !existsSync(dirOf(thread))) return null
    if ((await container(nameOf(thread)))?.running) return new Box(thread)
    return this.lock(thread, () => this.wake(thread, spec))
  }
  private async wake(thread: string, spec: BoxSpec) {
    if ((await container(nameOf(thread)))?.running) return new Box(thread)
    if (this.runs(thread).length) throw new Error('The box is just being started. Try again in a moment.')
    const b = await open(this.store, { thread, spec, logins: this.o.logins(spec), runId: 'box-' + randomUUID(), step: quiet }); this.used.set(thread, Date.now()); this.unknown = true; return b
  }

  /** For a terminal. */
  async enter(thread: string): Promise<Box> {
    this.still(plain(thread)); const b = await this.running(thread); if (!b) throw new Error('This session has no box here yet. Its first message makes it.')
    this.still(thread); this.used.set(thread, Date.now()); return b
  }

  // ---------- what is in them ----------
  async diff(thread: string): Promise<{ files: FileDiff[]; truncated: boolean; branch: string | null; head: string | null }> {
    const b = await this.running(thread), files: FileDiff[] = [], at: { branch: string | null; head: string | null }[] = []; if (!b) return { files, truncated: false, branch: null, head: null }
    const mark = randomUUID(), most = LIMITS.diff * 10, r = await b.ask(REPOS(3, DIFF), [mark, String(most)], { max: most * 4, ms: 60_000 }); if (r.code) throw new Error(`The box could not be looked at. ${r.err.slice(-300)}`)
    let truncated = r.cut
    for (const part of r.out.toString().split(mark + '\0').slice(1)) {
      const [dir, branch, head] = part.split('\0', 3) as [string, string, string], patch = part.slice(dir.length + branch.length + head.length + 3); at.push({ branch: branch || null, head: head || null }); if (Buffer.byteLength(patch) >= most) truncated = true
      for (const f of splitDiff(patch)) files.push({ ...f, path: dir === '.' ? f.path : `${dir}/${f.path}`, ...(f.diff.startsWith('@@ -0,0 ') && secretName(f.path) ? { diff: 'Not shown: looks like a credential', additions: 0 } : {}) })
    }
    let budget = LIMITS.diff; for (const f of files) { if (f.diff.length > budget) { f.diff = f.diff.slice(0, budget) + '\n… truncated …'; truncated = true } budget = Math.max(0, budget - f.diff.length) }
    return { files: files.slice(0, LIMITS.files), truncated: truncated || files.length > LIMITS.files, ...(at.length === 1 ? at[0]! : { branch: null, head: null }) }
  }
  private listings = new Map<string, { at: number; files: Promise<string[]> }>()
  async search(thread: string, query: string): Promise<string[]> {
    let l = this.listings.get(thread)
    if (!l || Date.now() - l.at > 5000) {
      for (const [k, x] of this.listings) if (Date.now() - x.at > 5000) this.listings.delete(k)
      const files = this.running(thread).then(async (b) => {
        if (!b) return []; const mark = randomUUID(), r = await b.ask(REPOS(3, FILES), [mark], { max: 20_000_000 })
        return r.out.toString().split(mark + '\0').slice(1).flatMap((part) => { const [dir, ...names] = part.split('\0'); return names.slice(0, -1).map((n) => dir === '.' ? n : `${dir}/${n}`) })
      }).catch((): string[] => []); this.listings.set(thread, l = { at: Date.now(), files })
    }
    return rank(await l.files, query)
  }
  /** Whether a box has this conversation of Claude, which all logins in it then see. */
  holds(native: string, to: LocalProfile): boolean {
    if (!/^[\w-]+$/.test(native)) return false
    return this.store.boxes().some((r) => { const all = join(dirOf(r.thread), 'talk/claude/projects'); try { return readdirSync(all).some((d) => existsSync(join(all, d, native + '.jsonl'))) && this.o.logins(JSON.parse(r.spec)).some((p) => p.id === to.id) } catch { return false } })
  }

  // ---------- ending them ----------
  async stop(thread: string, cancel: (run: { runId: string; generation: number }) => Promise<unknown>) {
    this.still(thread)
    for (const r of this.runs(plain(thread))) await cancel({ runId: r.id, generation: r.generation })
    for (const end = Date.now() + 45_000; this.runs(thread).length && Date.now() < end;) await new Promise((r) => setTimeout(r, 50))
    await this.lock(thread, async () => { this.idle(thread); await this.halt(thread) }); await this.tick(true)
  }
  private async halt(thread: string) { if ((await container(nameOf(thread)))?.running) { const r = await podman(['stop', '-t', '5', nameOf(thread)]); if (r.code) throw new Error('The box could not be stopped.') } this.unknown = true }
  /** Deletes a box and its home. What would be lost is told instead, unless that is what the user wants. */
  async delete(thread: string, force: boolean): Promise<{ gone: boolean; repos: BoxRepo[] }> {
    const r = await this.lock(thread, async () => {
      this.idle(thread); const lost = force ? [] : await this.loses(thread); if (lost.length) return { gone: false, repos: lost }
      await this.erase(thread); return { gone: true, repos: [] }
    })
    if (r.gone) this.o.changed(); return r
  }
  private async loses(thread: string): Promise<BoxRepo[]> {
    const home = join(dirOf(thread), 'home'); if (!existsSync(home)) return []
    const top = readdirSync(home).filter((f) => f === '.git' || (!f.startsWith('.') && !GUIDES.includes(f))); if (!top.length) return [] // nothing but what programs keep for themselves
    const spec = this.spec(thread); if (!spec) throw new Error('It is not known what this box was made of, so it could not be looked at.')
    const all = await repos(await this.wake(thread, spec), 7, 60_000), loose = top.filter((f) => !all.some((r) => r.path === '.' || r.path === f || r.path.startsWith(f + '/')))
    return [...all.filter((r) => r.changed || r.ahead), ...(loose.length ? [{ path: '.', branch: null, changed: loose.length, ahead: 0 }] : [])].slice(0, 100)
  }
  private async erase(thread: string) {
    const dir = dirOf(thread), name = nameOf(thread), row = this.store.box(thread)
    if (row || existsSync(dir)) { if (await container(name)) { const r = await podman(['rm', '-f', '-t', '2', name]); if (r.code) throw new Error('The box could not be deleted.') } } else return
    try { await rm(dir, { recursive: true, force: true }) } catch { // not at once: a large one takes longer than the hub waits for a sign of life
      // Folders that are read-only, and files of other ids of the box. Only root in a box may delete all of those.
      const image = imageOf(row ? JSON.parse(row.spec) : { image: null }); await getImage(this.store, image, { runId: 'box-' + randomUUID(), step: quiet })
      await podman(['run', '--rm', '--pull', 'never', '--network', 'none', '--userns', 'keep-id', '--user', '0:0', '--security-opt', 'label=disable', '--label', `${OWNER}=${DATA_DIR}`, '--mount', `type=bind,"src=${dir.replaceAll('"', '""')}",dst=/box`, '--entrypoint', '/bin/sh', image, '-c', 'rm -rf /box/* /box/.[!.]*'], 10 * MINUTE)
      try { await rm(dir, { recursive: true, force: true }) } catch (e: any) { throw new Error(`Some files of the box could not be deleted: ${e.code}`) }
    }
    this.store.dropBox(thread); for (const m of [this.up, this.ports, this.used, this.next, this.worked]) m.delete(thread)
  }
  private keeping?: Promise<void>
  /** Tidies up after sessions that were deleted while this machine was offline. */
  keep(threads: string[]): Promise<void> {
    return this.keeping ??= (async () => {
      const wanted = new Set(threads), has = new Set(this.store.boxes().map((r) => r.thread)); try { for (const d of readdirSync(join(DATA_DIR, 'boxes'))) if (!d.startsWith('.')) has.add(d) } catch { /* none yet */ }
      for (const t of has) if (!wanted.has(t) && !this.runs(t).length) await this.delete(t, false).then((r) => { if (r.gone) console.log('deleted the box of', t, 'which has no session any more') }).catch((e) => console.error('box', t, e.message))
    })().finally(() => { this.keeping = undefined })
  }

  // ---------- watching them ----------
  /** The running ones, with their first process. `unknown`: one may have been started or ended since Podman was asked. */
  private up = new Map<string, number>(); private unknown = true; private ports = new Map<string, number[]>()
  private used = new Map<string, number>(); private next = new Map<string, number>(); private worked = new Set<string>(); private timer?: NodeJS.Timeout; private ticking: Promise<void> = Promise.resolve(); private waits = false; private told = ''
  watch() { this.cleared = move.leftovers().catch((e) => console.error('left from a move:', e.message)); this.timer = setInterval(() => void this.tick(), EVERY) }
  close() { clearInterval(this.timer) }
  tick(now = false): Promise<void> {
    if (this.waits && !now) return this.ticking
    this.waits = true; return this.ticking = this.ticking.then(async () => { this.waits = false; await this.look() }).catch((e) => console.error('boxes:', e.message))
  }
  private async look() {
    if (Date.now() - this.at > (this.why ? 30_000 : 5 * MINUTE)) void this.check()
    const rows = this.store.boxes(), busy = new Set(this.store.running().flatMap((r) => inBox(r.checkout) ?? [])); if (!rows.length || this.why) return
    // While nothing runs, Podman is left in peace.
    if (busy.size || this.up.size || this.unknown) {
      this.unknown = false; const r = await podman(['ps', '--filter', `label=${OWNER}=${DATA_DIR}`, '--format', '{{.Names}}\t{{.Pid}}']); if (r.code) { this.unknown = true; return void this.check() }
      const names = new Map(r.out.split('\n').filter(Boolean).map((l) => l.split('\t') as [string, string])); this.up = new Map(rows.flatMap((x) => { const pid = Number(names.get(nameOf(x.thread))); return pid ? [[x.thread, pid]] : [] }))
    }
    await each([...this.up], async ([thread, pid]) => {
      const ports = listening(pid), now = Date.now(), person = this.o.terminals.uses(thread); this.ports.set(thread, ports)
      if (busy.has(thread) || person || this.moving.has(thread) || ports.length || !this.used.has(thread)) this.used.set(thread, now)
      // Only turns and people change something, so after one it is looked at once more. A large repository is asked less often.
      if (busy.has(thread) || person) this.worked.add(thread); else if (!this.worked.has(thread) && this.next.has(thread)) { if (now - this.used.get(thread)! > IDLE) await this.lock(thread, async () => { if (!this.runs(thread).length) { await this.halt(thread); this.up.delete(thread) } }).catch((e) => console.error('box', thread, e.message)); return }
      if ((busy.has(thread) || person) && now < (this.next.get(thread) ?? 0)) return
      try { const l = JSON.stringify((await repos(new Box(thread), 3, 20_000)).slice(0, 100)); if (this.store.box(thread)?.state !== l) this.store.setBox(thread, 'state', l); if (!busy.has(thread)) this.worked.delete(thread) } catch { /* it has just ended, or is made again */ }
      this.next.set(thread, Date.now() + (Date.now() - now) * 10)
    })
    for (const t of this.ports.keys()) if (!this.up.has(t)) this.ports.delete(t)
    const all = JSON.stringify(this.store.boxes().map((r) => this.state(r.thread, r.state))); if (all !== this.told) { this.told = all; this.o.changed() }
  }
}
