import { existsSync, readFileSync, statSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import type { Made } from '../protocol/index.ts'
import { maybe } from './git.ts'
import type { MadeRow, Store } from './store.ts'

/** How often a repository is looked at while a turn runs in it, and all the others. */
const EVERY = Number(process.env.SESSIONS_WATCH_MS ?? 3000), SELDOM = 10
type Found = { kind: 'tree' | 'branch'; name: string; /** What a worktree has checked out. */ branch: string | null }
const key = (x: { kind: string; name: string }) => x.kind + ' ' + x.name

/** The Git directory of a folder, and the one all worktrees of its repository share. Without starting Git, because all folders are looked at every few seconds. */
function dirs(path: string): { own: string; common: string } | null {
  try {
    const at = join(path, '.git'); if (statSync(at).isDirectory()) return { own: at, common: at }
    const own = resolve(path, readFileSync(at, 'utf8').match(/^gitdir: (.+)$/m)![1]!), up = join(own, 'commondir')
    return { own, common: existsSync(up) ? resolve(own, readFileSync(up, 'utf8').trim()) : own }
  } catch { return null }
}
const head = (path: string) => { try { return readFileSync(join(dirs(path)!.own, 'HEAD'), 'utf8').match(/^ref: (.+)/)?.[1] ?? 'none' } catch { return '' } }

/** All branches and worktrees a repository has, except its own folder. Null if it cannot be read. */
async function read(repo: string): Promise<Found[] | null> {
  const [refs, list] = await Promise.all([maybe(repo, ['for-each-ref', '--format=%(refname)', 'refs/heads']), maybe(repo, ['worktree', 'list', '--porcelain', '-z'])]); if (refs === null || list === null) return null
  const trees = list.split('\0\0').slice(1).flatMap((x): Found[] => { const f = x.split('\0'), at = f.find((l) => l.startsWith('worktree '))?.slice(9); return at && existsSync(at) ? [{ kind: 'tree', name: at, branch: f.find((l) => l.startsWith('branch '))?.slice(18) ?? null }] : [] })
  return [...trees, ...refs.split('\n').filter(Boolean).map((r): Found => ({ kind: 'branch', name: r.slice(11), branch: null }))]
}
/** Whether a text speaks of this branch or folder, and not of a longer one. */
const names = (text: string, name: string) => { for (let i = text.indexOf(name); i >= 0; i = text.indexOf(name, i + 1)) if (!/[\w.-]/.test(text[i - 1] ?? ' ') && !/[\w/-]/.test(text[i + name.length] ?? ' ')) return true; return false }

/** Notices what agents do with Git by themselves: new worktrees, new branches, another branch checked out. It compares what Git has, so it does not matter how they did it. */
export class Watch {
  private last: Promise<unknown> = Promise.resolve(); private n = 0; private heads?: string; private timer?: NodeJS.Timeout
  constructor(private store: Store, private o: { /** All folders known here. */ places: () => string[]; /** Made by JibJarb, for a session. */ ours: (x: { kind: string; name: string }) => boolean; changed: () => void }) {}
  private queue<T>(f: () => Promise<T>): Promise<T> { const next = this.last.then(f); this.last = next.catch(() => {}); return next }

  /** What is there before a turn starts is not its work. */
  before(path: string) {
    return this.queue(async () => {
      const repo = dirs(path)?.common; if (!repo) return
      if (this.store.looks().some((l) => l.repo === repo)) await this.look(repo)
      else { const now = await read(repo); if (now) this.store.saw(repo, now.map(key)) }
    }).catch((e) => console.error('watching:', e.message))
  }
  started(run: string, thread: string, path: string) { const repo = dirs(path)?.common; if (repo) this.store.look(run, thread, repo) }
  start() { this.timer = setInterval(() => void this.check(), EVERY) }
  stop() { clearInterval(this.timer) }

  private waiting?: Promise<void>
  /** Looks again. One that has not begun yet serves everybody who asks. */
  check(): Promise<void> {
    return this.waiting ??= this.queue(async () => {
      this.waiting = undefined
      // A turn that is over is looked at once more, also if it ended while there was no daemon.
      const looks = this.store.looks(), over = looks.filter((l) => !this.store.isRunning(l.run)), repos = new Set(looks.map((l) => l.repo))
      if (this.n++ % SELDOM === 0) for (const m of this.store.made()) repos.add(m.repo)
      let news = false; for (const r of repos) if (await this.look(r)) news = true
      for (const l of over) this.store.looked(l.run)
      const heads = JSON.stringify(this.o.places().map((p) => [p, head(p)])); if (this.heads !== undefined && heads !== this.heads) news = true; this.heads = heads
      if (news) this.o.changed()
    }).catch((e) => console.error('watching:', e.message))
  }
  private async look(repo: string): Promise<boolean> {
    const now = await read(repo), had = this.store.seen(repo), made = this.store.made().filter((m) => m.repo === repo); let news = false
    if (!now) { if (!existsSync(repo)) for (const m of made) { this.store.unmake(m); news = true } return news }
    const at = new Map(now.map((x) => [key(x), x])), looks = this.store.looks().filter((l) => l.repo === repo)
    for (const m of made) { const x = at.get(key(m)); if (!x) { this.store.unmake(m); news = true } else if (x.branch !== m.branch) { this.store.make({ ...m, branch: x.branch }); news = true } }
    if (had && looks.length) {
      const old = new Set(had), known = new Set(made.map(key))
      const who = (x: Found, sure: boolean) => {
        const said = looks.filter((l) => [x.name, ...x.kind === 'tree' ? [basename(x.name)] : []].some((n) => names(this.store.hints(l.run), n))), one = new Set((said.length ? said : sure ? [] : looks).map((l) => l.thread))
        return one.size === 1 ? [...one][0]! : '' // better nobody's than the wrong one's
      }
      const fresh = now.filter((x) => !old.has(key(x)) && !known.has(key(x)) && !this.o.ours(x)).map((x): MadeRow => ({ ...x, repo, thread: who(x, false) }))
      // A command may be known only after what it did. Then nothing but its words counts.
      const open = made.filter((m) => !m.thread && at.has(key(m))).map((m): MadeRow => ({ ...m, branch: at.get(key(m))!.branch, thread: who(m, true) })).filter((m) => m.thread)
      // The branch made together with a worktree belongs to the same session.
      const all = [...fresh, ...open]; for (const b of all) if (b.kind === 'branch' && !b.thread) b.thread = all.find((t) => t.kind === 'tree' && t.branch === b.name)?.thread ?? ''
      for (const t of all) if (t.kind === 'tree' && !t.thread) t.thread = all.find((b) => b.kind === 'branch' && b.name === t.branch)?.thread ?? ''
      for (const m of all) { this.store.make(m); if (m.thread) news = true }
    }
    if (looks.length) this.store.saw(repo, now.map(key)); return news
  }
  /** What sessions made and what is still there. A branch that one of these worktrees has checked out is named with it. */
  made(): Made[] {
    const l = this.store.made().filter((m) => m.thread && m.name.length <= (m.kind === 'tree' ? 4096 : 300)), within = new Set(l.flatMap((m) => m.kind === 'tree' && m.branch ? [m.repo + ' ' + m.branch] : []))
    return l.filter((m) => m.kind === 'tree' || !within.has(m.repo + ' ' + m.name)).slice(0, 500).map((m) => m.kind === 'tree' ? { thread: m.thread, path: m.name, branch: m.branch?.slice(0, 300) ?? null } : { thread: m.thread, path: null, branch: m.name })
  }
}
/** What a step says about Git, to tell apart sessions that work in the same repository at once. */
export const hint = (text: string) => /\b(git|gh|worktree)\b|worktree(Path|Branch)/i.test(text) ? text.slice(0, 4000) : ''
