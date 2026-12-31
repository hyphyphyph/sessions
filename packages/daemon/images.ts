import { closeSync, constants, fstatSync, openSync, readFileSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, relative, resolve } from 'node:path'
import { imageRef, imageType, LIMITS } from '../protocol/index.ts'

type Shown = { name: string; data: string }
const within = (root: string, p: string) => { const r = relative(root, p); return r !== '' && r.split('/')[0] !== '..' }
/** An image file in the project or the temporary folder, also after symlinks. Anything else is not read. */
export function readImage(cwd: string, path: string): Shown | null {
  let fd: number | undefined
  try {
    const real = realpathSync(resolve(cwd, path))
    if (![cwd, ...['/tmp', tmpdir()].map((x) => realpathSync(x))].some((r) => within(r, real))) return null
    fd = openSync(real, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const s = fstatSync(fd)
    if (!s.isFile() || s.size > LIMITS.shownBytes) return null
    const b = readFileSync(fd)
    return b.length <= LIMITS.shownBytes && imageType(b) ? { name: basename(path).slice(0, 200), data: b.toString('base64') } : null
  } catch { return null } finally { if (fd !== undefined) closeSync(fd) }
}
export function sniff(data: string): Shown | null {
  if (data.length > Math.ceil(LIMITS.shownBytes / 3) * 4) return null
  const b = Buffer.from(data, 'base64'), t = imageType(b)
  return t && b.length <= LIMITS.shownBytes ? { name: `image.${t.split('/')[1]}`, data: b.toString('base64') } : null
}

// Every part is bounded, so odd text cannot make the search slow.
const IMAGE = /!\[[^\]\n]{0,1000}\]\(\s{0,9}(?:<([^<>\n]{1,4096})>|((?:[^\s()<>]|\([^\s()]{0,200}\)){1,4096}))(?:\s{1,9}["'(][^\n]{0,500}?)?\s{0,9}\)/g
/** Finds ![alt](path) in streamed text, also when it arrives in pieces. Each path is reported once per text. */
export class ImageRefs {
  private tail = new Map<string, string>(); private seen = new Set<string>()
  push(item: string, delta: string): string[] {
    const s = (this.tail.get(item) ?? '') + delta, out: string[] = []; let end = 0
    for (const m of s.matchAll(IMAGE)) {
      end = m.index + m[0].length
      const src = imageRef((m[1] ?? m[2])!), key = item + '\n' + src
      if (/^[a-z][a-z0-9+.-]*:|^\/\//i.test(src) || src.length > 4096 || this.seen.has(key)) continue
      this.seen.add(key); out.push(src)
    }
    const open = s.indexOf('![', Math.max(end, s.length - 5000))
    this.tail.set(item, open >= 0 ? s.slice(open) : s.endsWith('!') && end < s.length ? '!' : '')
    return out
  }
}
