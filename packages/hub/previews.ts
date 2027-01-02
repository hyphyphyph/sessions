import { randomUUID } from 'node:crypto'
import { Agent, request, STATUS_CODES, type ClientRequest, type IncomingMessage, type ServerResponse } from 'node:http'
import { Duplex } from 'node:stream'
import type { Context } from 'hono'
import { boxOf, PIPE_WINDOW, type PipeToHub } from '../protocol/index.ts'
import type { User } from './auth.ts'
import type { Config } from './config.ts'
import type { Db } from './db.ts'
import type { Links } from './links.ts'
import { seal, sha, token, unseal } from './util.ts'

/** Connections to one port at a time, as requests beyond wait; then all of a session and of a machine, where more are refused. */
const PER_PORT = 24, PER_SESSION = 64, PER_MACHINE = 256
/** How long opening may take, a connection waits for its next request (servers often close after five seconds), a link works, and access is trusted while something is open. */
const OPENING = 15_000, IDLE = 4_000, LINK = 60_000, RECHECK = 2_000
/** On the address of a preview, this path belongs to the hub. */
const ENTER = '/.jibjarb/open'
const FIRST = 'amber bold brave bright calm clever crisp eager gentle golden happy jolly kind lively lucky mellow misty nimble noble polite proud quick quiet rosy silver sleek steady sunny swift vivid warm witty'.split(' ')
const SECOND = 'acorn badger beaver birch bison canyon cedar condor coral dingo eagle falcon fern fjord gecko heron ibex jay koala lark lemur maple meadow newt otter panda puffin raven robin salmon tiger willow'.split(' ')
/** Words to tell it from others, and the first 48 random bits of the id, by which the session is found again. Not its title or project: names of hosts become public with their certificates. */
const nameOf = (thread: string) => `${FIRST[parseInt(thread.slice(-2), 16) % FIRST.length]}-${SECOND[parseInt(thread.slice(-4, -2), 16) % SECOND.length]}-${thread.replaceAll('-', '').slice(0, 12)}`
const LABEL = /^([1-9]\d{0,4})-([a-z]+-[a-z]+-([0-9a-f]{8})([0-9a-f]{4}))$/

type At = { host: string; port: number; name: string; /** The ids it can be. */ from: string; to: string }
type Seen = { thread: string; machine: string; /** Changes when the machine connects again, which ends all connections from before. */ key: string }
type Open = { session: string; at: At; key: string; end: () => void }
class Refused extends Error { constructor(readonly status: number, message: string) { super(message) } }

/** One connection to a port in a box, in place of a socket. */
class Pipe extends Duplex {
  readonly id = randomUUID()
  idle?: NodeJS.Timeout
  private ready = false; private over = false; private room = PIPE_WINDOW; private owed = 0; private next?: { data: Buffer; done: () => void }; private timer: NodeJS.Timeout
  constructor(private links: Links, readonly seen: Seen, port: number, private gone: () => void) {
    super({ allowHalfOpen: false })
    this.on('error', () => {})
    this.timer = setTimeout(() => this.destroy(new Refused(504, 'The box did not answer in time.')), OPENING)
    links.tell(seen.machine, { t: 'pipe_open', id: this.id, thread: seen.thread, port })
  }
  hear(m: PipeToHub) {
    if (this.destroyed) return
    if (m.t === 'pipe_ready') { this.ready = true; clearTimeout(this.timer); this.flow() }
    else if (m.t === 'pipe_seen') { this.room = Math.min(PIPE_WINDOW, this.room + m.n); this.flow() }
    else if (m.t === 'pipe_data') {
      const d = Buffer.from(m.data, 'base64'); this.owed += d.length
      if (this.owed > PIPE_WINDOW) return void this.destroy(new Refused(502, 'The machine sent too much at once.'))
      if (this.push(d)) this.give()
    } else { this.over = true; if (m.error || !this.ready || this.idle) this.destroy(new Refused(502, m.error ?? 'The box ended the connection.')); else { this.flow(); this.push(null) } }
  }
  private give() { if (this.owed && !this.over) { this.links.tell(this.seen.machine, { t: 'pipe_seen', id: this.id, n: this.owed }); this.owed = 0 } }
  private flow() {
    const w = this.next; if (!w || !this.ready) return
    if (this.over) w.data = Buffer.alloc(0) // nobody takes it any more
    while (w.data.length && this.room > 0) {
      const d = w.data.subarray(0, Math.min(this.room, 128_000)); w.data = w.data.subarray(d.length); this.room -= d.length
      this.links.tell(this.seen.machine, { t: 'pipe_data', id: this.id, data: d.toString('base64') })
    }
    if (!w.data.length) { this.next = undefined; w.done() }
  }
  override _read() { this.give() }
  override _write(data: Buffer, _e: string, done: () => void) { this.next = { data, done }; this.flow() }
  override _destroy(e: Error | null, done: (e: Error | null) => void) {
    clearTimeout(this.timer); clearTimeout(this.idle); this.gone()
    if (!this.over) this.links.tell(this.seen.machine, { t: 'pipe_end', id: this.id })
    done(e)
  }
  // What the HTTP client of Node expects of a socket.
  destroySoon() { if (this.writableEnded) this.destroy(); else this.end(() => this.destroy()) }
  setTimeout() { return this } setNoDelay() { return this } setKeepAlive() { return this } ref() { return this } unref() { return this }
}

const HOP = ['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade']
/** Would reach beyond the address of the preview, such as `clear-site-data`, which also deletes the cookies of the app, or are set here. */
const NOT_BACK = new Set(['clear-site-data', 'strict-transport-security', 'public-key-pins', 'alt-svc', 'nel', 'report-to', 'referrer-policy', 'x-robots-tag'])
const pairs = (raw: string[]) => { const r: [string, string][] = []; for (let i = 0; i < raw.length; i += 2) r.push([raw[i]!, raw[i + 1]!]); return r }
/** Headers without those for one hop, which are also those that `connection` names. */
function passed(m: IncomingMessage) {
  const hop = new Set([...HOP, ...(m.headers.connection ?? '').split(',').map((s) => s.trim().toLowerCase())])
  return pairs(m.rawHeaders).filter(([k]) => !hop.has(k.toLowerCase()))
}
const navigates = (q: IncomingMessage) => ['GET', 'HEAD'].includes(q.method!) && (q.headers['sec-fetch-mode'] ? q.headers['sec-fetch-mode'] === 'navigate' : /\btext\/html\b/.test(q.headers.accept ?? ''))
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`)
const page = (title: string, text: string, link: [string, string]) => `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${esc(title)}</title><style>body{font:16px/1.5 system-ui,sans-serif;max-width:30rem;margin:18vh auto;padding:0 1.2rem;color-scheme:light dark}h1{font-size:1.2rem}</style><h1>${esc(title)}</h1><p>${esc(text)}</p><p><a href="${esc(link[0])}">${esc(link[1])}</a></p></html>`
const OURS = { 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-robots-tag': 'noindex, nofollow', 'x-content-type-options': 'nosniff' }

/** Shows what runs on a port in a box, on an address of its own. */
export class Previews {
  private base: string | null; private scheme: string; private suffix: string; private cookie: string; private tryCookie: string; private theirs: Set<string>
  private pipes = new Map<string, Pipe>()
  private tokens = new Map<string, { host: string; session: string; state: string; path: string; until: number }>()
  private active = new Set<Open>()
  private timer?: NodeJS.Timeout
  private agent: Agent
  constructor(private cfg: Config, private db: Db, private links: () => Links) {
    const u = new URL(cfg.PUBLIC_URL), pre = cfg.secure ? '__Host-' : ''
    this.base = cfg.PREVIEW_HOST ?? null; this.scheme = u.protocol + '//'; this.suffix = u.port && ':' + u.port
    this.cookie = pre + 'jibjarb-preview'; this.tryCookie = pre + 'jibjarb-preview-try'
    // Those of the app are only sent to its own host. Should that ever change, a box still does not get them.
    this.theirs = new Set([this.cookie, this.tryCookie, pre + 'sessions', pre + 'sessions-login'])
    const agent: any = this.agent = new Agent({ keepAlive: true, maxSockets: PER_PORT }), { keepSocketAlive, reuseSocket } = agent
    agent.createConnection = (o: { seen: Seen; port: number }) => this.connect(o.seen, Number(o.port))
    agent.keepSocketAlive = (p: Pipe) => { p.idle = setTimeout(() => p.destroy(), IDLE); return keepSocketAlive.call(agent, p) }
    agent.reuseSocket = (p: Pipe, q: ClientRequest) => { clearTimeout(p.idle); p.idle = undefined; reuseSocket.call(agent, p, q) }
  }

  /** `{port}` is replaced in the browser. Null: this hub has no address for previews. */
  address(thread: string): string | null { return this.base && `${this.scheme}{port}-${nameOf(thread)}.${this.base}${this.suffix}` }
  fromMachine(machineId: string, m: PipeToHub) { const p = this.pipes.get(m.id); if (p?.seen.machine === machineId) p.hear(m) }
  gone(machineId: string) { for (const p of [...this.pipes.values()]) if (p.seen.machine === machineId) p.destroy(new Refused(503, 'The machine went offline.')) }

  // ---------- whose request it is ----------
  private parse(host: string): At | null {
    const l = this.base && host.endsWith('.' + this.base) ? host.slice(0, -this.base.length - 1).match(LABEL) : null
    return l && Number(l[1]) <= 65535 ? { host: host + this.suffix, port: Number(l[1]), name: l[2]!, from: `${l[3]}-${l[4]}-0000-0000-000000000000`, to: `${l[3]}-${l[4]}-ffff-ffff-ffffffffffff` } : null
  }
  /** Undefined is the app. Null is nobody: an address that only resembles one of a preview must not get the app. */
  private at(header: string | undefined): At | null | undefined {
    if (!this.base || !header) return
    const h = header.toLowerCase(), bare = h.split(':')[0]!.replace(/\.+$/, '')
    if (bare !== this.base && !bare.endsWith('.' + this.base)) return
    const at = this.parse(bare); return at?.host === h ? at : null
  }
  private whose(q: IncomingMessage) { return this.base && pairs(q.rawHeaders).filter(([k]) => k.toLowerCase() === 'host').length > 1 ? null : this.at(q.headers.host) }
  private async see(session: string, at: At): Promise<Seen | null> {
    const rows = await this.db.rows(`select t.id, s.machine_id, s.checkout_id, m.back_at from web_sessions w join threads t on t.owner=w.user_id join segments s on s.id=t.segment_id join machines m on m.id=s.machine_id
      where w.id_hash=$1 and w.expires_at > now() and t.id between $2 and $3 and m.revoked_at is null and exists (select 1 from machine_access a where a.user_id=t.owner and a.machine_id=s.machine_id)
      and not exists (select 1 from thread_machines tm where tm.thread_id=t.id and not exists (select 1 from machine_access a where a.user_id=t.owner and a.machine_id=tm.machine_id))`, [session, at.from, at.to])
    const t = rows.find((r) => nameOf(r.id) === at.name && r.checkout_id === boxOf(r.id))
    return t ? { thread: t.id, machine: t.machine_id, key: `${t.id}@${t.machine_id}@${t.back_at}` } : null
  }
  private cookieOf(q: IncomingMessage, name: string) { return q.headers.cookie?.split(';').map((p) => p.trim()).find((p) => p.startsWith(name + '='))?.slice(name.length + 1) }
  /** The app session that a cookie stands for. It names its address, so it is worth nothing on another. */
  private session(q: IncomingMessage, at: At): string | null {
    try { const [host, session] = JSON.parse(unseal(this.cfg.SESSION_SECRET, decodeURIComponent(this.cookieOf(q, this.cookie)!))); return host === at.host ? session : null } catch { return null }
  }
  /** Previews of one user share cookies by the rules of browsers, as one site. So a page of one must not use another, unless both are of the same session. */
  private foreign(q: IncomingMessage, at: At) {
    const site = q.headers['sec-fetch-site'], o = q.headers.origin
    if (site === 'same-origin' && q.headers.upgrade === undefined) return false
    if (o !== undefined) return !o.startsWith(this.scheme) || this.at(o.slice(this.scheme.length))?.name !== at.name
    return !navigates(q) && (site === 'same-site' || site === 'cross-site')
  }

  // ---------- the link that works once ----------
  /** In the app: gives a signed-in owner the way to a preview. */
  async open(c: Context, user: User | undefined) {
    const back: [string, string] = ['/', 'Open JibJarb'], to = c.req.query('to') ?? '', state = c.req.query('state') ?? ''
    let u: URL | undefined; try { u = new URL(to) } catch { /* not an address */ }
    const at = u && u.protocol + '//' === this.scheme && !u.username && !u.password ? this.at(u.host) : null
    if (!u || !at || !/^[0-9a-f]{64}$/.test(state)) return c.html(page('This is not a preview', 'The address is not one of a preview of this JibJarb.', back), 400)
    if (!user) return c.html(page('Sign in first', 'Previews are only for the owner of the session. Sign in to JibJarb, then open the preview again.', back), 401)
    if (!(await this.see(user.session, at))) return c.html(page('No such preview', 'This session does not exist or is not available to you.', back), 404)
    const now = Date.now(), t = token()
    for (const [k, l] of this.tokens) if (l.until < now) this.tokens.delete(k)
    this.tokens.set(sha(t), { host: at.host, session: user.session, state, path: u.pathname + u.search, until: now + LINK })
    return c.redirect(`${this.scheme}${at.host}${ENTER}?t=${t}`)
  }
  /** For Caddy, before it gets a certificate. */
  async known(c: Context) {
    const at = this.parse(c.req.query('domain') ?? ''), rows = at ? await this.db.rows('select t.id, s.checkout_id from threads t join segments s on s.id=t.segment_id where t.id between $1 and $2', [at.from, at.to]) : []
    return rows.some((r) => nameOf(r.id) === at!.name && r.checkout_id === boxOf(r.id)) ? c.text('yes') : c.text('no', 404)
  }
  private set(name: string, value: string, more = '') { return `${name}=${value}; Path=/; HttpOnly; SameSite=Lax${this.cfg.secure ? '; Secure' : ''}${more}` }
  /** The state is known only to the browser that has asked, so a link is of no use to another. */
  private ask(q: IncomingMessage, s: ServerResponse, at: At) {
    const had = this.cookieOf(q, this.tryCookie), state = had && /^[\w-]{43}$/.test(had) ? had : token()
    s.writeHead(302, { ...OURS, location: `${this.cfg.origin}/auth/preview?state=${sha(state)}&to=${encodeURIComponent(this.scheme + at.host + (q.url!.length < 4000 ? q.url : '/'))}`, 'set-cookie': this.set(this.tryCookie, state, '; Max-Age=600') }).end()
  }
  private async enter(q: IncomingMessage, s: ServerResponse, at: At) {
    const k = sha(new URL(q.url!, 'http://x').searchParams.get('t') ?? ''), l = this.tokens.get(k), state = this.cookieOf(q, this.tryCookie)
    this.tokens.delete(k)
    if (!l || l.until < Date.now() || l.host !== at.host || !state || sha(state) !== l.state || !(await this.see(l.session, at))) return this.say(q, s, 403, 'This link does not work any more. It works once, for a minute, in the browser that asked for it, and needs cookies.', ['/', 'Open the preview'])
    s.writeHead(302, { ...OURS, location: this.scheme + at.host + l.path, 'set-cookie': this.set(this.cookie, encodeURIComponent(seal(this.cfg.SESSION_SECRET, JSON.stringify([at.host, l.session])))) }).end()
  }

  // ---------- requests ----------
  /** True: it was for a preview, and is answered here. */
  request(q: IncomingMessage, s: ServerResponse): boolean {
    const at = this.whose(q); if (at === undefined) return false
    s.on('error', () => {})
    if (!at) this.say(q, s, 404, 'There is no preview at this address.')
    else this.answer(q, s, at).catch((e) => { console.error('preview:', e.message); this.say(q, s, 500, 'Something went wrong on the hub. Try again.') })
    return true
  }
  private async answer(q: IncomingMessage, s: ServerResponse, at: At) {
    if (!q.url!.startsWith('/')) return this.say(q, s, 400, 'Invalid request.')
    if (q.url!.split('?')[0] === ENTER) return this.enter(q, s, at)
    const session = this.session(q, at), seen = session && await this.see(session, at)
    if (s.destroyed) return
    if (!seen) return navigates(q) ? this.ask(q, s, at) : this.say(q, s, 401, 'Open this preview from JibJarb first.')
    if (this.foreign(q, at)) return this.say(q, s, 403, 'A page of another address has asked for this.')
    this.pass(q, s, at, session!, seen)
  }
  private say(q: IncomingMessage, s: ServerResponse, status: number, text: string, link: [string, string] = ['', 'Try again']) {
    if (s.headersSent || s.destroyed) return void s.destroy()
    const html = /\btext\/html\b/.test(q.headers.accept ?? '')
    s.writeHead(status, { ...OURS, 'content-type': `text/${html ? 'html' : 'plain'}; charset=utf-8`, 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'", ...(q.complete ? {} : { connection: 'close' }) })
    s.end(html ? page(status < 500 ? 'Preview not available' : 'Nothing to show', text, link) : text + '\n')
  }

  // ---------- passing on ----------
  private connect(seen: Seen, port: number): Pipe {
    const all = [...this.pipes.values()], full = all.filter((p) => p.seen.thread === seen.thread).length >= PER_SESSION || all.filter((p) => p.seen.machine === seen.machine).length >= PER_MACHINE
    const p: Pipe = new Pipe(this.links(), seen, port, () => this.pipes.delete(p.id))
    this.pipes.set(p.id, p)
    // Later, as the client listens for errors only from then on.
    if (full || !this.links().online(seen.machine)) setImmediate(() => p.destroy(new Refused(503, full ? 'Too many connections are open to this box.' : 'The machine is offline.')))
    return p
  }
  /** The address of a program in the box, as the browser has to see it. Any other is left as it is. */
  private outward(v: string, at: At) { return v.replace(/^(?:https?:)?\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\])(?::(\d{1,5}))?(?=[/?#]|$)/i, (_, p) => `${this.scheme}${p ?? 80}-${at.name}.${this.base}${this.suffix}`) }
  /** Dev servers refuse hosts they do not know, so to them all comes from localhost. */
  private toBox(q: IncomingMessage, at: At, seen: Seen): ClientRequest {
    const local = (v: string) => { const m = v.startsWith(this.scheme) ? v.slice(this.scheme.length).match(/^([^/]+)(.*)$/s) : null, o = m && this.at(m[1]); return o && o.name === at.name ? `http://localhost:${o.port}${m![2]}` : null }
    const headers: [string, string][] = [['Host', 'localhost:' + at.port]]
    for (const [k, v] of passed(q)) {
      const n = k.toLowerCase()
      if (n === 'host' || n === 'expect' || n === 'forwarded' || n === 'x-real-ip' || n.startsWith('x-forwarded-')) continue
      if (n === 'cookie') { const c = v.split(';').map((p) => p.trim()).filter((p) => p && !this.theirs.has(p.split('=')[0]!.trim())).join('; '); if (c) headers.push([k, c]) }
      else if (n === 'origin' || n === 'referer') { const l = local(v); if (l ?? (n === 'origin')) headers.push([k, l ?? v]) }
      else headers.push([k, v])
    }
    headers.push(['X-Forwarded-Host', at.host], ['X-Forwarded-Proto', this.scheme.slice(0, -3)])
    if (q.headers.upgrade) headers.push(['Connection', 'Upgrade'], ['Upgrade', 'websocket'])
    // Without one of these a body could be taken for the next request.
    else if (q.headers['transfer-encoding']) headers.push(['Transfer-Encoding', 'chunked'])
    else if (!q.headers['content-length'] && !['GET', 'HEAD', 'OPTIONS'].includes(q.method!)) headers.push(['Content-Length', '0'])
    return request({ agent: this.agent, host: seen.key, port: at.port, method: q.method, path: q.url, headers: headers.flat(), seen } as object)
  }
  private back(m: IncomingMessage, at: At): string[] {
    const r: string[] = []
    for (const [k, v] of passed(m)) {
      const n = k.toLowerCase()
      if (NOT_BACK.has(n)) continue
      if (n === 'set-cookie') {
        const parts = v.split(';'), name = parts[0]!.split('=')[0]!.trim()
        if (!this.theirs.has(name)) r.push(k, parts.filter((p, i) => !i || p.split('=')[0]!.trim().toLowerCase() !== 'domain').join(';'))
      } else r.push(k, n === 'location' || n === 'access-control-allow-origin' ? this.outward(v, at) : v)
    }
    // Not `no-referrer`, with which browsers also hide the origin of a page from its own server.
    return [...r, 'Referrer-Policy', 'same-origin', 'X-Robots-Tag', 'noindex, nofollow']
  }
  private pass(q: IncomingMessage, s: ServerResponse, at: At, session: string, seen: Seen) {
    const body = !!q.headers['transfer-encoding'] || Number(q.headers['content-length'] ?? 0) > 0
    let out: ClientRequest, answered = false
    const done = this.track({ session, at, key: seen.key, end: () => { out.destroy(); s.destroy() } })
    s.on('close', () => { done(); out.destroy() })
    const go = (again: boolean) => {
      const o = out = this.toBox(q, at, seen)
      o.on('response', (m) => {
        answered = true
        s.writeHead(m.statusCode!, m.statusMessage, this.back(m, at)); s.flushHeaders()
        m.on('error', () => s.destroy()); m.pipe(s)
      })
      // Without this, a switch of protocols that nobody asked for would leave the browser waiting.
      o.on('upgrade', (_m, p) => { p.destroy(); this.say(q, s, 502, 'The program in the box gave an invalid answer.') })
      o.on('error', (e: NodeJS.ErrnoException) => {
        if (s.destroyed) return
        if (answered) return void s.destroy()
        // The box may close a waiting connection just when it is used again.
        if (again && o.reusedSocket && !body && ['GET', 'HEAD'].includes(q.method!)) return go(false)
        this.say(q, s, e instanceof Refused ? e.status : 502, e instanceof Refused ? e.message : 'The program in the box gave no valid answer.')
      })
      if (body) q.pipe(o); else o.end()
    }
    go(true)
  }

  /** WebSockets. True: it was for a preview. */
  upgrade(q: IncomingMessage, socket: Duplex, head: Buffer): boolean {
    const at = this.whose(q); if (at === undefined) return false
    const deny = (status: number) => { socket.end(`HTTP/1.1 ${status} ${STATUS_CODES[status] ?? ''}\r\nconnection: close\r\ncontent-length: 0\r\n\r\n`) }
    const go = async () => {
      if (!at) return deny(404)
      if (q.method !== 'GET' || q.headers.upgrade?.toLowerCase() !== 'websocket' || !q.url!.startsWith('/')) return deny(400)
      const session = this.session(q, at), seen = session && await this.see(session, at)
      if (!seen) return deny(401)
      if (this.foreign(q, at)) return deny(403)
      if (socket.destroyed) return
      const out = this.toBox(q, at, seen), end = () => { out.destroy(); socket.destroy() }, done = this.track({ session: session!, at, key: seen.key, end })
      socket.on('close', () => { done(); out.destroy() })
      out.on('error', (e) => { if (!socket.writableEnded) deny(e instanceof Refused ? e.status : 502) })
      out.on('response', (m) => { m.resume(); deny(m.statusCode!); out.destroy() })
      out.on('upgrade', (m, p, first) => {
        const h = pairs([...this.back(m, at), 'Connection', 'Upgrade', 'Upgrade', 'websocket'])
        socket.write(`HTTP/1.1 101 Switching Protocols\r\n${h.map(([k, v]) => `${k}: ${v}\r\n`).join('')}\r\n`, 'latin1')
        if (first.length) socket.write(first)
        if (head.length) p.write(head)
        socket.on('close', () => p.destroy()); p.on('close', () => socket.end())
        socket.pipe(p); p.pipe(socket)
      })
      out.end()
    }
    go().catch((e) => { console.error('preview:', e.message); deny(500) })
    return true
  }

  // ---------- access that ends ----------
  /** Each request is checked when it comes. What stays open is checked again and again, whatever the reason access ends for. */
  private track(o: Open) {
    this.active.add(o); this.timer ??= setTimeout(() => void this.recheck(), RECHECK).unref()
    return () => { this.active.delete(o) }
  }
  private async recheck() {
    const by = Map.groupBy(this.active, (o) => o.session + ' ' + o.at.name)
    try { for (const l of by.values()) { const now = await this.see(l[0]!.session, l[0]!.at); for (const o of l) if (o.key !== now?.key) { this.active.delete(o); o.end() } } } catch (e: any) { console.error('previews:', e.message) }
    this.timer = this.active.size ? setTimeout(() => void this.recheck(), RECHECK).unref() : undefined
  }
}
