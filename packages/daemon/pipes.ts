import type { ChildProcess } from 'node:child_process'
import { PIPE_WINDOW, type PipeToDaemon, type PipeToHub } from '../protocol/index.ts'
import { DATA_DIR } from './config.ts'
import { nameOf, OWNER, podman, spawnPodman } from './podman.ts'

/** Frames between the daemon and the program in the box: what it is, the number of the connection, the length, and the data. */
const HELLO = 0, OPEN = 1, READY = 2, DATA = 3, SEEN = 4, END = 5, HEAD = 9, CHUNK = 65_536
/** Connections of one machine, and how long the program in a box stays without any. */
const MAX = 300, IDLE = 60_000, START = 12_000, BEAT = 20_000
const Thread = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/

/** Runs in the box, one for all its connections, because starting one takes a third of a second and some memory.
 *  Each side says how much it has passed on, so a slow connection holds up only itself. It ends with its stdin, and by itself if the daemon goes silent: nothing outside can end it. */
const PROGRAM = `
const net = require('net'), all = new Map(); let rest = Buffer.alloc(0), heard = Date.now()
const out = (t, id, d) => { d = d || Buffer.alloc(0); const h = Buffer.alloc(${HEAD}); h[0] = t; h.writeUInt32BE(id, 1); h.writeUInt32BE(d.length, 5); process.stdout.write(Buffer.concat([h, d])) }
const num = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b }
const open = (id, port, hosts) => {
  const s = net.connect({ port, host: hosts[0] }), c = { s, room: ${PIPE_WINDOW} }, mine = () => all.get(id) === c; let up = false, bad = false
  all.set(id, c)
  s.on('connect', () => { if (!mine()) return s.destroy(); up = true; s.setNoDelay(true); out(${READY}, id) })
  s.on('data', (d) => { if (!mine()) return; c.room -= d.length; if (c.room < ${CHUNK}) s.pause(); out(${DATA}, id, d) })
  s.on('error', () => { bad = true })
  s.on('close', () => { if (!mine()) return; all.delete(id); if (!up && hosts[1]) return open(id, port, hosts.slice(1)); out(${END}, id, up && !bad ? undefined : Buffer.from([up ? 1 : 0])) })
}
const take = (t, id, d) => {
  if (t === ${OPEN}) return open(id, d.readUInt16BE(0), ['127.0.0.1', '::1'])
  const c = all.get(id); if (!c) return
  if (t === ${DATA}) c.s.write(d, (e) => { if (!e && all.get(id) === c) out(${SEEN}, id, num(d.length)) })
  else if (t === ${SEEN}) { c.room += d.readUInt32BE(0); if (c.room >= ${CHUNK}) c.s.resume() }
  else if (t === ${END}) { all.delete(id); c.s.end(); c.s.resume(); setTimeout(() => c.s.destroy(), 3000) }
}
process.stdin.on('data', (d) => {
  heard = Date.now(); rest = rest.length ? Buffer.concat([rest, d]) : d
  while (rest.length >= ${HEAD}) { const n = ${HEAD} + rest.readUInt32BE(5); if (rest.length < n) break; const f = rest.subarray(0, n); rest = rest.subarray(n); take(f[0], f.readUInt32BE(1), f.subarray(${HEAD})) }
})
const bye = () => process.exit(0)
process.stdin.on('end', bye); process.stdin.on('close', bye); process.stdin.on('error', bye); process.stdout.on('error', bye)
setInterval(() => { if (Date.now() - heard > ${BEAT * 3}) bye() }, 5000)
out(${HELLO}, 0)
`
type Conn = { id: string; n: number; box: Box; /** Given to the hub or the box, and not passed on there yet. */ toHub: number; toBox: number }
type Box = { thread: string; p?: ChildProcess; conns: Map<number, Conn>; early: Buffer[]; over: boolean; heard: boolean; used: number; timer?: NodeJS.Timeout }
const num = (n: number, size: 2 | 4 = 4) => { const b = Buffer.alloc(size); b.writeUIntBE(n, 0, size); return b }

/** Connections from the hub to ports in boxes. */
export class Pipes {
  send: (m: PipeToHub) => void = () => {}
  private conns = new Map<string, Conn>()
  private boxes = new Map<string, Box>()
  private last = 0

  handle(m: PipeToDaemon) {
    const c = this.conns.get(m.id)
    if (m.t === 'pipe_open') {
      if (c) return
      const no = (error: string) => this.send({ t: 'pipe_end', id: m.id, error })
      if (!Thread.test(m.thread) || !Number.isInteger(m.port) || m.port < 1 || m.port > 65535) return no('That is not a port in a box.')
      if (this.conns.size >= MAX) return no('Too many connections to boxes on this machine.')
      const box = this.boxes.get(m.thread) ?? this.start(m.thread), n = this.last = this.last % 0xffffffff + 1, made: Conn = { id: m.id, n, box, toHub: 0, toBox: 0 }
      this.conns.set(m.id, made); box.conns.set(n, made); this.put(box, OPEN, n, num(m.port, 2))
    } else if (!c) return
    else if (m.t === 'pipe_data') {
      const d = Buffer.from(m.data, 'base64'); c.toBox += d.length
      if (c.toBox > PIPE_WINDOW) { this.put(c.box, END, c.n); return this.drop(c, 'Too much was sent at once.') }
      this.put(c.box, DATA, c.n, d)
    } else if (m.t === 'pipe_seen') { const n = Math.min(m.n, c.toHub); c.toHub -= n; if (n) this.put(c.box, SEEN, c.n, num(n)) }
    else { this.forget(c); this.put(c.box, END, c.n) }
  }
  /** The hub is gone. */
  closeAll() { for (const b of [...this.boxes.values()]) this.close(b) }

  private forget(c: Conn) { this.conns.delete(c.id); c.box.conns.delete(c.n); c.box.used = Date.now() }
  private drop(c: Conn, error?: string) { this.forget(c); this.send({ t: 'pipe_end', id: c.id, error }) }
  private put(b: Box, type: number, n: number, d: Buffer = Buffer.alloc(0)) {
    const h = Buffer.alloc(HEAD); h[0] = type; h.writeUInt32BE(n, 1); h.writeUInt32BE(d.length, 5)
    const f = Buffer.concat([h, d]); if (b.p) b.p.stdin!.write(f); else b.early.push(f)
  }
  private start(thread: string): Box {
    const b: Box = { thread, conns: new Map(), early: [], over: false, heard: false, used: Date.now() }
    this.boxes.set(thread, b)
    void this.run(b).catch((e) => { console.error('preview:', e.message); this.close(b, 'The box could not be reached.') })
    return b
  }
  private async run(b: Box) {
    const r = await podman(['container', 'inspect', '--format', `{{.State.Status}}\t{{index .Config.Labels "${OWNER}"}}`, nameOf(b.thread)], START)
    if (b.over) return
    if (r.code || r.out.trim() !== `running\t${DATA_DIR}`) return this.close(b, 'The box of this session is not running.')
    const p = b.p = spawnPodman(['exec', '-i', nameOf(b.thread), 'node', '-e', PROGRAM], { stdio: ['pipe', 'pipe', 'ignore'] })
    p.stdin!.on('error', () => {})
    p.on('error', () => this.close(b, 'Podman could not be started.'))
    p.on('close', (code) => this.close(b, code === 126 || code === 127 ? 'The image of this box has no Node.js, which previews need.' : 'The connection to the box has ended.'))
    let rest: Buffer = Buffer.alloc(0)
    p.stdout!.on('data', (d: Buffer) => {
      rest = rest.length ? Buffer.concat([rest, d]) : d; b.heard = true
      while (!b.over && rest.length >= HEAD) {
        const n = HEAD + rest.readUInt32BE(5)
        if (n > HEAD + CHUNK) return this.close(b, 'The connection to the box broke.') // what is in a box is not trusted
        if (rest.length < n) break
        const f = rest.subarray(0, n); rest = rest.subarray(n); this.take(b, f[0]!, f.readUInt32BE(1), f.subarray(HEAD))
      }
    })
    for (const f of b.early.splice(0)) p.stdin!.write(f)
    const began = Date.now()
    b.timer = setInterval(() => {
      if (!b.heard && Date.now() - began > START) return this.close(b, 'The box did not answer in time.')
      if (!b.conns.size && Date.now() - b.used > IDLE) return this.close(b)
      this.put(b, HELLO, 0)
    }, BEAT / 4).unref()
  }
  private take(b: Box, type: number, n: number, d: Buffer) {
    const c = b.conns.get(n); if (!c) return
    if (type === READY) this.send({ t: 'pipe_ready', id: c.id })
    else if (type === DATA) {
      c.toHub += d.length
      if (c.toHub > PIPE_WINDOW) { this.put(b, END, n); return this.drop(c, 'The connection to the box broke.') }
      this.send({ t: 'pipe_data', id: c.id, data: d.toString('base64') })
    } else if (type === SEEN && d.length === 4) { const k = Math.min(d.readUInt32BE(0), c.toBox); c.toBox -= k; this.send({ t: 'pipe_seen', id: c.id, n: k }) }
    else if (type === END) this.drop(c, !d.length ? undefined : d[0] ? 'The program in the box broke the connection.' : 'Nothing listens on this port in the box.')
  }
  /** Closing its stdin ends the program in the box. Only then the client of Podman may go, if it has not by itself. */
  private close(b: Box, why = 'The connection to the box has ended.') {
    if (b.over) return
    b.over = true; clearInterval(b.timer); if (this.boxes.get(b.thread) === b) this.boxes.delete(b.thread)
    for (const c of [...b.conns.values()]) this.drop(c, why)
    const p = b.p; if (!p) return
    p.stdin!.end()
    const t = setTimeout(() => p.kill('SIGKILL'), 5000).unref(); p.once('exit', () => clearTimeout(t))
  }
}
