import { copyFileSync, existsSync, mkdirSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { LIMITS, type FileDiff } from '../protocol/index.ts'
import { maybe, run, secretName, splitDiff } from './git.ts'
import { bound, hasSecret } from './redact.ts'

/** Longer than this, and a repository is too large to be looked at after each command. */
const SLOW = Number(process.env.SESSIONS_TRACE_MS ?? 2500), ALL = 60_000

/** Finds which files commands change, which agents do not report: many edits are made by a script. Git compares the folder before and after, with an index and a store of its own, so the repository itself is left alone. */
export class Trace {
  private last: { tree: string; head: string } | null = null; private line: Promise<unknown> = Promise.resolve(); private env: Record<string, string> = {}; private off = false
  /** `dir` is a private folder that is deleted after the turn. */
  constructor(private cwd: string, private dir: string) { this.line = this.begin() }
  /** Once it knows how things are now. It is not worth waiting long for. */
  ready() { return Promise.race([this.line, new Promise((r) => setTimeout(r, 300))]) }
  private async begin() {
    try {
      const [index, objects] = (await maybe(this.cwd, ['rev-parse', '--git-path', 'index', '--git-path', 'objects']))?.split('\n') ?? []
      if (!index || !objects) { this.off = true; return }
      mkdirSync(join(this.dir, 'objects'), { recursive: true, mode: 0o700 })
      // With a copy of the real index, Git only reads the files that differ from it.
      const from = resolve(this.cwd, index); if (existsSync(from)) copyFileSync(from, join(this.dir, 'index'))
      this.env = { GIT_INDEX_FILE: join(this.dir, 'index'), GIT_OBJECT_DIRECTORY: join(this.dir, 'objects'), GIT_ALTERNATE_OBJECT_DIRECTORIES: resolve(this.cwd, objects) }
      this.last = await this.look()
    } catch { this.off = true }
  }
  private async look() {
    const t = Date.now(), git = async (args: string[]) => { const r = await run(this.cwd, args, undefined, undefined, SLOW, this.env); if (r.code) throw new Error(r.err); return r.out.toString().trim() }
    const all = await run(this.cwd, ['add', '-A', '--ignore-errors', '.'], undefined, undefined, SLOW, this.env); if (/took too long/.test(all.err)) throw new Error(all.err) // one file it may not read does not matter
    const tree = await git(['write-tree']), head = await maybe(this.cwd, ['rev-parse', '--verify', '-q', 'HEAD']) ?? ''
    if (Date.now() - t > SLOW) this.off = true; return { tree, head }
  }
  /** What has changed since the last call. One after the other, as they share the index. */
  changes(): Promise<FileDiff[]> {
    const r = this.line.then(async () => {
      if (this.off || !this.last) return []
      const was = this.last, is = this.last = await this.look(); if (was.tree === is.tree) return []
      // Another branch or what was fetched is not the agent's work, but a commit of its changes leaves them its own.
      if (was.head !== is.head && !/^commit/.test(await maybe(this.cwd, ['reflog', '-1', '--format=%gs']) ?? '')) return []
      const d = await run(this.cwd, ['diff-tree', '-r', '-p', '--no-ext-diff', '--no-textconv', '--no-renames', '--no-color', '--src-prefix=a/', '--dst-prefix=b/', '-U3', was.tree, is.tree], undefined, undefined, SLOW, this.env); if (d.code) return []
      let room = ALL
      return splitDiff(d.out.toString()).slice(0, LIMITS.files).map((f) => { const diff = secretName(f.path) || hasSecret(f.diff) ? 'Not shown: it may contain a secret' : room > 0 ? bound(f.diff, Math.min(room, LIMITS.output)) : 'Not shown: too much has changed'; room -= diff.length; return { ...f, diff } })
    }).catch(() => { this.off = true; return [] })
    this.line = r; return r
  }
  async end() { this.off = true; await this.line; rmSync(this.dir, { recursive: true, force: true }) }
}
