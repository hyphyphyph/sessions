import { createHash, randomUUID } from 'node:crypto'
import { chmod, lstat, mkdir, readdir, rm } from 'node:fs/promises'
import { readdirSync, readFileSync } from 'node:fs'
import { request as plainly, type ClientRequest, type IncomingMessage } from 'node:http'
import { request as securely } from 'node:https'
import { join } from 'node:path'
import { Transform, type Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { z } from 'zod'
import { BOX_HOME, BoxRepo, MOVE_BROKEN, RepoUrl } from '../protocol/index.ts'
import type { Box } from './box.ts'
import { REPOS } from './boxes.ts'
import { DATA_DIR } from './config.ts'
import { quiesce } from './env.ts'
import { OWNER, podman, spawnPodman } from './podman.ts'
import { clean } from './redact.ts'

/** For silence only: a large box may take hours. Until the first byte, the other machine may have to build its image. After the last one, `tar` still sets the times of folders. */
const SILENCE = Number(process.env.SESSIONS_MOVE_MS ?? 120_000), START = 75 * 60_000, MINUTE = 60_000
const TALK = '/jibjarb/talk', MARK = 'jibjarb.move'
/** Comes after the archive, and only if `tar` was content. So an output that was cut short is never taken for a whole box. */
const END = Buffer.from('JIBJARB-END')
/** Before the archive: these letters, the length of what follows, and a `Head` as JSON. */
const MAGIC = Buffer.from('JJB1'), HEAD = 1_000_000
const Head = z.object({ tar: z.enum(['gnu', 'busybox']), /** As in the store. */ cloned: z.record(RepoUrl, z.object({ dir: z.string().max(300).regex(/^[^/\0]+$/).refine((d) => d !== '.' && d !== '..'), there: z.boolean() })), state: z.array(BoxRepo).max(100) })
export type Head = z.infer<typeof Head>
export type Hub = { url: string; bearer: string }
export type Sum = { bytes: number; sha256: string }

// ---------- what stays behind ----------
/** Folders that a command makes again. They stay behind only where Git ignores them, and if no repository is in them. */
const AGAIN = new Set(['node_modules', 'bower_components', '.venv', 'venv', '__pycache__', '.tox', '.nox', '.eggs', '.pytest_cache', '.mypy_cache', '.ruff_cache', 'target', 'dist', 'build', '_build', '.next', '.nuxt', '.output', '.svelte-kit', '.astro', '.angular', '.turbo', '.parcel-cache', '.vite', '.gradle', '.dart_tool', 'DerivedData', 'zig-out', 'zig-cache', '.zig-cache', 'elm-stuff', 'coverage'])
/** In the home, where programs keep what they can download again. */
const CACHES = ['.cache', '.npm/_cacache', '.local/share/pnpm/store', '.bun/install/cache', '.yarn/berry/cache', '.cargo/registry', '.cargo/git', '.gradle/caches', '.m2/repository', 'go/pkg/mod', '.nuget/packages', '.pub-cache']
const IGNORED = `printf '%s\\0%s\\0' "$1" "$d"; git ls-files -o -i --exclude-standard --directory -z 2>/dev/null`
// Git also lists a folder that is not ignored itself if all in it is, such as one with only an .env. That one goes along.
const SURE = `cd ${BOX_HOME} || exit 1; while IFS= read -r r && IFS= read -r p; do ( cd -- "./$r" && git check-ignore -q -- "$p" ) </dev/null >/dev/null 2>&1 || continue
case "$p" in node_modules|*/node_modules) ;; *) [ -z "$(find "./$r/$p" -name .git -print </dev/null 2>/dev/null | head -n 1)" ] || continue ;; esac
if [ "$r" = . ]; then printf '%s\\n' "$p"; else printf '%s\\n' "$r/$p"; fi; done; for c in ${CACHES.join(' ')}; do [ -d "$c" ] && [ ! -L "$c" ] && printf '%s\\n' "$c"; done; exit 0`
const SIZES = `cd ${BOX_HOME} || exit 1; set --; while IFS= read -r x; do set -- "$@" "./$x"; done; echo "= $(du -sk . ${TALK} 2>/dev/null </dev/null)"; [ $# = 0 ] || echo "- $(du -sk "$@" 2>/dev/null </dev/null)"`

// ---------- programs in the box ----------
/** By this, what is left after a crash is found again. It is not the mark of turns, which the daemon would end after a minute. */
const ENV = { SESSIONS_MOVES: DATA_DIR }
/** Runs a script without needing more than `sh`. Like the archive, all it needs is in the box, because what it works on is not trusted. */
async function sh(b: Box, script: string, args: string[] = [], input = '', ms = 5 * MINUTE): Promise<{ code: number; out: Buffer; err: string }> {
  const runId = 'move-' + randomUUID(), p = b.spawn('/bin/sh', ['-c', script, 'sh', ...args], { env: { ...b.env(), ...ENV, SESSIONS_RUN_ID: runId }, stdio: ['pipe', 'pipe', 'pipe'] }), all: Buffer[] = []; let size = 0, late = false, err = ''; p.stderr!.on('data', (d) => { err = (err + d).slice(-4000) })
  const t = setTimeout(() => { late = true; void quiesce(runId) }, ms); p.stdin!.on('error', () => {}); p.stdin!.end(input)
  p.stdout!.on('data', (d: Buffer) => { if ((size += d.length) <= 20_000_000) all.push(d) }) // what is not read goes along
  const code = await new Promise<number>((ok) => { p.on('error', () => ok(127)); p.on('close', (c) => ok(c ?? 1)) }); clearTimeout(t)
  if (late) throw new Error('Looking at the box took too long.'); return { code, out: Buffer.concat(all), err }
}
const KIND = `case "$(tar --version 2>&1)" in *'GNU tar'*) k=gnu ;; *[Bb]usy[Bb]ox*) k=busybox ;; *) k=other ;; esac; command -v tar >/dev/null 2>&1 || k=none`
const NO_TAR = { none: 'The image of this box has no tar, which is needed to move it. Add tar to the image.', other: 'The image of this box has a tar that JibJarb does not know. Add GNU tar to the image.' }
async function tarOf(b: Box): Promise<Head['tar']> {
  const r = await sh(b, KIND + '; echo $k'), k = r.out.toString().trim(); if (k === 'gnu' || k === 'busybox') return k
  throw new Error(k === 'none' || k === 'other' ? NO_TAR[k] : `The box could not be looked at. ${words(r.err)}`.trim())
}
async function leaves(b: Box): Promise<string[]> {
  const mark = randomUUID(), r = await sh(b, REPOS(7, IGNORED), [mark]), ask: string[] = []
  for (const part of r.out.toString().split(mark + '\0').slice(1)) { const [dir, ...l] = part.split('\0'); for (const x of l) { const p = x.slice(0, -1); if (x.endsWith('/') && AGAIN.has(p.slice(p.lastIndexOf('/') + 1)) && !(dir + p).includes('\n') && !(dir + p).includes('\ufffd')) ask.push(dir!, p) } }
  return [...new Set((await sh(b, SURE, [], ask.map((x) => x + '\n').join(''))).out.toString().split('\n').filter(Boolean))].sort()
}
/** About how much `send` would send. Zero if the box has no program to tell it. */
export async function look(b: Box): Promise<{ bytes: number; left: string[] }> {
  await tarOf(b); const left = await leaves(b), out = (await sh(b, SIZES, [], left.map((x) => x + '\n').join(''))).out.toString(), sum = (s: string) => [...s.matchAll(/^(?:= )?(\d+)\s/gm)].reduce((n, m) => n + Number(m[1]), 0), [all, less = ''] = out.split(/^- /m)
  return { bytes: Math.max(0, sum(all!) - sum(less)) * 1024, left: left.slice(0, 200).map((x) => x.slice(0, 1000)) }
}

// ---------- the connection ----------
const open = (hub: Hub, move: string, method: 'GET' | 'PUT'): ClientRequest => { const url = new URL(`/api/daemon/moves/${encodeURIComponent(move)}`, hub.url), q = (url.protocol === 'https:' ? securely : plainly)(url, { method, agent: false, headers: { authorization: `Bearer ${hub.bearer}`, 'content-type': 'application/octet-stream' } }); q.on('socket', (s) => s.setKeepAlive(true, 30_000)); return q }
/** What the hub says. Whatever else it is, the hub itself knows better why. */
const answer = (q: ClientRequest) => new Promise<IncomingMessage>((ok, no) => { q.on('error', () => no(new Error(MOVE_BROKEN))); q.on('close', () => no(new Error(MOVE_BROKEN))); q.on('response', (r) => { if (r.statusCode === 200) ok(r); else { no(new Error(MOVE_BROKEN)); q.destroy() } }) })
/** Ends something once nothing has moved for too long. */
function patience(stop: AbortSignal | undefined, first = SILENCE) { const c = new AbortController(); if (stop?.aborted) throw new Error(MOVE_BROKEN); stop?.addEventListener('abort', () => c.abort(new Error(MOVE_BROKEN))); let last = Date.now(), limit = first; const t = setInterval(() => { if (Date.now() - last > limit) c.abort(new Error('The box stopped moving on its way.')) }, 500); return { signal: c.signal, beat: () => { last = Date.now(); limit = SILENCE }, stop: () => clearInterval(t) } }
const counter = () => { const h = createHash('sha256'); let bytes = 0; return { add: (d: Buffer) => { h.update(d); bytes += d.length; return d }, sum: (): Sum => ({ bytes, sha256: h.digest('hex') }) } }
const words = (err: string) => clean(err).trim().split('\n').at(-1)!.slice(0, 300)
const full = (err: string) => /no space left|quota exceeded/i.test(err)

// ---------- sending ----------
const PACK = (args: string) => `export LC_ALL=C; tar ${args} -X - -C / ${BOX_HOME.slice(1)} ${TALK.slice(1)} || exit; printf ${END}`
/** Exactly to the nanosecond, as build tools compare times, and with holes of files kept. The small tar knows neither. */
const ARGS = { gnu: '--format=posix --pax-option=delete=atime,delete=ctime -S -cf - --anchored --no-wildcards', busybox: '-cf -' }
const pattern = (tar: Head['tar'], x: string) => `${BOX_HOME.slice(1)}/${tar === 'gnu' ? x : x.replace(/[\\*?[\]]/g, '\\$&')}\n`
/** Packs the home and the conversations in the box and hands them to the hub, as fast as it takes them. */
export async function send(b: Box, hub: Hub, move: string, about: Omit<Head, 'tar'>, stop?: AbortSignal): Promise<Sum> {
  const tar = await tarOf(b), left = await leaves(b), runId = 'move-' + randomUUID(), c = counter(), w = patience(stop), head = Buffer.from(JSON.stringify({ tar, ...about } satisfies Head)), size = Buffer.alloc(4); size.writeUInt32BE(head.length)
  const p = b.spawn('/bin/sh', ['-c', PACK(ARGS[tar])], { env: { ...b.env(), ...ENV, SESSIONS_RUN_ID: runId }, stdio: ['pipe', 'pipe', 'pipe'] }); let err = '', tail: Buffer = Buffer.alloc(0)
  p.stdin!.on('error', () => {}); p.stdin!.end(left.map((x) => pattern(tar, x)).join('')); p.stderr!.on('data', (d) => { err = (err + d).slice(-4000) })
  const ended = new Promise<number>((ok) => { p.on('error', () => ok(127)); p.on('close', (n) => ok(n ?? 1)) })
  const why = (code: number) => code === 1 && tar === 'gnu' ? 'Files in the box changed while it was packed. Stop what still runs in it, and try again.' : /permission denied/i.test(err) ? `A file in the box cannot be read. ${words(err)}` : `The box could not be packed. ${words(err)}`.trim()
  const out = new Transform({
    transform(d: Buffer, _e, cb) { w.beat(); const all = tail.length ? Buffer.concat([tail, d]) : d, n = Math.max(0, all.length - END.length); tail = Buffer.from(all.subarray(n)); cb(null, c.add(all.subarray(0, n))) },
    flush(cb) { void ended.then((code) => code || !tail.equals(END) ? cb(Object.assign(new Error(why(code)), { told: true })) : cb()) },
  })
  const q = open(hub, move, 'PUT'), ok = answer(q); ok.catch(() => {})
  try {
    out.push(c.add(Buffer.concat([MAGIC, size, head]))); await pipeline(p.stdout as Readable, out, q, { signal: w.signal }).catch((e) => { throw w.signal.aborted ? w.signal.reason : new Error(e.told ? e.message : MOVE_BROKEN) })
    w.beat(); const r = await Promise.race([ok, new Promise<never>((_, no) => w.signal.addEventListener('abort', () => no(w.signal.reason)))]); r.resume(); return c.sum()
  } finally { w.stop(); q.destroy(); await quiesce(runId, 500) }
}

// ---------- receiving ----------
const UNPACK = `export LC_ALL=C; ${KIND}; echo $k; case $1$k in gnugnu|busyboxgnu|busyboxbusybox) ;; *) exit 9 ;; esac; tar -xpf - -C / || exit; cat >/dev/null 2>&1; echo DONE`
/** Exactly `n` bytes, without more than that leaving the stream. */
async function take(s: IncomingMessage, n: number): Promise<Buffer> {
  for (;;) { const d = s.read(n) as Buffer | null; if (d) { if (d.length === n) return d; throw new Error(MOVE_BROKEN) } if (s.readableEnded || s.destroyed) throw new Error(MOVE_BROKEN); await new Promise<void>((ok) => { const go = () => { for (const e of ['readable', 'end', 'close', 'error']) s.off(e, go); ok() }; for (const e of ['readable', 'end', 'close', 'error']) s.on(e, go) }) }
}
/** Fetches a box into the new folder `dir`. It is unpacked by a container that has nothing else: no network, no login, no key, and only `home` and `talk` can be written to. So whatever the archive holds, it ends up there or nowhere. */
export async function receive(hub: Hub, move: string, dir: string, image: string, stop?: AbortSignal): Promise<Sum & { head: Head }> {
  const name = 'jibjarb-move-' + randomUUID(), c = counter(), w = patience(stop, START), q = open(hub, move, 'GET'); w.signal.addEventListener('abort', () => q.destroy())
  for (const d of ['', 'home', 'talk']) await mkdir(join(dir, d), { mode: 0o700, recursive: !d })
  try {
    q.end(); const r = await answer(q); r.on('error', () => {}); const first = await take(r, 8), n = first.readUInt32BE(4); w.beat()
    if (!first.subarray(0, 4).equals(MAGIC) || n > HEAD) throw new Error('What arrived is not a box.')
    const raw = await take(r, n); c.add(first); c.add(raw); const head = (() => { try { return Head.parse(JSON.parse(raw.toString())) } catch { throw new Error('What arrived is not a box.') } })()
    const mount = (d: string, at: string) => ['--mount', `type=bind,"src=${join(dir, d).replaceAll('"', '""')}",dst=${at}`]
    const p = spawnPodman(['run', '--rm', '-i', '--name', name, '--pull', 'never', '--network', 'none', '--read-only', '--read-only-tmpfs=false', '--userns', 'keep-id', '--user', `${process.getuid!()}:${process.getgid!()}`, '--security-opt', 'no-new-privileges', '--security-opt', 'label=disable', '--cap-drop', 'ALL', '--memory', '1g', '--pids-limit', '64', '--label', `${OWNER}=${DATA_DIR}`, '--label', `${MARK}=${move}`, '--workdir', '/', ...mount('home', BOX_HOME), ...mount('talk', TALK), '--entrypoint', '/bin/sh', image, '-c', UNPACK, 'sh', head.tar], { stdio: ['pipe', 'pipe', 'pipe'] })
    let out = '', err = '', over = false; p.stdout!.on('data', (d) => { out = (out + d).slice(0, 1000) }); p.stderr!.on('data', (d) => { err = (err + d).slice(-4000) }); const ended = new Promise<void>((ok) => { const f = () => { over = true; ok() }; p.on('error', f); p.on('close', f) })
    const why = () => full(err) ? 'There is not enough disk space on the machine it was moving to.' : /^other/.test(out) ? NO_TAR.other : /^none|^$/.test(out.trim()) && !err.includes('tar:') ? `The box could not be unpacked. ${words(err) || NO_TAR.none}` : head.tar === 'gnu' && /^busybox/.test(out) ? 'The image of this box is another one there, and its tar is too small to unpack it.' : `The box could not be unpacked. ${words(err)}`.trim()
    const late = (ms: number) => new Promise<void>((ok) => setTimeout(ok, ms).unref())
    try {
      await pipeline(r, new Transform({ transform(d: Buffer, _e, cb) { w.beat(); cb(null, c.add(d)) } }), p.stdin!, { signal: w.signal })
    } catch (e: any) { if (['EPIPE', 'ERR_STREAM_PREMATURE_CLOSE'].includes(e.code) || over) { await Promise.race([ended, late(5000)]); throw new Error(why()) } throw new Error(MOVE_BROKEN) }
    w.stop(); await Promise.race([ended, late(15 * MINUTE)]); if (!out.trim().endsWith('DONE')) throw new Error(over ? why() : 'Unpacking the box took too long.')
    await settle(dir); return { ...c.sum(), head }
  } catch (e) { throw w.signal.aborted ? w.signal.reason : e } finally { w.stop(); q.destroy(); await podman(['rm', '-f', '-i', '-t', '0', name]) }
}
/** The daemon mounts the folders of the conversations by their path. A link in place of one would put any folder of this machine into the box. */
async function settle(dir: string) {
  const go = async (at: string, depth: number) => { await chmod(at, 0o700); if (depth) for (const f of await readdir(at)) { const x = join(at, f); if ((await lstat(x)).isDirectory()) await go(x, depth - 1); else await rm(x) } }
  await chmod(join(dir, 'home'), 0o700); await go(join(dir, 'talk'), 2)
}
/** The conversations of Claude that came along. */
export function talks(dir: string): string[] { const at = join(dir, 'talk/claude/projects'); try { return readdirSync(at, { withFileTypes: true }).filter((d) => d.isDirectory()).flatMap((d) => readdirSync(join(at, d.name))).flatMap((f) => f.match(/^([\w-]{1,200})\.jsonl$/)?.[1] ?? []).slice(0, 1000) } catch { return [] } }

// ---------- tidying up ----------
/** Deletes a folder of a move. All in it belongs to the daemon's user, but folders can be read-only. */
export async function wipe(dir: string) {
  try { await rm(dir, { recursive: true, force: true }) } catch {
    const free = async (at: string) => { await chmod(at, 0o700); for (const e of await readdir(at, { withFileTypes: true })) if (e.isDirectory()) await free(join(at, e.name)) }
    await free(dir); await rm(dir, { recursive: true, force: true })
  }
}
/** What a daemon left that was killed during a move: the programs in a box that is sent, and what had arrived so far. */
export async function leftovers() {
  const tag = `SESSIONS_MOVES=${DATA_DIR}`; for (const d of readdirSync('/proc')) try { if (/^\d+$/.test(d) && Number(d) !== process.pid && readFileSync(`/proc/${d}/environ`, 'utf8').split('\0').includes(tag)) process.kill(Number(d), 'SIGKILL') } catch { /* gone, or of somebody else */ }
  const at = join(DATA_DIR, 'boxes'), l = await readdir(at).then((l) => l.filter((f) => f.startsWith('.move-')), () => []); if (!l.length) return
  const r = await podman(['ps', '-aq', '--filter', `label=${OWNER}=${DATA_DIR}`, '--filter', `label=${MARK}`]); for (const id of r.out.split('\n').filter(Boolean)) await podman(['rm', '-f', '-i', '-t', '0', id])
  for (const f of l) await wipe(join(at, f)).catch((e) => console.error('left from a move:', e.message))
}
