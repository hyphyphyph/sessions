import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, realpathSync } from 'node:fs'
import { createServer, request, type IncomingMessage } from 'node:http'
import { connect, type AddressInfo } from 'node:net'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import WebSocket from 'ws'
import { loadConfig } from '../packages/hub/config.ts'
import { Previews } from '../packages/hub/previews.ts'
import { nameOf, OWNER, podman, trouble } from '../packages/daemon/podman.ts'
import { Client, sleep, until, world, type World } from './fixture.ts'

const IMAGE = 'docker.io/library/node:26-slim', HOST = 'preview.localhost'
const ready = !(await trouble()) && !(await podman(['image', 'exists', IMAGE])).code
/** What runs in the box. */
const APP = `
const http = require('http'), { createHash } = require('crypto'), { WebSocketServer } = require('/ws'); let socks = 0, streams = 0
const s = http.createServer((q, r) => {
  const u = new URL(q.url, 'http://x')
  if (u.pathname === '/big') { let n = Number(u.searchParams.get('mb')); const b = Buffer.alloc(1e6, 'x'); r.setHeader('content-length', n * 1e6); const go = () => { while (n-- > 0) if (!r.write(b)) return r.once('drain', go); r.end() }; return go() }
  if (u.pathname === '/up') { const h = createHash('sha256'); let n = 0; q.on('data', (d) => { h.update(d); n += d.length }); return q.on('end', () => r.end(JSON.stringify({ n, sha: h.digest('hex') }))) }
  if (u.pathname === '/sse') { streams++; r.on('close', () => streams--); r.setHeader('content-type', 'text/event-stream'); let i = 0; r.write('data: 0\\n\\n'); const t = setInterval(() => r.write('data: ' + ++i + '\\n\\n'), 150); return r.on('close', () => clearInterval(t)) }
  if (u.pathname === '/cut') { r.write('half'); return setTimeout(() => r.destroy(), 100) }
  if (u.pathname === '/go') { r.statusCode = 302; r.setHeader('location', u.searchParams.get('to')); return r.end() }
  if (u.pathname === '/evil') { r.setHeader('set-cookie', ['a=1; Domain=localhost; Path=/', 'b=2; HttpOnly', 'jibjarb-preview=stolen', 'sessions=mine; domain=.localhost']); r.setHeader('clear-site-data', '"cookies"'); r.setHeader('strict-transport-security', 'max-age=1; includeSubDomains'); r.setHeader('referrer-policy', 'unsafe-url'); return r.end('evil') }
  if (u.pathname === '/counts') return r.end(JSON.stringify({ socks, streams }))
  r.setHeader('content-type', 'text/html'); r.end('<title>In the box</title><pre id=h>' + JSON.stringify({ method: q.method, url: q.url, headers: q.headers }) + '</pre>')
})
s.on('connection', () => socks++); s.listen(3000, '127.0.0.1')
new WebSocketServer({ server: s }).on('connection', (w, q) => { w.send('host ' + q.headers.host + ' origin ' + q.headers.origin); w.on('message', (d, bin) => w.send(d, { binary: bin })) })
http.createServer((q, r) => r.end('six')).listen(3001, '::1')
`
type Answer = { status: number; headers: IncomingMessage['headers']; text: string }

test('settings: the host of previews has to be apart from the app', () => {
  const load = (PUBLIC_URL: string, PREVIEW_HOST?: string) => loadConfig({ DATABASE_URL: 'x', PUBLIC_URL, SESSION_SECRET: 'x'.repeat(32), OIDC_ISSUER: 'https://id.example.com', OIDC_CLIENT_ID: 'x', OIDC_CLIENT_SECRET: 'x', INITIAL_ADMIN_SUBJECT: 'x', PREVIEW_HOST }).PREVIEW_HOST
  expect(load('https://agents.example.com')).toBeUndefined(); expect(load('https://agents.example.com', '')).toBeUndefined()
  expect(load('https://agents.example.com', 'Preview.example.com')).toBe('preview.example.com')
  for (const bad of ['agents.example.com', 'example.com', 'https://preview.example.com', 'preview.example.com:443', '*.example.com', '10.0.0.1', '.example.com']) expect(() => load('https://agents.example.com', bad), bad).toThrow(/PREVIEW_HOST/)
  expect(() => load('http://localhost:8080', 'preview.example.com')).toThrow(/PREVIEW_HOST/)
})

describe.skipIf(!ready)('with a box', () => {
  let w: World, alex: Client, thread: string, other: string, bare: string, machine: string, port: number; const made: string[] = []
  const host = (t = thread, p: number | string = 3000) => new URL(w.hub.svc.previews.address(t)!.replace('{port}', String(p))).host
  const jars = new Map<Client, Map<string, string>>()
  /** Names are not looked up, so that any Host can be sent. Cookies are kept as a browser does, for one host each. */
  const ask = (to: string, path: string, o: { as?: Client; method?: string; headers?: Record<string, string | string[]>; body?: Buffer | Readable; nav?: boolean } = {}) => new Promise<Answer>((ok, no) => {
    const jar = o.as && (jars.get(o.as) ?? jars.set(o.as, new Map()).get(o.as)!)
    const app = o.as && to === `localhost:${port}` ? [...o.as.jar].filter(([k]) => k.startsWith(to + '|')).map(([k, v]) => k.split('|')[1] + '=' + v) : []
    const cookie = [...app, ...[...jar ?? []].filter(([k]) => k.startsWith(to + '|')).map(([k, v]) => k.split('|')[1] + '=' + v)].join('; ')
    const q = request({ host: '127.0.0.1', port, path, method: o.method ?? 'GET', headers: { host: to, ...(cookie ? { cookie } : {}), ...(o.nav ? { accept: 'text/html', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' } : {}), ...o.headers } }, (r) => {
      for (const c of r.headers['set-cookie'] ?? []) { const kv = c.split(';')[0]!, n = kv.indexOf('='); jar?.set(to + '|' + kv.slice(0, n), kv.slice(n + 1)) }
      let text = ''; r.setEncoding('utf8'); r.on('data', (d) => { text += d }); r.on('error', no); r.on('end', () => ok({ status: r.statusCode!, headers: r.headers, text }))
    })
    q.on('error', no); if (o.body instanceof Readable) o.body.pipe(q); else q.end(o.body)
  })
  const at = (l: string | undefined) => { const u = new URL(l!); return [u.host, u.pathname + u.search] as const }
  /** As a browser opens it, with all the redirects. */
  const visit = async (to: string, path: string, as: Client) => {
    let a = await ask(to, path, { as, nav: true })
    for (let i = 0; i < 6 && a.status === 302; i++) a = await ask(...at(a.headers.location), { as, nav: true })
    return a
  }
  /** The link that works once, not used yet. */
  const link = async (to: string, as: Client) => { const a = await ask(to, '/', { as, nav: true }), b = await ask(...at(a.headers.location), { as, nav: true }); expect(b.status).toBe(302); return at(b.headers.location) }
  const fresh = async (user: string) => new Client(w.origin).login(user)
  const session = async (owner: string, m = machine) => {
    const t = (await w.hub.db.one(`insert into threads(owner,title) select id,'Secret title' from users where subject=$1 returning id`, [owner]))!.id as string
    const s = await w.hub.db.one(`insert into segments(thread_id,machine_id,checkout_id,path,adapter,profile_id,profile_label) values ($1,$2,$3,'/home/agent','claude','personal','Personal') returning id`, [t, m, 'box:' + t])
    await w.hub.db.rows('update threads set segment_id=$2 where id=$1', [t, s!.id]); await w.hub.db.rows('insert into thread_machines values ($1,$2)', [t, m])
    return t
  }
  const box = async (t: string) => {
    made.push(nameOf(t))
    const r = await podman(['run', '-d', '--init', '--userns', 'keep-id', '--cap-drop', 'ALL', '--name', nameOf(t), '--label', `${OWNER}=${w.machines.snotrock!.env.SESSIONS_DATA_DIR}`, '-v', `${realpathSync(join(import.meta.dirname, '../node_modules/ws'))}:/ws:ro`, IMAGE, 'node', '-e', APP])
    expect(r.code, r.out).toBe(0)
  }
  /** The programs for previews that run in the box. */
  const helpers = async (t = thread) => (await podman(['exec', nameOf(t), 'sh', '-c', 'for p in /proc/[0-9]*; do tr "\\0\\n" "  " < $p/cmdline; echo; done'])).out.split('\n').filter((l) => /^node -e\s+const net = /.test(l)).length
  const socket = (to: string, as: Client, headers: Record<string, string> = {}) => {
    const cookie = [...jars.get(as) ?? []].filter(([k]) => k.startsWith(to + '|')).map(([k, v]) => k.split('|')[1] + '=' + v).join('; '), got: string[] = []; let status = 0, closed = false
    const ws = new WebSocket(`ws://127.0.0.1:${port}/hot`, { headers: { host: to, origin: 'http://' + to, cookie, ...headers } })
    ws.on('message', (d) => got.push(d.toString())); ws.on('unexpected-response', (_q, r) => { status = r.statusCode! }); ws.on('error', () => {}); ws.on('close', () => { closed = true })
    return { ws, got, get status() { return status }, get closed() { return closed } }
  }

  beforeAll(async () => {
    w = await world({ machines: ['snotrock'], hub: { PREVIEW_HOST: HOST } }); port = Number(new URL(w.origin).port); machine = w.machines.snotrock!.id
    alex = await fresh('alex')
    thread = await session('derek'); other = await session('derek'); bare = await session('derek')
    await box(thread); await box(other)
    await until('the program in the box', async () => (await podman(['exec', nameOf(thread), 'node', '-e', 'require("net").connect(3000,"127.0.0.1").on("connect",()=>process.exit(0)).on("error",()=>process.exit(1))'])).code === 0)
    expect((await visit(host(), '/', w.admin)).status).toBe(200)
  }, 240_000)
  afterAll(async () => { for (const n of made) await podman(['rm', '-f', '-t', '0', n]); await w?.close() }, 60_000)

  test('the address is one short label, without anything private', () => {
    const a = w.hub.svc.previews.address(thread)!
    expect(a).toMatch(/^http:\/\/\{port\}-[a-z]+-[a-z]+-[0-9a-f]{12}\.preview\.localhost:\d+$/); expect(a).toBe(w.hub.svc.previews.address(thread))
    expect(a).not.toBe(w.hub.svc.previews.address(other)); expect(host(thread, 65535).split('.')[0]!.length).toBeLessThan(63)
  })
  test('a page is opened through the app, and the program sees only localhost', async () => {
    const c = await fresh('derek'), a = await visit(host(), '/deep/page?x=1&y=%2F', c)
    expect(a.status).toBe(200); expect(a.headers['referrer-policy']).toBe('same-origin'); expect(a.headers['x-robots-tag']).toContain('noindex')
    const r = await ask(host(), '/deep?q', { as: c, method: 'PUT', body: Buffer.from('x'), headers: { origin: 'http://' + host(), referer: `http://${host()}/deep`, 'x-forwarded-for': '1.2.3.4', 'x-forwarded-host': 'evil', connection: 'keep-alive, x-hop', 'x-hop': '1', cookie: [...jars.get(c)!].map(([k, v]) => k.split('|')[1] + '=' + v).join('; ') + '; mine=yes; sessions=app' } })
    const s = JSON.parse(r.text.match(/<pre id=h>(.*)<\/pre>/)![1]!)
    expect(s).toMatchObject({ method: 'PUT', url: '/deep?q', headers: { host: 'localhost:3000', origin: 'http://localhost:3000', referer: 'http://localhost:3000/deep', cookie: 'mine=yes', 'x-forwarded-host': host(), 'x-forwarded-proto': 'http' } })
    expect(s.headers['x-hop']).toBeUndefined(); expect(s.headers['x-forwarded-for']).toBeUndefined()
    expect(a.text).toContain('/deep/page?x=1&y=%2F')
  })
  test('what the program sets cannot reach beyond its own address', async () => {
    const a = await ask(host(), '/evil', { as: await opened() })
    expect(a.headers['set-cookie']).toEqual(['a=1; Path=/', 'b=2; HttpOnly'])
    expect(a.headers['clear-site-data']).toBeUndefined(); expect(a.headers['strict-transport-security']).toBeUndefined(); expect(a.headers['referrer-policy']).toBe('same-origin')
  })
  const opened = async (t = thread) => { const c = await fresh('derek'); expect((await visit(host(t), '/', c)).status).toBe(200); return c }
  test('redirects to localhost lead to the preview', async () => {
    const go = async (to: string) => (await ask(host(), '/go?to=' + encodeURIComponent(to), { as: w.admin })).headers.location
    expect(await go('http://localhost:3000/a?b#c')).toBe(`http://${host()}/a?b#c`); expect(await go('http://127.0.0.1:8123')).toBe(`http://${host(thread, 8123)}`)
    expect(await go('/a')).toBe('/a'); expect(await go('https://example.com/')).toBe('https://example.com/'); expect(await go('http://localhost.example.com:3000/')).toBe('http://localhost.example.com:3000/')
  })
  test('big downloads and uploads pass whole, without being held in memory', async () => {
    const before = process.memoryUsage().rss; let peak = 0; const t = setInterval(() => { peak = Math.max(peak, process.memoryUsage().rss) }, 50)
    const n = await new Promise<number>((ok, no) => request({ host: '127.0.0.1', port, path: '/big?mb=200', headers: { host: host(), cookie: cookies() } }, (r) => { let n = 0; r.on('data', (d) => { n += d.length }); r.on('end', () => ok(n)); r.on('error', no) }).on('error', no).end())
    expect(n).toBe(200e6)
    const part = Buffer.alloc(1e6, 'abcdefg'), h = createHash('sha256'); function* parts() { for (let i = 0; i < 60; i++) { h.update(part); yield part } }
    const up = JSON.parse((await ask(host(), '/up', { as: w.admin, method: 'POST', body: Readable.from(parts(), { objectMode: false, highWaterMark: 65536 }) })).text)
    clearInterval(t); expect(up).toEqual({ n: 60e6, sha: h.digest('hex') }); expect(peak - before).toBeLessThan(180e6)
  }, 120_000)
  const cookies = (as: Client = w.admin, to = host()) => [...jars.get(as)!].filter(([k]) => k.startsWith(to + '|')).map(([k, v]) => k.split('|')[1] + '=' + v).join('; ')
  test('a slow reader holds up the program, and nobody else', async () => {
    const r = await new Promise<IncomingMessage>((ok) => request({ host: '127.0.0.1', port, path: '/big?mb=100', headers: { host: host(), cookie: cookies() } }, ok).end())
    await sleep(1000); const mem = process.memoryUsage().rss; await sleep(1000); expect(process.memoryUsage().rss - mem).toBeLessThan(40e6)
    expect((await ask(host(), '/counts', { as: w.admin })).status).toBe(200)
    let n = 0; r.on('data', (d) => { n += d.length }); await new Promise((ok) => r.on('end', ok)); expect(n).toBe(100e6)
  }, 120_000)
  test('events arrive as they happen, and end in the box when the browser leaves', async () => {
    const r = await new Promise<IncomingMessage>((ok) => request({ host: '127.0.0.1', port, path: '/sse', headers: { host: host(), cookie: cookies(), accept: 'text/event-stream' } }, ok).end())
    let t = ''; r.on('data', (d) => { t += d }); r.on('error', () => {}); await until('events', () => t.includes('data: 3')); expect(t).toMatch(/^data: 0\n\ndata: 1\n\n/); r.destroy()
    await until('the stream ended in the box', async () => JSON.parse((await ask(host(), '/counts', { as: w.admin })).text).streams === 0)
  })
  test('WebSockets, for hot reload', async () => {
    const s = socket(host(), w.admin); await until('the first message', () => s.got.length); expect(s.got[0]).toBe('host localhost:3000 origin http://localhost:3000')
    s.ws.send('ping'); await until('the echo', () => s.got.includes('ping')); const long = 'y'.repeat(3_000_000); s.ws.send(long); await until('a long one', () => s.got.includes(long)); s.ws.close(); await until('closed', () => s.closed)
    const foreign = socket(host(), w.admin, { origin: 'https://evil.example' }); await until('refused', () => foreign.status === 403)
    const app = socket(host(), w.admin, { origin: w.origin }); await until('refused', () => app.status === 403)
    const sibling = socket(host(), w.admin, { origin: 'http://' + host(other) }); await until('refused', () => sibling.status === 403)
    const nobody = socket(host(), alex); await until('refused', () => nobody.status === 401)
  })
  test('connections are used again, and many at once share one program in the box', async () => {
    const count = async () => JSON.parse((await ask(host(), '/counts', { as: w.admin })).text).socks, a = await count()
    for (let i = 0; i < 10; i++) await ask(host(), '/', { as: w.admin })
    expect(await count() - a).toBeLessThan(3)
    const all = await Promise.all(Array.from({ length: 150 }, (_, i) => ask(host(), '/n' + i, { as: w.admin }))); expect(all.every((r, i) => r.status === 200 && r.text.includes(`"/n${i}"`))).toBe(true)
    expect(await count() - a).toBeLessThan(40); expect(await helpers()).toBe(1)
  })
  test('IPv6, nothing on the port, no box, and an answer that is cut off', async () => {
    expect((await visit(host(thread, 3001), '/', w.admin)).text).toBe('six')
    const none = await visit(host(thread, 4444), '/', w.admin); expect(none.status).toBe(502); expect(none.text).toContain('Nothing listens on this port')
    const stopped = await visit(host(bare), '/', w.admin); expect(stopped.status).toBe(502); expect(stopped.text).toContain('is not running')
    await expect(ask(host(), '/cut', { as: w.admin })).rejects.toThrow()
  })

  test('without a cookie only a navigation leads to the app', async () => {
    const c = await fresh('derek'), nav = await ask(host(), '/x', { as: c, nav: true }); expect(nav.status).toBe(302); expect(nav.headers.location).toMatch(new RegExp(`^${w.origin}/auth/preview\\?`))
    expect((await ask(host(), '/x', { as: c })).status).toBe(401); expect((await ask(host(), '/x', { as: c, method: 'POST', headers: { accept: 'text/html' } })).status).toBe(401)
  })
  test('another user and a signed-out one get nothing', async () => {
    await w.admin.ok('POST', `/api/machines/${machine}/access`, { group: 'devs', allow: true }) // the machine alone is not enough
    const a = await visit(host(), '/', alex); expect(a.status).toBe(404); expect(a.text).not.toContain('In the box'); expect((await visit(host(), '/', new Client(w.origin))).status).toBe(401)
    expect((await ask(host(), '/', { headers: { cookie: cookies().replace(/jibjarb-preview=.{20}/, 'jibjarb-preview=AAAAAAAAAAAAAAAAAAAA') } })).status).toBe(401)
  })
  test('a link works once, in the browser that asked, and for one host', async () => {
    const c = await fresh('derek'), [h, p] = await link(host(), c)
    expect((await ask(h, p, { as: w.admin, nav: true })).status).toBe(403) // another browser, even of the same person, and now it is used up
    expect((await ask(h, p, { as: c, nav: true })).status).toBe(403)
    const [h2, p2] = await link(host(), c); expect((await ask(h2, p2, { as: c, nav: true })).status).toBe(302); expect((await ask(h2, p2, { as: c, nav: true })).status).toBe(403)
    const d = await fresh('derek'), [h3, p3] = await link(host(), d), state = cookies(d); expect((await ask(host(other), p3, { headers: { cookie: state }, nav: true })).status).toBe(403); expect((await ask(h3, p3, { as: d, nav: true })).status).toBe(403)
    const k = cookies(c); expect((await ask(host(), '/', { headers: { cookie: k } })).status).toBe(200)
    for (const to of [host(other), host(thread, 3001)]) expect((await ask(to, '/', { headers: { cookie: k } })).status).toBe(401)
  })
  test('the app sends only to previews of this hub', async () => {
    const s = 'a'.repeat(64), go = (to: string) => ask(`localhost:${port}`, `/auth/preview?state=${s}&to=${encodeURIComponent(to)}`, { as: w.admin, nav: true })
    for (const to of ['https://evil.example/', `http://evil.example/${host()}`, `http://${host()}.evil.example/`, `http://x@${host()}/`, `https://${host()}/`, `http://${host().replace(/:\d+/, ':1')}/`, '//evil.example', 'javascript:alert(1)', w.origin, `http://${HOST}:${port}/`, '']) expect([to, (await go(to)).status]).toEqual([to, 400])
    const near = host().replace(/-[a-z]+-/, '-zzz-'); expect((await go(`http://${near}/`)).status).toBe(404)
    expect((await go(`http://${host()}//evil.example`)).headers.location).toMatch(new RegExp(`^http://${host()}/`))
  })
  test('the app and its API are not at the address of a preview, and the other way around', async () => {
    const appCookie = [...w.admin.jar].filter(([k]) => k.startsWith('localhost')).map(([k, v]) => k.split('|')[1] + '=' + v).join('; ')
    for (const p of ['/api/state', '/healthz', '/auth/login', '/download/install.sh', '/']) { const r = await ask(host(), p, { headers: { cookie: appCookie } }); expect([p, r.status]).toEqual([p, 401]) }
    expect((await ask(host(), '/api/state', { as: w.admin })).text).toContain('In the box')
    for (const h of [`${HOST}:${port}`, HOST, `x.${HOST}:${port}`, host() + '.', host().replace(/:\d+/, ''), host().replace(':', '.:'), `0${host()}`, `99999-${host().split('-').slice(1).join('-')}`, `x.${host()}`]) for (const p of ['/api/state', '/healthz']) { const r = await ask(h, p, { as: w.admin, headers: { cookie: appCookie + '; ' + cookies() } }); expect([h, r.status]).toEqual([h, 404]) }
    expect((await ask(host().toUpperCase(), '/', { headers: { cookie: cookies() } })).text).toContain('In the box')
    // A forged header of a proxy changes nothing, nor does a full address in the request.
    expect((await ask(`localhost:${port}`, '/healthz', { headers: { 'x-forwarded-host': host(), cookie: cookies() } })).text).toBe('ok')
    expect((await ask(host(), `http://localhost:${port}/healthz`, { as: w.admin })).status).toBe(400)
    const raw = await new Promise<string>((ok) => { const s = connect(port, '127.0.0.1'); let t = ''; s.on('data', (d) => { t += d }); s.on('close', () => ok(t)); s.write(`GET /healthz HTTP/1.1\r\nHost: localhost:${port}\r\nHost: ${host()}\r\nConnection: close\r\n\r\n`) }); expect(raw).toMatch(/^HTTP\/1.1 4/)
    const live = new WebSocket(`ws://127.0.0.1:${port}/api/live`, { headers: { host: host(), origin: w.origin, cookie: appCookie } }); let code = 0; live.on('unexpected-response', (_q, r) => { code = r.statusCode! }); live.on('error', () => {}); await until('refused', () => code === 401)
  })
  test('a page of another preview cannot use this one', async () => {
    const c = cookies(); for (const o of ['http://' + host(other), w.origin, 'null']) expect([o, (await ask(host(), '/', { method: 'POST', headers: { cookie: c, origin: o } })).status]).toEqual([o, 403])
    expect((await ask(host(), '/', { headers: { cookie: c, 'sec-fetch-site': 'same-site', 'sec-fetch-mode': 'no-cors' } })).status).toBe(403)
    expect((await ask(host(), '/', { method: 'POST', headers: { cookie: c, origin: 'http://' + host(thread, 3001) } })).status).toBe(200)
  })
  test('Caddy gets certificates only for sessions that exist', async () => {
    const known = async (d: string) => (await ask(`sessions-hub:8080`, '/auth/preview/known?domain=' + d)).status, name = host().replace(/:\d+/, '')
    expect(await known(name)).toBe(200); expect(await known(name.replace('3000', '0'))).toBe(404); expect(await known('3000-calm-otter-000000000000.' + HOST)).toBe(404); expect(await known(HOST)).toBe(404); expect(await known('localhost')).toBe(404); expect(await known('')).toBe(404)
  })
  test('with https the cookies are bound to their host by the browser too', async () => {
    const cfg = { ...w.cfg, PUBLIC_URL: 'https://agents.example.com', origin: 'https://agents.example.com', secure: true, PREVIEW_HOST: 'preview.example.com' }, p = new Previews(cfg, w.hub.db, () => w.hub.svc.links), s = createServer((q, r) => { if (!p.request(q, r)) r.end('app') }), own = w.hub.svc.previews
    w.hub.svc.previews = p // what the machine answers goes there
    await new Promise<void>((ok) => s.listen(0, '127.0.0.1', ok))
    const h = new URL(p.address(thread)!.replace('{port}', '3000')).host, get = (path: string, cookie = '') => new Promise<IncomingMessage>((ok) => request({ host: '127.0.0.1', port: (s.address() as AddressInfo).port, path, headers: { host: h, cookie, 'sec-fetch-mode': 'navigate' } }, (r) => { r.resume(); ok(r) }).end())
    try {
      expect(p.address(thread)).toMatch(/^https:\/\/\{port\}-[a-z0-9-]+\.preview\.example\.com$/)
      const a = await get('/x'), first = a.headers['set-cookie']![0]!; expect(first).toMatch(/^__Host-jibjarb-preview-try=[\w-]+; Path=\/; HttpOnly; SameSite=Lax; Secure; Max-Age=600$/)
      const q = new URL(a.headers.location!).searchParams, user = { session: (await w.hub.db.one(`select id_hash from web_sessions s join users u on u.id=s.user_id where u.subject='derek' and s.expires_at > now() limit 1`))!.id_hash }
      let to = ''; await p.open({ req: { query: (k: string) => q.get(k) }, redirect: (l: string) => { to = l } } as any, user as any)
      const b = await get(new URL(to).pathname + new URL(to).search, first.split(';')[0]), c = b.headers['set-cookie']![0]!
      expect(c).toMatch(/^__Host-jibjarb-preview=[^;]+; Path=\/; HttpOnly; SameSite=Lax; Secure$/); expect(b.headers.location).toBe(`https://${h}/x`); expect((await get('/x', c.split(';')[0])).statusCode).toBe(200)
    } finally { w.hub.svc.previews = own; s.closeAllConnections(); s.close() }
  })
  test('signing out and losing the machine end access, also of what is open', async () => {
    const c = await opened(), s = socket(host(), c); await until('open', () => s.got.length)
    await c.ok('POST', '/auth/logout'); await until('closed', () => s.closed, 6000); expect((await ask(host(), '/', { as: c })).status).toBe(401)
    const mine = await session('alex'); await box(mine)
    await until('the program in the box', async () => (await visit(host(mine), '/', alex)).status === 200)
    const r = await new Promise<IncomingMessage>((ok) => request({ host: '127.0.0.1', port, path: '/sse', headers: { host: host(mine), cookie: cookies(alex, host(mine)) } }, ok).end()); let ended = false; r.on('error', () => {}); r.on('close', () => { ended = true }); r.resume()
    await w.admin.ok('POST', `/api/machines/${machine}/access`, { group: 'devs', allow: false }); await until('closed', () => ended, 6000)
    expect((await ask(host(mine), '/', { as: alex })).status).toBe(401)
  }, 120_000)
  test('a real browser opens it, with its own rules for cookies and hosts', async () => {
    const { chromium } = await import('playwright'); if (!existsSync(chromium.executablePath())) return
    const b = await chromium.launch(), page = await b.newPage()
    try {
      await page.goto(w.origin + '/auth/login'); await page.getByText('Derek McTavish').click(); await page.waitForURL(w.origin + '/**')
      await page.goto(`http://${host()}/from/here`); expect(await page.title()).toBe('In the box'); expect(page.url()).toBe(`http://${host()}/from/here`)
      expect(await page.evaluate(`new Promise((ok) => { const s = new WebSocket('ws://' + location.host + '/'); s.onmessage = (e) => ok(e.data); s.onerror = () => ok('error') })`)).toContain('host localhost:3000')
      expect(await page.evaluate(`fetch('/post', { method: 'POST', body: 'x' }).then((r) => r.status)`)).toBe(200); expect(await page.evaluate('document.cookie')).toBe('')
      expect(await page.evaluate(`fetch('${w.origin}/api/state', { credentials: 'include' }).then(() => 'read', () => 'blocked')`)).toBe('blocked')
    } finally { await b.close() }
  }, 120_000)
  test('a stopped box and a lost machine end connections and leave nothing in the box', async () => {
    const s = socket(host(other), await opened(other)); await until('open', () => s.got.length)
    await podman(['stop', '-t', '1', nameOf(other)]); await until('closed', () => s.closed)
    await until('told', async () => { const a = await visit(host(other), '/', w.admin); expect(a.status).toBe(502); return a.text.includes('is not running') }) // the old connection may take a moment to end
    const t = socket(host(), w.admin); await until('open', () => t.got.length); expect(await helpers()).toBe(1)
    await w.restartHub(); await until('closed', () => t.closed); await until('nothing left in the box', async () => await helpers() === 0)
    await until('works again', async () => (await ask(host(), '/', { as: w.admin })).status === 200, 20_000); expect(await helpers()).toBe(1)
    w.machines.snotrock!.proc!.kill('SIGKILL'); await until('nothing left in the box', async () => await helpers() === 0)
    const off = await until('offline', async () => { const r = await visit(host(), '/', w.admin); return r.status === 503 ? r : undefined }); expect(off!.text).toContain('offline')
  }, 180_000)
})
