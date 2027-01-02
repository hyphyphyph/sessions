import { spawn, type ChildProcess } from 'node:child_process'
import { chmodSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, realpathSync } from 'node:fs'
import { dirname, join, sep } from 'node:path'
import type { WorktreeLook } from '../protocol/index.ts'
import { baseEnv, OWNED, quiesce } from './env.ts'
import { branch, git, GitError, maybe, removeWorktree, run, safePath, text, toplevel } from './git.ts'

const MAX = 200, MAX_COPY = 10_000_000, SLOW = 5 * 60_000, SETUP_TIME = Number(process.env.SESSIONS_SETUP_TIMEOUT_MS ?? 15 * 60_000)
const remotes = async (cwd: string) => ((await maybe(cwd, ['remote'])) ?? '').split('\n').filter(Boolean).sort((a, b) => Number(b === 'origin') - Number(a === 'origin'))

/** What a new worktree of this folder could start from, and what it would leave behind. */
export async function look(cwd: string): Promise<WorktreeLook> {
  const none = { branch: null, branches: [], changed: null }
  if (!(await toplevel(cwd))) return { ...none, why: 'This folder is not a Git repository, so it cannot have worktrees.' }
  if (!(await maybe(cwd, ['rev-parse', '--verify', '-q', 'HEAD']))) return { ...none, why: 'The repository needs a first commit before it can have worktrees.' }
  const names = await remotes(cwd), [refs, here, status] = await Promise.all([text(cwd, ['for-each-ref', '--sort=-committerdate', '--format=%(refname)%00%(symref)', 'refs/heads/', 'refs/remotes/']), branch(cwd), run(cwd, ['status', '--porcelain', '-z', '--no-renames']).catch(() => null)])
  const branches = new Set<string>(here ? [here] : [])
  for (const l of refs.split('\n')) {
    const [ref, symref] = l.split('\0'); if (!ref || symref || branches.size >= MAX) continue
    const from = names.find((n) => ref.startsWith(`refs/remotes/${n}/`)), name = ref.startsWith('refs/heads/') ? ref.slice(11) : from && ref.slice(`refs/remotes/${from}/`.length)
    if (name) branches.add(name)
  }
  return { why: null, branch: here, branches: [...branches], changed: status && !status.code ? status.out.toString().split('\0').filter(Boolean).length : null }
}

/** A new branch at a commit, in a folder of its own. `from` is a branch here or else on a remote; without it, what the folder is at. With `again`, that branch itself is used if nothing else has it. */
export async function add(repo: string, cwd: string, path: string, name: string, from: string | null, again = false): Promise<string> {
  let commit: string | null = null
  for (const ref of from ? [`refs/heads/${from}`, ...(await remotes(cwd)).map((r) => `refs/remotes/${r}/${from}`)] : ['HEAD']) if ((commit = await maybe(cwd, ['rev-parse', '--verify', '-q', ref + '^{commit}']))) break
  if (!commit) throw new GitError(from ? `The branch ${from} no longer exists.` : 'The repository needs a first commit before it can have worktrees.')
  // Never a branch that is already there: a failure below removes the one that was made.
  let made = `sessions/${name}`; for (let i = 2; await maybe(repo, ['rev-parse', '--verify', '-q', 'refs/heads/' + made]); i++) made = `sessions/${name}-${i}`
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  if (again && from && !(await run(repo, ['worktree', 'add', '--quiet', '--', path, from], undefined, undefined, SLOW)).code) return from
  try { await git(repo, ['worktree', 'add', '--quiet', '--no-track', '-b', made, path, commit], undefined, SLOW) } catch (e) { await removeWorktree(repo, path, made); throw e }
  return made
}

const inside = (root: string, p: string) => p === root || p.startsWith(root + sep)
/** Copies ignored files such as .env, which Git leaves behind. Never through a link, and never over a file that is there. Says what happened to each. */
export function copyFiles(from: string, to: string, files: string[]): string[] {
  const src = realpathSync(from), dst = realpathSync(to)
  return files.map((f) => {
    try {
      if (!safePath(f)) return `${f}: not a path inside the project`
      const a = join(src, f), b = join(dst, f)
      if (!existsSync(a)) return `${f}: not there`
      const s = lstatSync(a); if (!s.isFile() || !inside(src, realpathSync(a))) return `${f}: not a regular file`
      if (s.size > MAX_COPY) return `${f}: larger than 10 MB`
      let dir = dst; for (const part of f.split('/').slice(0, -1)) { dir = join(dir, part); if (!existsSync(dir)) mkdirSync(dir); else if (!lstatSync(dir).isDirectory()) return `${f}: its folder is a link` }
      if (lstatSync(b, { throwIfNoEntry: false })) return `${f}: already there`
      copyFileSync(a, b, constants.COPYFILE_EXCL); chmodSync(b, s.mode & 0o777); return `${f}: copied`
    } catch (e: any) { return `${f}: ${e.code ?? 'failed'}` }
  })
}

/** Runs the project's setup command. Its processes carry the run's id, so stopping the turn stops them too. */
export const setup = (cwd: string, command: string, runId: string) => result(spawn('/bin/sh', ['-c', command], { cwd, env: { ...baseEnv(), ...OWNED, SESSIONS_RUN_ID: runId }, stdio: ['ignore', 'pipe', 'pipe'] }), runId)
/** What a command of a run said, and how it ended. */
export function result(p: ChildProcess, runId: string, ms = SETUP_TIME): Promise<{ code: number; out: string }> {
  return new Promise((ok) => {
    let out = '', late = false; const t = setTimeout(() => { late = true; void quiesce(runId) }, ms)
    // The end of the output says most, above all when it failed.
    const take = (d: Buffer) => { out += d; if (out.length > 400_000) out = out.slice(-200_000) }
    p.stdout!.on('data', take); p.stderr!.on('data', take)
    const end = (code: number, more = '') => { clearTimeout(t); ok({ code, out: out + more }) }
    p.on('error', (e) => end(127, e.message))
    // Not `close`: something it left in the background may keep the output open.
    p.on('exit', (code) => setTimeout(() => end(code ?? 1, late ? '\nIt took too long and was stopped.' : ''), 50))
  })
}
