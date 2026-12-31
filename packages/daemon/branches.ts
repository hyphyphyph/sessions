import { losesWork, type BranchCopy, type BranchList, type BranchView } from '../protocol/index.ts'
import { git, GitError, maybe, run, text } from './git.ts'
import { each } from './projects.ts'
import { clean } from './redact.ts'

const MAX = 300, NET = 30_000, PATIENCE = 20_000
type Ref = { sha: string; at: number; author: string; subject: string }
/** `bases` are the commits a branch may be merged into: the default branch on the remote, then here. */
type Repo = { remote: string | null; base: string | null; bases: string[]; local: Map<string, Ref>; there: Map<string, Ref>; used: Map<string, string> }

async function refs(cwd: string, prefix: string) {
  const out = await text(cwd, ['for-each-ref', '--sort=-committerdate', '--format=%(refname)%00%(objectname)%00%(committerdate:unix)%00%(authorname)%00%(symref)%00%(contents:subject)', prefix]), m = new Map<string, Ref>()
  for (const l of out.split('\n')) { const [name, sha, at, author, symref, subject] = l.split('\0'); if (name && !symref) m.set(name.slice(prefix.length), { sha: sha!, at: Number(at) * 1000, author: clean(author ?? '').slice(0, 100), subject: clean(subject ?? '').slice(0, 300) }) }
  return m
}
async function read(cwd: string): Promise<Repo> {
  const names = ((await maybe(cwd, ['remote'])) ?? '').split('\n').filter(Boolean), remote = names.includes('origin') ? 'origin' : names[0] ?? null
  const [local, there, trees, head] = await Promise.all([refs(cwd, 'refs/heads/'), remote ? refs(cwd, `refs/remotes/${remote}/`) : new Map<string, Ref>(), text(cwd, ['worktree', 'list', '--porcelain']), remote ? maybe(cwd, ['symbolic-ref', '-q', `refs/remotes/${remote}/HEAD`]) : null])
  const used = new Map<string, string>()
  for (const t of trees.split('\n\n')) { const f = t.split('\n'), at = f.find((x) => x.startsWith('worktree '))?.slice(9), b = f.find((x) => x.startsWith('branch refs/heads/'))?.slice(18); if (at && b) used.set(b, at) }
  const told = head?.slice(`refs/remotes/${remote}/`.length), has = (n?: string | null) => !!n && (there.has(n) || local.has(n))
  const base = has(told) ? told! : ['main', 'master', 'trunk'].find(has) ?? [...used.keys()].find(has) ?? null
  return { remote, base, bases: base ? [...new Set([there.get(base)?.sha, local.get(base)?.sha].filter((x) => x !== undefined))] : [], local, there, used }
}
const count = async (cwd: string, a: string, b: string) => { const [x, y] = (await text(cwd, ['rev-list', '--left-right', '--count', `${a}...${b}`])).split(/\s+/).map(Number); return { behind: x!, ahead: y! } }
/** "content": squashed or rebased, so the commits differ, but merging the branch again would change nothing. */
async function merged(cwd: string, bases: string[], sha: string, late = () => false): Promise<BranchCopy['merged']> {
  for (const b of bases) if ((await run(cwd, ['merge-base', '--is-ancestor', sha, b])).code === 0) return 'yes'
  for (const b of bases) { if (late()) break; const r = await run(cwd, ['merge-tree', '--write-tree', b, sha]); if (r.code === 0 && r.out.toString().trim() === await maybe(cwd, ['rev-parse', b + '^{tree}'])) return 'content' } // older versions of Git fail here, and the branch counts as not merged
  return 'no'
}
async function view(cwd: string, r: Repo, name: string, late?: () => boolean): Promise<BranchView> {
  const l = r.local.get(name), t = r.there.get(name), top = l && t ? (l.at >= t.at ? l : t) : (l ?? t)!, isBase = name === r.base
  const copy = async (x?: Ref): Promise<BranchCopy | null> => x ? { sha: x.sha, merged: isBase ? 'yes' : await merged(cwd, r.bases, x.sha, late) } : null
  const [local, same] = [await copy(l), l && t && l.sha === t.sha], there = same ? local : await copy(t)
  const apart = l && t && !same ? await count(cwd, t.sha, l.sha) : { ahead: 0, behind: 0 }, off = r.bases[0] && !isBase ? await count(cwd, r.bases[0], top.sha) : { ahead: 0, behind: 0 }
  return { name, base: isBase, local, remote: there, at: top.at, author: top.author, subject: top.subject, ...off, unpushed: apart.ahead, unpulled: apart.behind, usedIn: r.used.get(name) ?? null }
}

const fetching = new Map<string, Promise<string | null>>()
/** Also forgets branches that are gone from the remote. One at a time for each repository. */
function refresh(cwd: string, remote: string) {
  const now = fetching.get(cwd); if (now) return now
  const p = git(cwd, ['fetch', '--prune', '--no-tags', '--no-recurse-submodules', '--quiet', '--', remote], undefined, NET).then(() => null, (e) => e.message as string).finally(() => fetching.delete(cwd))
  fetching.set(cwd, p); return p
}
export async function listBranches(cwd: string, fetch: boolean): Promise<BranchList> {
  let r = await read(cwd), error: string | null = null
  if (fetch && r.remote) { error = await refresh(cwd, r.remote); r = await read(cwd) }
  const newest = (n: string) => Math.max(r.local.get(n)?.at ?? 0, r.there.get(n)?.at ?? 0), names = [...new Set([...r.local.keys(), ...r.there.keys()])].sort((a, b) => Number(b === r.base) - Number(a === r.base) || newest(b) - newest(a)), end = Date.now() + PATIENCE
  return { base: r.base, remote: r.remote, error, more: Math.max(0, names.length - MAX), branches: await each(names.slice(0, MAX), (n) => view(cwd, r, n, () => Date.now() > end)) }
}

/** Deletes exactly the commits that were shown. `force` is needed when commits would be left nowhere. */
export async function deleteBranch(cwd: string, p: { name: string; local: string | null; remote: string | null; force: boolean }) {
  const r = await read(cwd), { name } = p, l = r.local.get(name), t = r.there.get(name)
  if (!p.local && !p.remote) throw new GitError('Nothing was chosen to delete.')
  if (!r.base || name === r.base) throw new GitError(r.base ? `${name} is the default branch.` : 'The default branch of this repository is not known.')
  if ((p.local && l?.sha !== p.local) || (p.remote && t?.sha !== p.remote)) throw new GitError(`${name} has changed since it was shown. Look at it again.`)
  if (p.local && r.used.has(name)) throw new GitError(`${name} is checked out in ${r.used.get(name)}.`)
  if (!p.force) {
    const v = await view(cwd, r, name)
    // The other copy only counts as a safe place if it is really still there.
    const kept = p.local && !p.remote && t && v.local!.merged === 'no' ? (await run(cwd, ['ls-remote', '--heads', '--', r.remote!, `refs/heads/${name}`], undefined, undefined, NET)).out.toString().startsWith(t.sha) : true
    if (losesWork(kept ? v : { ...v, remote: null }, !!p.local, !!p.remote)) throw new GitError(`${name} has commits that are nowhere else.`)
  }
  if (p.remote) await git(cwd, ['push', '--no-verify', '--quiet', `--force-with-lease=refs/heads/${name}:${p.remote}`, '--', r.remote!, `:refs/heads/${name}`], undefined, NET).catch((e) => { throw new GitError(`${r.remote} did not delete it: ${e.message}`) })
  let error: string | null = null
  // Git itself also refuses a branch that is being rebased or bisected.
  if (p.local) try { if (await maybe(cwd, ['rev-parse', '--verify', `refs/heads/${name}`]) !== p.local) throw new GitError(`${name} has a new commit.`); await git(cwd, ['branch', '-D', '--quiet', '--', name]) } catch (e: any) { if (!p.remote) throw e; error = `Deleted on ${r.remote}, but not here: ${e.message}` }
  return { error }
}
