import { existsSync, rmdirSync } from 'node:fs'
import { join } from 'node:path'
import type { SubMerge } from '../protocol/index.ts'
import { merged, removeTree } from './branches.ts'
import { branch, git, GitError, maybe, run, text, untracked } from './git.ts'
import { clean } from './redact.ts'

const SLOW = 3 * 60_000
/** Signing could wait for a passphrase that nobody can type. Without an identity Git would refuse. */
async function as(cwd: string) { return ['-c', 'commit.gpgsign=false', ...(await maybe(cwd, ['config', 'user.email']) ? [] : ['-c', 'user.name=Sessions', '-c', 'user.email=sessions@localhost'])] }
const open = async (cwd: string) => { const d = await text(cwd, ['rev-parse', '--absolute-git-dir']); return ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply'].some((f) => existsSync(join(d, f))) }
const changes = async (cwd: string, files: 'no' | 'normal') => (await git(cwd, ['status', '--porcelain', '-z', '--no-renames', `--untracked-files=${files}`, '--ignore-submodules=none'])).toString().split('\0').filter(Boolean).length
export const uncommitted = (cwd: string) => changes(cwd, 'normal')

/** Commits what a sub-session did, except new files that look like credentials. */
async function commit(cwd: string, message: string): Promise<string | null> {
  if (await open(cwd)) throw new GitError('A merge or rebase is unfinished in it.')
  const all = await untracked(cwd), held = all.filter((u) => u.blocked && /credential|nested/.test(u.blocked)), add = all.filter((u) => !held.includes(u))
  await git(cwd, ['add', '-u'])
  if (add.length) await git(cwd, ['--literal-pathspecs', 'add', '--pathspec-from-file=-', '--pathspec-file-nul'], Buffer.from(add.map((u) => u.path).join('\0')), SLOW)
  if ((await run(cwd, ['diff', '--cached', '--quiet'])).code) await git(cwd, [...await as(cwd), 'commit', '--quiet', '-m', message], undefined, SLOW)
  return held.length ? `Not committed, because of what it looks like: ${held.slice(0, 5).map((u) => `${u.path} (${u.blocked})`).join(', ')}.` : null
}
/** Commits a sub-session's work and merges it into its parent's branch. All or nothing: a conflict leaves the parent as it was. */
export async function merge(child: string, into: string | null, parent: string, name: string): Promise<SubMerge> {
  let note = await commit(child, name)
  const head = await text(child, ['rev-parse', 'HEAD']), at = await branch(child), base = await text(parent, ['rev-parse', 'HEAD'])
  const out = (status: SubMerge['status'], more: Partial<SubMerge> = {}): SubMerge => ({ status, head, branch: at, files: 0, conflicts: [], note, ...more })
  if (!Number(await text(child, ['rev-list', '--count', `${base}..${head}`]))) {
    // Merged before, if the answer to that was lost.
    const m = (await text(parent, ['rev-list', '--merges', '--parents', '-n', '100', 'HEAD'])).split('\n').map((l) => l.split(' ')).find((l) => l.slice(2).includes(head))
    return m ? out('merged', { files: (await text(parent, ['diff', '--name-only', `${m[1]}...${head}`])).split('\n').filter(Boolean).length }) : out('empty')
  }
  const files = (await text(child, ['diff', '--name-only', `${base}...${head}`])).split('\n').filter(Boolean).length
  const left = (why: string) => { note = [why, note].filter(Boolean).join(' '); return out('left', { files }) }
  if (!into) return out('left', { files })
  if (await open(into)) return left('A merge or rebase is unfinished in the parent.')
  if (await changes(into, 'no')) return left('The parent has uncommitted changes.')
  const r = await run(into, [...await as(into), 'merge', '--no-ff', '--no-edit', '--quiet', '-m', `Merge sub-session: ${name}`, head], undefined, undefined, SLOW)
  if (!r.code) return out('merged', { files })
  const conflicts = (await text(into, ['diff', '--name-only', '--diff-filter=U'])).split('\n').filter(Boolean)
  if (await open(into)) await git(into, ['merge', '--abort'])
  return conflicts.length ? out('conflict', { files, conflicts: conflicts.slice(0, 50) }) : left(clean(r.err.trim()).slice(0, 500) || 'Git could not merge it.')
}
/** Removes the worktree and branch of a sub-session once nothing in them would be lost. Says why not otherwise. */
export async function tidy(child: string, parent: string): Promise<string | null> {
  if (await open(child) || await uncommitted(child)) return 'It has uncommitted changes.'
  const head = await text(child, ['rev-parse', 'HEAD']), name = await branch(child)
  if (await merged(parent, [await text(parent, ['rev-parse', 'HEAD'])], head) === 'no') return 'It is not merged.'
  const rest = await removeTree(parent, child)
  // Only the branch as it was checked.
  if (name) await run(parent, ['update-ref', '-d', `refs/heads/${name}`, head])
  try { rmdirSync(join(child, '..')) } catch { /* something else is in it */ }
  return rest
}
