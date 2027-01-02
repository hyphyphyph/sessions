import { closeSync, constants, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { extname, join, resolve } from 'node:path'
import { DATA_DIR } from './config.ts'

// Files the user attached, which the agent opens by path. They outlive the turn, so that a later message can refer to them again.
const ROOT = join(DATA_DIR, 'files'), KEEP = 30 * 86_400_000
export const filesOf = (thread: string) => join(ROOT, thread)
/** Before a turn. The time of the folder is when the session last worked. */
export function openFiles(dir: string) { mkdirSync(dir, { recursive: true, mode: 0o700 }); utimesSync(dir, new Date(), new Date()); return dir }
/** After a turn. Most sessions have no files. */
export function closeFiles(dir: string) { try { rmdirSync(dir) } catch { /* not empty */ } }

/** A plain name for the folder, whatever the hub sent: no path, no control characters, and short enough for the file system. */
export function fileName(name: string) {
  const s = name.replace(/[^\p{L}\p{M}\p{N}_. -]/gu, '_').trim(); if (/^\.*$/.test(s)) return 'file'
  const ext = [...extname(s)].slice(0, 20).join(''), stem = [...s.slice(0, s.length - extname(s).length)]
  while (Buffer.byteLength(stem.join('') + ext) > 200) stem.pop()
  return stem.join('') + ext
}
/** Writes them and returns what the agent is told. A file that is there already, such as from a message sent again, is used as it is; another one of the same name gets a number. `seen`: where the agent finds that folder, if it is in a box. */
export function keepFiles(dir: string, files: { name: string; data: string }[] | undefined, seen = dir): string {
  if (!files?.length) return ''
  const paths = files.map((f) => {
    const data = Buffer.from(f.data, 'base64'), name = fileName(f.name), ext = extname(name)
    for (let n = 1; ; n++) {
      const path = join(dir, n === 1 ? name : `${name.slice(0, name.length - ext.length)}-${n}${ext}`)
      try { writeFileSync(path, data, { mode: 0o600, flag: 'wx' }); return path } catch (e: any) { if (e.code !== 'EEXIST') throw e }
      try { if (readFileSync(path).equals(data)) return path } catch { /* a folder, or not readable */ }
    }
  })
  return `\n\nThe user attached ${paths.length === 1 ? 'this file' : 'these files'}:\n${paths.map((p) => '- ' + seen + p.slice(dir.length)).join('\n')}`
}
/** Reads a file in a folder that a box can write to, or null. Links may lead around inside it but never out. Where the file really is, is asked once more after opening it: nothing can be exchanged any more then. */
export function readInside(root: string, path: string, max: number): Buffer | null {
  let fd: number | undefined
  try {
    const top = realpathSync(root) + '/', real = realpathSync(resolve(root, path)); if (!real.startsWith(top)) return null
    fd = openSync(real, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const s = fstatSync(fd); if (!s.isFile() || s.size > max || !readlinkSync(`/proc/self/fd/${fd}`).startsWith(top)) return null
    const b = readFileSync(fd); return b.length <= max ? b : null
  } catch { return null } finally { if (fd !== undefined) closeSync(fd) }
}
/** Deletes those of sessions that have not worked for 30 days. */
export function sweepFiles(now = Date.now()) {
  let all: string[]; try { all = readdirSync(ROOT) } catch { return }
  for (const x of all) try { if (now - statSync(join(ROOT, x)).mtimeMs > KEEP) rmSync(join(ROOT, x), { recursive: true, force: true }) } catch { /* next time */ }
}
