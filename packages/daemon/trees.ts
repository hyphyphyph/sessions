import { losesWork, type TreeInfo, type TreeList, type WorktreeDelete } from '../protocol/index.ts'
import { existsSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { basename, join } from 'node:path'
import { condition, count, deleteBranch, elsewhere, merged, read, refresh, removeTree, view, type Busy, type Repo, type Tree } from './branches.ts'
import { GitError, maybe } from './git.ts'
import { each } from './projects.ts'
import { clean } from './redact.ts'

const MAX = 300, /** Remotes are not asked any more after this, so that the answer comes in time. */ ASKING = 40_000, PATIENCE = 20_000
type Place = { path: string; label: string }

/** The Git directory a folder uses, which all worktrees of one repository share. */
async function shared(path: string): Promise<string | null> {
  try {
    const own = join(path, '.git')
    if (statSync(own, { throwIfNoEntry: false })?.isDirectory()) return realpathSync(own)
    const dir = await maybe(path, ['rev-parse', '--path-format=absolute', '--git-common-dir']); return dir && realpathSync(dir)
  } catch { return null }
}
/** The repositories among these folders that have worktrees, each once, with the name of the project. */
async function repositories(places: Place[]) {
  const dirs = await each(places, (p) => shared(p.path)), found = new Map<string, string>()
  dirs.forEach((dir, i) => {
    if (!dir) return
    const { path, label } = places[i]!, main = dir === join(path, '.git') // its own name counts, not that of a worktree of it
    if (main || !found.has(dir)) found.set(dir, label)
  })
  return [...found].filter(([dir]) => { try { return readdirSync(join(dir, 'worktrees')).length > 0 } catch { return false } })
}

async function info(repo: string, project: string, r: Repo, t: Tree, late: () => boolean, busy: Busy): Promise<TreeInfo> {
  const own = { repo, project, path: t.path, base: r.base, branch: t.branch, head: t.head, missing: !existsSync(t.path), worked: existsSync(t.path) && await worked(t.path) }
  if (t.branch && r.local.has(t.branch)) {
    const b = await view(repo, r, t.branch, late, busy), lost = r.used.get(t.branch) === t.path && b.tree ? b.tree : await condition(r, t, busy)
    return { ...own, ...lost, isBase: b.base, subject: r.local.get(t.branch)!.subject, at: r.local.get(t.branch)!.at, merged: b.local!.merged, ...b.base ? { ahead: 0, behind: 0 } : await apart(repo, r, t.head), loses: !b.base && losesWork(b, true, false) }
  }
  // No branch is checked out, as during a rebase, or it has no commit yet.
  const [at, subject] = ((await maybe(repo, ['log', '-1', '--format=%ct%x00%s', t.head, '--'])) ?? '').split('\0'), how = await merged(repo, r.bases, t.head, late)
  return { ...own, ...await condition(r, t, busy), isBase: false, subject: clean(subject ?? '').slice(0, 300), at: Number(at || 0) * 1000, merged: how, ...await apart(repo, r, t.head), loses: how === 'no' && !(await elsewhere(repo, t.head)) }
}
const apart = async (repo: string, r: Repo, head: string) => r.bases[0] ? count(repo, r.bases[0], head).catch(() => ({ ahead: 0, behind: 0 })) : { ahead: 0, behind: 0 }
/** From the log Git keeps for each worktree. */
const worked = async (path: string) => /^(commit|cherry-pick|rebase)/m.test((await maybe(path, ['reflog', 'show', '--format=%gs', 'HEAD', '--'])) ?? '')

/** The worktrees of these repositories that are known, without the folders of the repositories themselves. */
export async function listTrees(places: Place[], fetch: boolean, busy: Busy, known: (path: string) => boolean = () => true): Promise<TreeList> {
  const errors: string[] = [], start = Date.now()
  const repos = (await each(await repositories(places), async ([repo, project]) => {
    try {
      let r = await read(repo)
      if (fetch && r.remote && r.trees.some((t) => !t.main && known(t.path)) && Date.now() - start < ASKING) { const e = await refresh(repo, r.remote); if (e) errors.push(`${r.remote} of ${project} could not be reached: ${e}`); r = await read(repo) }
      return { repo, project, r }
    } catch (e: any) { errors.push(`${project} could not be read: ${e.message}`); return null }
  })).filter((x) => x !== null)
  const every = repos.flatMap((x) => x.r.trees.filter((t) => !t.main).map((t) => ({ ...x, t }))), all = every.filter((x) => known(x.t.path)), end = Date.now() + PATIENCE
  const trees = await each(all.slice(0, MAX), (x) => info(x.repo, x.project, x.r, x.t, () => Date.now() > end, busy).catch((e) => { errors.push(`${basename(x.t.path)} in ${x.project} could not be read: ${e.message}`); return null }))
  return { trees: trees.filter((t) => t !== null), more: Math.max(0, all.length - MAX), hidden: every.length - all.length, errors: errors.map((e) => e.slice(0, 500)).slice(0, 20) }
}

/** Deletes a worktree as it was shown, with its branch or without. */
export async function deleteTree(places: Place[], p: WorktreeDelete, busy: Busy): Promise<{ error: string | null }> {
  if (!(await repositories(places)).some(([repo]) => repo === p.repo)) throw new GitError('This repository has no worktrees any more. Look at them again.')
  if (p.withBranch && p.branch) return deleteBranch(p.repo, { name: p.branch, local: p.head, remote: null, force: p.force, worktree: { path: p.path, changed: p.changed } }, busy)
  const r = await read(p.repo), t = r.trees.find((x) => x.path === p.path && !x.main), name = basename(p.path)
  if (!t) throw new GitError(`${name} is not a worktree any more. Look at them again.`)
  if (t.head !== p.head || t.branch !== p.branch) throw new GitError(`${name} has changed since it was shown. Look at it again.`)
  const now = await condition(r, t, busy)
  if (now.why) throw new GitError(`${name} cannot be deleted: ${now.why}.`)
  if (now.changed !== p.changed) throw new GitError(`The files in ${name} have changed since it was shown. Look at it again.`)
  if (now.changed && !p.force) throw new GitError(`${name} has uncommitted changes.`)
  if (!t.branch && !p.force && await merged(p.repo, r.bases, t.head) === 'no' && !(await elsewhere(p.repo, t.head))) throw new GitError(`${name} has commits that are nowhere else.`)
  return { error: await removeTree(p.repo, p.path) }
}
