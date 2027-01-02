import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, constants, existsSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, rmSync, writeSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, normalize, sep } from 'node:path'
import { LIMITS, type Bundle, type FileDiff, type Inspection } from '../protocol/index.ts'
import { baseEnv } from './env.ts'
import { clean, hasSecret } from './redact.ts'

export class GitError extends Error {}
const SAFE = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'core.quotePath=false', '-c', 'core.symlinks=true', '-c', 'submodule.recurse=false']
const DIFF = ['--binary', '--full-index', '--no-ext-diff', '--no-textconv', '--no-renames', '--no-color', '--src-prefix=a/', '--dst-prefix=b/', '-U3', '--diff-algorithm=myers']

export function run(cwd: string, args: string[], input?: Buffer, max = LIMITS.patchBytes + 1_000_000, ms = 60_000, more: Record<string, string> = {}): Promise<{ code: number; out: Buffer; err: string }> {
  return new Promise((ok, no) => {
    const env = { ...baseEnv(), GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C', ...more }
    const p = spawn('git', [...SAFE, ...args], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] }), out: Buffer[] = []
    let size = 0, err = '', over = false
    let late = false; const t = setTimeout(() => { late = true; p.kill('SIGKILL') }, ms)
    p.stdout.on('data', (d) => { size += d.length; if (size > max) { over = true; p.kill('SIGKILL') } else out.push(d) })
    p.stderr.on('data', (d) => { if (err.length < 4000) err += d })
    p.on('error', no); p.stdin.on('error', () => {})
    p.on('close', (code) => { clearTimeout(t); over ? no(new GitError('The changes are larger than the 10 MB transfer limit.')) : ok({ code: code ?? 1, out: Buffer.concat(out), err: late ? `git ${args[0]} took too long.` : err }) })
    p.stdin.end(input)
  })
}
export async function git(cwd: string, args: string[], input?: Buffer, ms?: number) {
  const r = await run(cwd, args, input, undefined, ms)
  if (r.code) throw new GitError(clean(r.err.trim().split('\n').slice(-3).join(' ')).slice(0, 500) || `git ${args[0]} failed`)
  return r.out
}
export const text = async (cwd: string, args: string[]) => (await git(cwd, args)).toString().trim()
export const maybe = async (cwd: string, args: string[]) => { const r = await run(cwd, args); return r.code ? null : r.out.toString().trim() }

/** Clones of one repository share root commits, so this identifies the same project on every machine. */
export async function identity(root: string): Promise<string | null> {
  if ((await maybe(root, ['rev-parse', '--is-shallow-repository'])) !== 'false') return null
  const r = await maybe(root, ['rev-list', '--max-parents=0', 'HEAD'])
  return r ? 'git:' + createHash('sha256').update(r.split('\n').sort().join('\n')).digest('hex').slice(0, 24) : null
}
export const init = (root: string) => git(root, ['init', '--quiet'])
export const toplevel = async (p: string) => { const t = await maybe(p, ['rev-parse', '--show-toplevel']); return t && realpathSync(t) }
/** Null also when the folder is gone, as a worktree can be deleted at any moment. */
export const branch = (p: string) => maybe(p, ['symbolic-ref', '--short', '-q', 'HEAD']).catch(() => null)

const SECRET_NAME = /(^|\/)(\.env(\..+)?|\.npmrc|\.netrc|\.pypirc|\.git-credentials|id_(rsa|dsa|ecdsa|ed25519)|credentials(\.json)?|auth\.json|.*\.(pem|key|p12|pfx|keystore|jks))$/i
export const secretName = (p: string) => SECRET_NAME.test(p) && !/\.(example|sample|template)$/i.test(p)
export function safePath(p: string) {
  return p.length > 0 && !isAbsolute(p) && !p.includes('\0') && !p.includes('\\') && normalize(p) === p && !p.split('/').some((s) => s === '..' || s === '.' || s.toLowerCase() === '.git')
}

type Raw = { head: string | null; staged: Buffer; unstaged: Buffer; untracked: Inspection['untracked'] }
const patches = async (cwd: string) => ({ staged: await git(cwd, ['diff', '--cached', ...DIFF]), unstaged: await git(cwd, ['diff', ...DIFF]) })
function numstat(b: Buffer, staged: boolean) {
  return b.toString().split('\0').filter(Boolean).map((l) => { const [a, d, ...p] = l.split('\t'); return { path: p.join('\t'), additions: a === '-' ? null : Number(a), deletions: d === '-' ? null : Number(d), staged } })
}
function digest(r: Raw, cwd: string) {
  const h = createHash('sha256').update(r.head ?? 'none').update('\0').update(r.staged).update('\0').update(r.unstaged)
  for (const u of r.untracked) { h.update('\0' + u.path); if (!u.blocked) h.update(readFileSync(join(cwd, u.path))) }
  return h.digest('hex')
}
export async function untracked(cwd: string): Promise<Inspection['untracked']> {
  const list = (await git(cwd, ['ls-files', '--others', '--exclude-standard', '-z'])).toString().split('\0').filter(Boolean).sort()
  if (list.length > 2000) throw new GitError('There are more than 2000 untracked files. Ignore or commit them first.')
  return list.map((path) => {
    const s = lstatSync(join(cwd, path))
    let blocked: string | undefined
    if (path.endsWith('/')) blocked = 'nested repository'
    else if (s.isSymbolicLink()) blocked = 'symbolic link'
    else if (!s.isFile()) blocked = 'not a regular file'
    else if (!safePath(path)) blocked = 'unsupported path'
    else if (secretName(path)) blocked = 'looks like a credential'
    else if (s.size > LIMITS.fileBytes) blocked = 'larger than 2 MB'
    else if (hasSecret(readFileSync(join(cwd, path), 'latin1'))) blocked = 'contains a credential'
    return { path, size: s.size, blocked }
  })
}

export async function inspect(cwd: string, projectId: string): Promise<Inspection> {
  if (!(await toplevel(cwd))) return { projectId, head: null, branch: null, files: [], untracked: [], blockers: ['This project is not a Git repository, so its files cannot be moved.'], patchBytes: 0, digest: 'not-git' }
  const head = await maybe(cwd, ['rev-parse', '--verify', 'HEAD'])
  if (!head) return { projectId, head: null, branch: null, files: [], untracked: [], blockers: ['The repository has no commits yet. Create one first.'], patchBytes: 0, digest: 'no-commit' }
  const { staged, unstaged } = await patches(cwd), un = await untracked(cwd), blockers: string[] = []
  const files = [...numstat(await git(cwd, ['diff', '--cached', '--numstat', '--no-renames', '-z']), true), ...numstat(await git(cwd, ['diff', '--numstat', '--no-renames', '-z']), false)]
  if ((await identity(cwd)) !== projectId) blockers.push('The repository identity no longer matches this project, or the clone is shallow.')
  if ((await git(cwd, ['ls-files', '--unmerged', '-z'])).length) blockers.push('There are unresolved merge conflicts.')
  const gd = await text(cwd, ['rev-parse', '--absolute-git-dir'])
  if (['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'BISECT_LOG'].some((f) => existsSync(join(gd, f)))) blockers.push('A merge, rebase or similar operation is in progress. Finish it first.')
  if (/^160000 /m.test((await git(cwd, ['ls-files', '-s'])).toString())) blockers.push('This repository uses submodules, which cannot be moved yet.')
  const patch = staged.toString('latin1') + unstaged.toString('latin1')
  if (/^(new file mode|new mode|deleted file mode|old mode) 120000$|^index [0-9a-f]+\.\.[0-9a-f]+ 120000$/m.test(patch)) blockers.push('A changed file is a symbolic link, which cannot be moved safely.')
  for (const f of files) if (secretName(f.path)) blockers.push(`${f.path} looks like a credential file. Commit or revert that change first.`); else if (!safePath(f.path)) blockers.push(`${JSON.stringify(f.path)} has an unsupported path.`)
  if (hasSecret(patch)) blockers.push('The changes contain something that looks like a credential.')
  const bytes = staged.length + unstaged.length
  if (bytes > LIMITS.patchBytes) blockers.push('The changes are larger than the 10 MB transfer limit.')
  if (files.length > LIMITS.files) blockers.push(`More than ${LIMITS.files} files changed.`)
  return { projectId, head, branch: await branch(cwd), files, untracked: un.slice(0, 500), blockers: [...new Set(blockers)], patchBytes: bytes, digest: digest({ head, staged, unstaged, untracked: un }, cwd) }
}

export async function exportBundle(cwd: string, projectId: string, want: string, paths: string[]): Promise<Bundle> {
  const i = await inspect(cwd, projectId)
  if (i.blockers.length) throw new GitError(i.blockers[0])
  if (i.digest !== want) throw new GitError('Files changed since the preview. Review the handoff again.')
  const ok = new Map(i.untracked.map((u) => [u.path, u])), { staged, unstaged } = await patches(cwd)
  let total = staged.length + unstaged.length
  const files = paths.map((path) => {
    const u = ok.get(path)
    if (!u || u.blocked) throw new GitError(`${path} cannot be transferred${u?.blocked ? `: ${u.blocked}` : ''}.`)
    const full = join(cwd, path)
    if (realpathSync(dirname(full)) !== join(realpathSync(cwd), dirname(path)).replace(/\/\.?$/, '')) throw new GitError(`${path} is reached through a symbolic link.`)
    const fd = openSync(full, constants.O_RDONLY | constants.O_NOFOLLOW)
    try { const data = readFileSync(fd); total += data.length; return { path, executable: !!(lstatSync(full).mode & 0o100), data: data.toString('base64') } } finally { closeSync(fd) }
  })
  if (total > LIMITS.patchBytes) throw new GitError('The selection is larger than the 10 MB transfer limit.')
  if ((await inspect(cwd, projectId)).digest !== want) throw new GitError('Files changed during the transfer. Review the handoff again.')
  return { projectId, base: i.head!, staged: staged.toString('base64'), unstaged: unstaged.toString('base64'), untracked: files }
}

export async function checkBase(repo: string, base: string): Promise<string[]> {
  if (!/^[0-9a-f]{40,64}$/.test(base)) return ['The base commit is invalid.']
  return (await maybe(repo, ['cat-file', '-e', base + '^{commit}'])) === null
    ? [`Commit ${base.slice(0, 8)} is missing on this machine. Push it from the source, then run git fetch in ${repo}.`] : []
}

export async function prepareWorktree(repo: string, path: string, branchName: string, b: Bundle): Promise<string> {
  if ((await identity(repo)) !== b.projectId) throw new GitError('The destination repository is not the same project.')
  const missing = await checkBase(repo, b.base)
  if (missing.length) throw new GitError(missing[0])
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  await git(repo, ['worktree', 'add', '--quiet', '-b', branchName, path, b.base])
  try {
    const staged = Buffer.from(b.staged, 'base64'), unstaged = Buffer.from(b.unstaged, 'base64')
    for (const [patch, flags] of [[staged, ['--index']], [unstaged, []]] as const) {
      if (!patch.length) continue
      const names = numstat(await git(path, ['apply', '--numstat', '-z', '-'], patch), false)
      const bad = names.find((n) => !safePath(n.path) || secretName(n.path))
      if (bad) throw new GitError(`The patch contains an unsafe path: ${JSON.stringify(bad.path)}`)
      if (/^(new file mode|new mode) (120000|160000)$/m.test(patch.toString('latin1'))) throw new GitError('The patch creates a link, which is not allowed.')
      await git(path, ['apply', '--check', '--whitespace=nowarn', ...flags, '-'], patch).catch((e) => { throw new GitError('The changes do not apply cleanly on the destination: ' + e.message) })
      await git(path, ['apply', '--whitespace=nowarn', ...flags, '-'], patch)
    }
    const root = realpathSync(path)
    for (const f of b.untracked) {
      if (!safePath(f.path) || secretName(f.path)) throw new GitError(`Unsafe file path: ${JSON.stringify(f.path)}`)
      const full = join(root, f.path), parts = f.path.split('/').slice(0, -1)
      let dir = root
      for (const s of parts) { dir = join(dir, s); if (!existsSync(dir)) mkdirSync(dir); if (!lstatSync(dir).isDirectory()) throw new GitError(`${f.path} would be written through a link.`) }
      const fd = openSync(full, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, f.executable ? 0o755 : 0o644)
      try { const d = Buffer.from(f.data, 'base64'); let o = 0; while (o < d.length) o += writeSync(fd, d, o) } finally { closeSync(fd) }
    }
    // Trust the result only if regenerating both patches here gives the source's exact bytes.
    const now = await patches(path), have = (await git(path, ['ls-files', '--others', '--exclude-standard', '-z'])).toString().split('\0').filter(Boolean).sort()
    if (!now.staged.equals(staged) || !now.unstaged.equals(unstaged) || have.join('\0') !== b.untracked.map((f) => f.path).sort().join('\0')) throw new GitError('The transferred files did not match the source, so the copy was discarded.')
    return createHash('sha256').update(JSON.stringify(b)).digest('hex')
  } catch (e) { await removeWorktree(repo, path, branchName); throw e }
}
export async function removeWorktree(repo: string, path: string, branchName: string) {
  await run(repo, ['worktree', 'remove', '--force', path]); rmSync(path, { recursive: true, force: true })
  await run(repo, ['worktree', 'prune']); await run(repo, ['branch', '-D', branchName])
}

export function splitDiff(patch: string): FileDiff[] {
  return patch.split(/^(?=diff --git )/m).filter((s) => s.startsWith('diff --git ')).map((s) => {
    const path = s.match(/^\+\+\+ b\/(.+?)\t?$/m)?.[1] ?? s.match(/^--- a\/(.+?)\t?$/m)?.[1] ?? s.match(/^diff --git a\/(.+) b\/\1$/m)?.[1] ?? 'file'
    const at = s.search(/^@@ /m), diff = at >= 0 ? s.slice(at).replace(/\n$/, '') : /GIT binary patch|Binary files/.test(s) ? 'Binary file changed' : s.split('\n').slice(1).filter((l) => /mode/.test(l)).join('\n')
    return { path, diff: clean(diff), additions: at < 0 ? 0 : (diff.match(/^\+/gm) ?? []).length, deletions: at < 0 ? 0 : (diff.match(/^-/gm) ?? []).length }
  })
}
export async function checkoutDiff(cwd: string) {
  const head = await maybe(cwd, ['rev-parse', '--verify', 'HEAD'])
  if (!head && !(await toplevel(cwd))) return { files: [], truncated: false, branch: null, head: null }
  // Before the first commit, everything is compared with an empty tree.
  const files = splitDiff((await git(cwd, ['diff', head ? 'HEAD' : await text(cwd, ['hash-object', '-t', 'tree', '/dev/null']), ...DIFF])).toString())
  for (const u of await untracked(cwd)) {
    if (u.blocked) { files.push({ path: u.path, diff: `Not shown: ${u.blocked}`, additions: 0, deletions: 0 }); continue }
    const b = readFileSync(join(cwd, u.path))
    if (b.includes(0)) { files.push({ path: u.path, diff: 'Binary file added', additions: 0, deletions: 0 }); continue }
    const l = clean(b.toString()).replace(/\n$/, '').split('\n')
    files.push({ path: u.path, diff: `@@ -0,0 +1,${l.length} @@\n` + l.map((x) => '+' + x).join('\n'), additions: l.length, deletions: 0 })
  }
  let budget = LIMITS.diff, truncated = false
  for (const f of files) { if (f.diff.length > budget) { f.diff = f.diff.slice(0, budget) + '\n… truncated …'; truncated = true } budget = Math.max(0, budget - f.diff.length) }
  return { files: files.slice(0, LIMITS.files), truncated: truncated || files.length > LIMITS.files, branch: await branch(cwd), head }
}
const listings = new Map<string, { at: number; files: Promise<string[]> }>()
/** Tracked and untracked files, never ignored ones. Name matches rank above path matches, then shorter paths. */
export async function searchFiles(cwd: string, query: string): Promise<string[]> {
  let l = listings.get(cwd)
  if (!l || Date.now() - l.at > 5000) { l = { at: Date.now(), files: run(cwd, ['ls-files', '-co', '--exclude-standard', '--deduplicate', '-z']).then((r) => r.code ? [] : r.out.toString().split('\0').filter(Boolean), () => []) }; listings.set(cwd, l) }
  return rank(await l.files, query)
}
export function rank(files: string[], query: string): string[] {
  const q = query.toLowerCase(), out: [number, string][] = []
  for (const f of files) {
    const p = f.toLowerCase(), n = p.slice(p.lastIndexOf('/') + 1)
    let s = n.startsWith(q) ? 0 : n.includes(q) ? 1 : p.includes(q) ? 2 : -1
    if (s < 0) { let i = 0; for (const c of p) if (c === q[i]) i++; if (i < q.length) continue; s = 3 }
    out.push([s * 10_000 + f.length, f])
  }
  return out.sort((a, b) => a[0] - b[0]).slice(0, 20).map((x) => x[1])
}
export const projectName = (root: string) => basename(root.replace(new RegExp(sep + '$'), ''))
