import { losesWork, type BranchCopy, type BranchList, type BranchView } from '../protocol/index.ts'
import { existsSync, readdirSync, realpathSync, renameSync, rmdirSync } from 'node:fs'
import { chmod, readdir, rm } from 'node:fs/promises'
import { dirname, join, sep } from 'node:path'
import { DATA_DIR } from './config.ts'
import { git, GitError, maybe, run, text } from './git.ts'
import { each } from './projects.ts'
import { clean } from './redact.ts'

const MAX = 300, NET = 30_000, CLEAR = 10_000, COMPARE = 10_000, PATIENCE = 20_000
type Ref = { sha: string; at: number; author: string; subject: string }
/** `bases` are the commits a branch may be merged into: the default branch on the remote, then here. */
export type Repo = { remote: string | null; base: string | null; bases: string[]; local: Map<string, Ref>; there: Map<string, Ref>; used: Map<string, string>; trees: Tree[] }
export type Tree = { path: string; /** The repository itself, not a worktree of it. */ main: boolean; locked: boolean; head: string; branch: string | null }
/** Whether a session is working in a folder. */
export type Busy = (path: string) => boolean

async function refs(cwd: string, prefix: string) {
  const out = await text(cwd, ['for-each-ref', '--sort=-committerdate', '--format=%(refname)%00%(objectname)%00%(committerdate:unix)%00%(authorname)%00%(symref)%00%(contents:subject)', prefix]), m = new Map<string, Ref>()
  for (const l of out.split('\n')) { const [name, sha, at, author, symref, subject] = l.split('\0'); if (name && !symref) m.set(name.slice(prefix.length), { sha: sha!, at: Number(at) * 1000, author: clean(author ?? '').slice(0, 100), subject: clean(subject ?? '').slice(0, 300) }) }
  return m
}
export async function read(cwd: string): Promise<Repo> {
  const names = ((await maybe(cwd, ['remote'])) ?? '').split('\n').filter(Boolean), remote = names.includes('origin') ? 'origin' : names[0] ?? null
  const [local, there, trees, head] = await Promise.all([refs(cwd, 'refs/heads/'), remote ? refs(cwd, `refs/remotes/${remote}/`) : new Map<string, Ref>(), text(cwd, ['worktree', 'list', '--porcelain']), remote ? maybe(cwd, ['symbolic-ref', '-q', `refs/remotes/${remote}/HEAD`]) : null])
  const used = new Map<string, string>(), all: Tree[] = []
  for (const t of trees.split('\n\n')) { const f = t.split('\n'), at = f.find((x) => x.startsWith('worktree '))?.slice(9), b = f.find((x) => x.startsWith('branch refs/heads/'))?.slice(18); if (at) all.push({ path: at, main: !all.length, locked: f.some((x) => /^locked( |$)/.test(x)), head: f.find((x) => x.startsWith('HEAD '))?.slice(5) ?? '', branch: b ?? null }); if (at && b) used.set(b, at) }
  const told = head?.slice(`refs/remotes/${remote}/`.length), has = (n?: string | null) => !!n && (there.has(n) || local.has(n))
  const base = has(told) ? told! : ['main', 'master', 'trunk'].find(has) ?? [...used.keys()].find(has) ?? null
  return { remote, base, bases: base ? [...new Set([there.get(base)?.sha, local.get(base)?.sha].filter((x) => x !== undefined))] : [], local, there, used, trees: all }
}
const real = (p: string) => { try { return realpathSync(p) } catch { return p } }
/** The worktree that has a branch checked out. Null for the repository itself and for the folder of the project, which always stay. */
async function worktree(cwd: string, r: Repo, name: string, busy: Busy): Promise<BranchView['tree']> {
  const path = r.used.get(name), t = r.trees.find((x) => x.path === path); if (!t || t.main || real(t.path) === real(cwd)) return null
  return condition(r, t, busy)
}
/** What would be lost with a worktree, and why it cannot be deleted. */
export async function condition(r: Repo, t: Tree, busy: Busy): Promise<{ changed: number; why: string | null }> {
  if (t.locked) return { changed: 0, why: 'its worktree is locked' }
  if (busy(t.path)) return { changed: 0, why: 'a session is working in it' }
  if (r.trees.some((x) => x.path.startsWith(t.path + sep))) return { changed: 0, why: 'another worktree is inside it' }
  if (!existsSync(t.path)) return { changed: 0, why: null } // deleted by hand, only Git still lists it
  // Said explicitly, because settings can hide files that would be lost.
  const s = await run(t.path, ['status', '--porcelain', '-z', '--no-renames', '--untracked-files=normal', '--ignore-submodules=none']).catch(() => null)
  return s && !s.code ? { changed: s.out.toString().split('\0').filter(Boolean).length, why: null } : { changed: 0, why: 'its worktree could not be checked for changes' }
}
/** Also what is in folders without write permission, which some package caches have. */
async function wipe(path: string) {
  const open = async (dir: string): Promise<void> => { try { await chmod(dir, 0o700); for (const e of await readdir(dir, { withFileTypes: true })) if (e.isDirectory()) await open(join(dir, e.name)) } catch (e: any) { if (e.code !== 'ENOENT') throw e /* the first try still deletes what it can */ } }
  // Something that is just ending may delete its own files there meanwhile, which is no reason to stop.
  const clear = async () => { for (let n = 0; ; n++) try { return await rm(path, { recursive: true, force: true, maxRetries: 2 }) } catch (e: any) { if (e.code !== 'ENOENT' || n > 4) throw e } }
  try { await clear() } catch (e: any) { if (!['EACCES', 'EPERM'].includes(e.code)) throw e; await open(path); await clear() }
  // The folder made for it, unless something is left in it. Others are not ours to delete.
  if (dirname(dirname(path)) === real(join(DATA_DIR, 'worktrees'))) try { rmdirSync(dirname(path)) } catch { /* not empty */ }
}
const ASIDE = /\.deleted-[0-9a-z]+$/
/** Finishes deleting what was moved aside when the daemon was stopped. `used` are the worktrees there are. */
export async function sweep(used: string[]) {
  const root = real(join(DATA_DIR, 'worktrees')); if (!existsSync(root)) return
  for (const d of readdirSync(root, { withFileTypes: true })) if (d.isDirectory()) for (const e of readdirSync(join(root, d.name), { withFileTypes: true })) {
    const path = join(root, d.name, e.name); if (e.isDirectory() && ASIDE.test(e.name) && !used.includes(path)) await wipe(path).catch((e) => console.error(`${path} could not be deleted:`, e.message))
  }
}
/** Moved aside first, so that it is gone at once or not at all. Returns what could not be deleted. */
export async function removeTree(cwd: string, path: string): Promise<string | null> {
  const aside = `${path}.deleted-${Date.now().toString(36)}`, there = existsSync(path)
  if (there) renameSync(path, aside)
  try { await git(cwd, ['worktree', 'remove', '--force', '--', path]) } catch (e) { if (there) renameSync(aside, path); throw e }
  if (!there) return null
  const gone = wipe(aside).then(() => null, (e) => `The worktree is removed, but some of its files could not be deleted from ${aside}: ${e.code ?? e.message}`)
  // A very large one goes on being deleted after the answer.
  let t: NodeJS.Timeout; return Promise.race([gone, new Promise<null>((ok) => { t = setTimeout(() => ok(null), CLEAR) })]).finally(() => clearTimeout(t))
}
export const count = async (cwd: string, a: string, b: string) => { const [x, y] = (await text(cwd, ['rev-list', '--left-right', '--count', `${a}...${b}`])).split(/\s+/).map(Number); return { behind: x!, ahead: y! } }
/** Whether a commit of `base` made the same changes as all of `sha` together, or each commit of `sha` has its equal there. Also true when those lines were changed again since. */
async function landed(cwd: string, base: string, sha: string) {
  const from = await maybe(cwd, ['merge-base', base, sha]), tree = await maybe(cwd, ['rev-parse', sha + '^{tree}']); if (!from || !tree) return false
  const same = async (c: string) => { const r = await run(cwd, ['cherry', base, c], undefined, undefined, COMPARE), l = r.out.toString().split('\n').filter(Boolean); return !r.code && l.length > 0 && l.every((x) => x.startsWith('- ')) }
  // What a squash would look like. Always the same bytes, so looking again adds nothing to the repository.
  const who = 'JibJarb <sessions@localhost> 0 +0000', squash = (await git(cwd, ['hash-object', '-t', 'commit', '-w', '--stdin'], Buffer.from(`tree ${tree}\nparent ${from}\nauthor ${who}\ncommitter ${who}\n\nsquash\n`))).toString().trim()
  // A merge can hold changes of its own, which comparing commits leaves out.
  return await same(squash) || await maybe(cwd, ['rev-list', '--count', '--merges', `${from}..${sha}`]) === '0' && await same(sha)
}
/** "content": squashed or rebased, so the commits differ, but the changes are there. */
export async function merged(cwd: string, bases: string[], sha: string, late = () => false): Promise<BranchCopy['merged']> {
  for (const b of bases) if ((await run(cwd, ['merge-base', '--is-ancestor', sha, b])).code === 0) return 'yes'
  for (const b of bases) { if (late()) break; const r = await run(cwd, ['merge-tree', '--write-tree', b, sha]); if (r.code === 0 && r.out.toString().trim() === await maybe(cwd, ['rev-parse', b + '^{tree}'])) return 'content' } // older versions of Git fail here, and the branch counts as not merged
  for (const b of bases) { if (late()) break; if (await landed(cwd, b, sha).catch(() => false)) return 'content' }
  return 'no'
}
/** Whether a branch other than this one, or a tag, has the commit. */
export const elsewhere = async (cwd: string, sha: string, but?: string) => ((await maybe(cwd, ['for-each-ref', '--count=2', '--format=%(refname)', '--contains', sha, 'refs/heads/', 'refs/tags/'])) ?? '').split('\n').some((r) => r && r !== `refs/heads/${but}`)
export async function view(cwd: string, r: Repo, name: string, late?: () => boolean, busy: Busy = () => false): Promise<BranchView> {
  const l = r.local.get(name), t = r.there.get(name), top = l && t ? (l.at >= t.at ? l : t) : (l ?? t)!, isBase = name === r.base
  const copy = async (x?: Ref): Promise<BranchCopy | null> => x ? { sha: x.sha, merged: isBase ? 'yes' : await merged(cwd, r.bases, x.sha, late) } : null
  const [local, same] = [await copy(l), l && t && l.sha === t.sha], there = same ? local : await copy(t)
  const apart = l && t && !same ? await count(cwd, t.sha, l.sha) : { ahead: 0, behind: 0 }, off = r.bases[0] && !isBase ? await count(cwd, r.bases[0], top.sha) : { ahead: 0, behind: 0 }
  return { name, base: isBase, local, remote: there, at: top.at, author: top.author, subject: top.subject, ...off, unpushed: apart.ahead, unpulled: apart.behind, usedIn: r.used.get(name) ?? null, tree: await worktree(cwd, r, name, busy), kept: local?.merged === 'no' && await elsewhere(cwd, local.sha, name) }
}

const fetching = new Map<string, Promise<string | null>>()
/** Also forgets branches that are gone from the remote. One at a time for each repository. */
export function refresh(cwd: string, remote: string) {
  const now = fetching.get(cwd); if (now) return now
  const p = git(cwd, ['fetch', '--prune', '--no-tags', '--no-recurse-submodules', '--quiet', '--', remote], undefined, NET).then(() => null, (e) => e.message as string).finally(() => fetching.delete(cwd))
  fetching.set(cwd, p); return p
}
export async function listBranches(cwd: string, fetch: boolean, busy?: Busy): Promise<BranchList> {
  let r = await read(cwd), error: string | null = null
  if (fetch && r.remote) { error = await refresh(cwd, r.remote); r = await read(cwd) }
  const newest = (n: string) => Math.max(r.local.get(n)?.at ?? 0, r.there.get(n)?.at ?? 0), names = [...new Set([...r.local.keys(), ...r.there.keys()])].sort((a, b) => Number(b === r.base) - Number(a === r.base) || newest(b) - newest(a)), end = Date.now() + PATIENCE
  return { base: r.base, remote: r.remote, error, more: Math.max(0, names.length - MAX), branches: await each(names.slice(0, MAX), (n) => view(cwd, r, n, () => Date.now() > end, busy)) }
}

/** Deletes exactly the commits that were shown, and the worktree of the branch. `force` is needed when commits or uncommitted changes would be lost. */
export async function deleteBranch(cwd: string, p: { name: string; local: string | null; remote: string | null; force: boolean; worktree?: { path: string; changed: number } | null }, busy: Busy = () => false) {
  const r = await read(cwd), { name } = p, l = r.local.get(name), t = r.there.get(name)
  if (!p.local && !p.remote) throw new GitError('Nothing was chosen to delete.')
  if (!r.base || name === r.base) throw new GitError(r.base ? `${name} is the default branch.` : 'The default branch of this repository is not known.')
  if ((p.local && l?.sha !== p.local) || (p.remote && t?.sha !== p.remote)) throw new GitError(`${name} has changed since it was shown. Look at it again.`)
  const path = p.local ? r.used.get(name) : undefined
  const check = async (r: Repo) => {
    const t = await worktree(cwd, r, name, busy)
    if (!t || p.worktree?.path !== path || r.used.get(name) !== path) throw new GitError(`${name} is checked out in ${path}.`)
    if (t.why) throw new GitError(`${name} cannot be deleted: ${t.why}.`)
    if (t.changed !== p.worktree!.changed) throw new GitError(`The files in the worktree of ${name} have changed since it was shown. Look at it again.`)
    if (t.changed && !p.force) throw new GitError(`The worktree of ${name} has uncommitted changes.`)
  }
  if (path) await check(r)
  if (!p.force) {
    const v = await view(cwd, r, name)
    // The other copy only counts as a safe place if it is really still there.
    const kept = p.local && !p.remote && t && v.local!.merged === 'no' ? (await run(cwd, ['ls-remote', '--heads', '--', r.remote!, `refs/heads/${name}`], undefined, undefined, NET)).out.toString().startsWith(t.sha) : true
    if (losesWork(kept ? v : { ...v, remote: null }, !!p.local, !!p.remote)) throw new GitError(`${name} has commits that are nowhere else.`)
  }
  if (p.remote) await git(cwd, ['push', '--no-verify', '--quiet', `--force-with-lease=refs/heads/${name}:${p.remote}`, '--', r.remote!, `:refs/heads/${name}`], undefined, NET).catch((e) => { throw new GitError(`${r.remote} did not delete it: ${e.message}`) })
  let error: string | null = null
  // Git itself also refuses a branch that is being rebased or bisected.
  if (p.local) try { if (await maybe(cwd, ['rev-parse', '--verify', `refs/heads/${name}`]) !== p.local) throw new GitError(`${name} has a new commit.`); if (path) { await check(await read(cwd)); error = await removeTree(cwd, path) } await git(cwd, ['branch', '-D', '--quiet', '--', name]) } catch (e: any) { if (!p.remote) throw e; error = `Deleted on ${r.remote}, but not here: ${e.message}` }
  return { error }
}
