import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, realpathSync, rmdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { readdir } from 'node:fs/promises'
import { basename, join } from 'node:path'
import type { Folder } from '../protocol/index.ts'
import { expand, type LocalProject } from './config.ts'
import * as git from './git.ts'

/** The same folder always gets the same id, so sessions keep finding their project. */
export const idFor = (root: string) => 'dir:' + createHash('sha256').update(root).digest('hex').slice(0, 32)
/** Where projects are looked for and created: the home directory unless another one is set. */
export function projectsFolder(set?: string) { try { const f = realpathSync(expand(set ?? '~')); return statSync(f).isDirectory() ? f : null } catch { return null } }
/** Where sessions without a project work. */
export function homeFolder() { try { const f = realpathSync(homedir()); return f !== '/' && statSync(f).isDirectory() ? f : undefined } catch { return undefined } }
/** Runs `f` on every item, a few at a time. */
export async function each<T, R>(items: T[], f: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = []; let i = 0
  await Promise.all(Array.from({ length: 8 }, async () => { while (i < items.length) { const n = i++; out[n] = await f(items[n]!) } }))
  return out
}
/** When Git last changed something here: a commit, a checkout, a staged file. */
export function activeAt(root: string) {
  const at = ['.git', '.git/HEAD', '.git/index', '.git/logs/HEAD'].map((f) => { try { return statSync(join(root, f)).mtimeMs } catch { return 0 } })
  return Math.round(Math.max(...at)) || undefined
}
const known = new Map<string, string>()
export async function describe(root: string): Promise<LocalProject> {
  const s = statSync(root), key = `${root}:${s.ino}:${s.birthtimeMs}` // finding the first commit is slow in a large repository, and it does not change
  let id = known.get(key)
  if (!id) { id = await git.identity(root) ?? undefined; if (id) known.set(key, id) }
  return { id: idFor(root), projectId: id ?? 'local:' + idFor(root).slice(4), label: basename(root).slice(0, 100), root }
}
const folders = async (dir: string) => (await readdir(dir, { withFileTypes: true }).catch(() => [])).filter((e) => e.isDirectory() && !e.name.startsWith('.') && e.name !== 'node_modules').map((e) => join(dir, e.name))
const repo = (d: string) => existsSync(join(d, '.git'))
/** Git repositories directly in the folder or one level deeper. Hidden folders and links are skipped. */
export async function discover(folder: string, max: number): Promise<LocalProject[]> {
  const top = await folders(folder)
  const roots = [...top.filter(repo), ...(await each(top.filter((d) => !repo(d)), folders)).flat().filter(repo)]
  const recent = roots.map((root) => ({ root, at: activeAt(root) ?? 0 })).sort((a, b) => b.at - a.at).slice(0, max)
  return (await each(recent, (r) => describe(r.root).catch(() => null))).filter((p) => p !== null)
}
/** Resolves a folder chosen in the browser. It has to exist inside the projects folder, without links on the way and not within a project. */
function inside(folder: string, path: string) {
  const dir = join(folder, path); let real; try { real = realpathSync(dir) } catch { throw new Error(`${dir} does not exist.`) }
  if (real !== dir || !statSync(dir).isDirectory()) throw new Error(`${dir} is not a plain folder.`)
  let at = folder; for (const s of path.split('/').filter(Boolean)) { at = join(at, s); if (repo(at)) throw new Error(`${at} is already a project.`) }
  return dir
}
export async function list(folder: string, path: string): Promise<Folder[]> {
  return (await folders(inside(folder, path))).map((d) => ({ name: basename(d), repo: repo(d) })).sort((a, b) => a.name.localeCompare(b.name)).slice(0, 1000)
}
export function createFolder(folder: string, path: string, name: string) {
  const dir = join(inside(folder, path), name)
  try { mkdirSync(dir) } catch (e: any) { throw new Error(e.code === 'EEXIST' ? `${dir} already exists.` : `${dir} could not be created: ${e.code}`) }
  return dir
}
export async function create(folder: string, path: string, name: string): Promise<LocalProject> {
  const root = createFolder(folder, path, name)
  try { await git.init(root) } catch (e) { try { rmdirSync(root) } catch { /* not empty: leave it */ } throw e }
  return describe(root)
}
