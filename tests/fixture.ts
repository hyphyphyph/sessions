import EmbeddedPostgres from 'embedded-postgres'
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, connect, type AddressInfo, type Socket } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import WebSocket from 'ws'
import type { ThreadEvent, ToBrowser } from '../packages/protocol/index.ts'
import { loadConfig } from '../packages/hub/config.ts'
import { startHub } from '../packages/hub/server.ts'
import { startIdp, type Account } from './idp.ts'

/** Below the range the system takes ports from by itself, so that nothing else gets it before it is used. Each test process has a range of its own, and gives none out twice. */
const given = new Set<number>(), FIRST = 10_000 + Number(process.env.VITEST_POOL_ID ?? 0) % 8 * 2750
export const freePort = () => new Promise<number>((r) => { const go = () => { const p = FIRST + Math.floor(Math.random() * 2750), s = createServer(); if (given.has(p)) return go(); given.add(p); s.on('error', go); s.listen(p, '127.0.0.1', () => s.close(() => r(p))) }; go() })
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
/** The servers that run the tests for each push are several times slower at times. */
export const SLOW = process.env.CI ? 3 : 1
export async function until<T>(what: string, f: () => Promise<T> | T, ms = 12_000 * SLOW): Promise<NonNullable<T>> {
  const end = Date.now() + ms; let last: unknown
  while (Date.now() < end) { try { const v = await f(); if (v) return v as NonNullable<T> } catch (e) { last = e } await sleep(40) }
  throw new Error(`Timed out: ${what}${last ? ` (${last})` : ''}`)
}
export const git = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...a], { cwd, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim()
export function makeRepo(dir: string) {
  mkdirSync(join(dir, 'src'), { recursive: true }); git(dir, 'init', '-q', '-b', 'main')
  writeFileSync(join(dir, 'src/channel.c'), 'void channel_close(channel *ch) {\n    channel_destroy(ch);\n}\n'); writeFileSync(join(dir, 'README.md'), '# Outboard\n'); writeFileSync(join(dir, '.gitignore'), 'build/\n')
  git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'Initial ' + randomUUID())
}

/** TCP proxy between daemon and hub that can cut the line around a specific frame. */
export async function faultProxy(target: number) {
  let mode: '' | 'drop-before' | 'cut-after' = '', needle = '', hits = 0, down = false; const socks = new Set<Socket>()
  const s = createServer((a) => {
    if (down) return a.destroy()
    const b = connect(target, '127.0.0.1'); socks.add(a); socks.add(b)
    const end = () => { a.destroy(); b.destroy(); socks.delete(a); socks.delete(b) }
    a.on('error', end); b.on('error', end); a.on('close', end); b.on('close', end)
    a.pipe(b)
    b.on('data', (d) => {
      if (mode && d.includes(needle)) { const m = mode; mode = ''; hits++; if (m === 'cut-after') a.write(d, () => setTimeout(end, 60)); else end(); return }
      a.write(d)
    })
  })
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r))
  return { port: (s.address() as AddressInfo).port, arm: (m: 'drop-before' | 'cut-after', text: string) => { mode = m; needle = text }, get hits() { return hits }, down(v: boolean) { down = v; if (v) socks.forEach((x) => x.destroy()) }, close() { socks.forEach((x) => x.destroy()); s.close() } }
}

export class Client {
  jar = new Map<string, string>(); csrf = ''; live = new Set<WebSocket>()
  constructor(public origin: string) {}
  private cookies(url: string) { const h = new URL(url).host; return [...this.jar].filter(([k]) => k.startsWith(h + '|')).map(([k, v]) => k.split('|')[1] + '=' + v).join('; ') }
  async follow(url: string, user: string): Promise<string> {
    for (let i = 0; i < 12; i++) {
      const r = await fetch(url, { redirect: 'manual', headers: { cookie: this.cookies(url) } })
      for (const c of r.headers.getSetCookie()) { const [kv] = c.split(';'), n = kv!.indexOf('='); this.jar.set(new URL(url).host + '|' + kv!.slice(0, n), kv!.slice(n + 1)) }
      const l = r.headers.get('location')
      if (!l) return url
      url = new URL(l, url).href
      if (/\/pick\/[^/?]+$/.test(url)) url += '?user=' + user
    }
    throw new Error('redirect loop')
  }
  async login(user: string) { await this.follow(this.origin + '/auth/login', user); this.csrf = (await this.ok('GET', '/api/state')).me.csrf; return this }
  async req(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
    const r = await fetch(this.origin + path, { method, headers: { cookie: this.cookies(this.origin), origin: this.origin, 'x-csrf-token': this.csrf, 'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) })
    const t = await r.text(); let j: any = t; try { j = JSON.parse(t) } catch { /* text body */ }
    return { status: r.status, body: j }
  }
  async ok(method: string, path: string, body?: unknown) { const r = await this.req(method, path, body); if (r.status >= 300) throw new Error(`${method} ${path}: ${r.status} ${JSON.stringify(r.body)}`); return r.body }
  state() { return this.ok('GET', '/api/state') }
  thread(id: string) { return this.state().then((s) => s.threads.find((t: any) => t.id === id)) }
  events(id: string): Promise<ThreadEvent[]> { return this.ok('GET', `/api/threads/${id}/events`).then((r) => r.events) }
  async text(id: string) { return (await this.events(id)).map((e) => e.body.type === 'text' ? e.body.delta : '').join('') }
  start(target: object, text: string, actionId = 'a-' + randomUUID()) { return this.ok('POST', '/api/threads', { target, text, actionId }).then((r) => r.id as string) }
  say(id: string, text: string, actionId = 'a-' + randomUUID()) { return this.req('POST', `/api/threads/${id}/messages`, { text, actionId }) }
  idle(id: string) { return until('thread idle', async () => { const t = await this.thread(id); return t && !t.run && t.lastStatus }) }
  ask(id: string, nth = 1) { return until('approval request', async () => { const e = await this.events(id); const a = e.filter((x) => x.body.type === 'approval_requested'); return a.length >= nth && (a[nth - 1]!.body as any) }).catch(async (e) => { throw new Error(`${e.message}. Instead: ${JSON.stringify([(await this.thread(id))?.run, ...(await this.events(id)).map((x) => x.body)]).slice(0, 3000)}`) }) }
  socket(headers: Record<string, string> = {}) {
    const ws = new WebSocket(this.origin.replace('http', 'ws') + '/api/live', { headers: { cookie: this.cookies(this.origin), origin: this.origin, ...headers } }), msgs: ToBrowser[] = []
    this.live.add(ws); let code = 0, refused = 0
    ws.on('message', (m) => msgs.push(JSON.parse(m.toString()))); ws.on('close', (c) => { code = c }); ws.on('unexpected-response', (_r, s) => { refused = s.statusCode ?? 0 }); ws.on('error', () => {})
    return { ws, msgs, get code() { return code }, get refused() { return refused }, open: () => until('socket open', () => ws.readyState === 1), sub: (threadId: string, after = 0) => ws.send(JSON.stringify({ t: 'subscribe', threadId, after })), events: () => msgs.flatMap((m) => m.t === 'events' ? m.events : []) }
  }
}

export async function world(opts: { machines?: string[]; approvalTtl?: number; hub?: Record<string, string>; proxy?: boolean; idp?: Record<string, string>; /** The folder of an older, built version, which is used until `upgradeHub` and `upgrade`. */ old?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'sessions-test-')), [pgPort, hubPort, idpPort] = [await freePort(), await freePort(), await freePort()]
  const pg = new EmbeddedPostgres({ databaseDir: join(dir, 'pg'), user: 'postgres', password: 'test', port: pgPort, persistent: false, onLog() {}, onError() {}, postgresFlags: ['-c', 'fsync=off', '-c', 'listen_addresses=127.0.0.1'] })
  await pg.initialise(); await pg.start(); await pg.createDatabase('sessions')
  const origin = `http://localhost:${hubPort}`
  const accounts: Record<string, Account> = { derek: { name: 'Derek McTavish', email: 'derek@example.invalid', groups: [] }, alex: { name: 'Alex Rowan', email: 'alex@example.invalid', groups: ['devs'] }, sam: { name: 'Sam Ito', email: 'sam@example.invalid', groups: [] } }
  const idp = opts.idp ? undefined : await startIdp(idpPort, origin, accounts)
  const cfg = loadConfig({ DATABASE_URL: `postgres://postgres:test@127.0.0.1:${pgPort}/sessions`, PUBLIC_URL: origin, PORT: String(hubPort), HOST: '127.0.0.1', SESSION_SECRET: 'test-secret-test-secret-test-secret-0', OIDC_ISSUER: `http://localhost:${idpPort}`, OIDC_CLIENT_ID: 'sessions', OIDC_CLIENT_SECRET: 'local-test-secret-not-for-production', OIDC_ALLOW_HTTP: '1', INITIAL_ADMIN_SUBJECT: 'derek', SWEEP_SECONDS: '1', WEB_DIR: join(import.meta.dirname, '../dist/web'), DOWNLOAD_DIR: join(import.meta.dirname, '../dist/download'), ADMIN_CONTACT: 'Derek (ext. 12)', ...opts.idp, ...opts.hub })
  const place = (root: string) => { cfg.WEB_DIR = join(root, 'dist/web'); cfg.DOWNLOAD_DIR = join(root, 'dist/download') }; let begin: typeof startHub = startHub
  if (opts.old) { begin = (await import(join(opts.old, 'packages/hub/server.ts'))).startHub; place(opts.old) }
  let hub = await begin(cfg)
  const proxy = opts.proxy ? await faultProxy(hubPort) : undefined, admin = new Client(origin)
  const machines: Record<string, { id: string; repo: string; env: NodeJS.ProcessEnv; proc?: ChildProcess; dir: string; log: string }> = {}
  let cli = join(opts.old ?? join(import.meta.dirname, '..'), 'dist/download/sessions.mjs')

  const seed = join(dir, 'seed'); makeRepo(seed)
  const w = {
    dir, origin, cfg, idp, proxy, machines, admin, accounts, get hub() { return hub },
    /** As typed into a shell on the machine. */
    shell(env: NodeJS.ProcessEnv, line: string) { return execFileSync('/bin/sh', ['-c', `jibjarb() { "${process.execPath}" "${cli}" "$@"; }; ${line}`], { env, stdio: ['ignore', 'pipe', 'pipe'] }).toString() },
    sessions(env: NodeJS.ProcessEnv, ...a: string[]) { return execFileSync(process.execPath, [cli, ...a], { env, stdio: ['ignore', 'pipe', 'pipe'] }).toString() },
    async addMachine(name: string, o: { seed?: string; approve?: (code: string, terminal: string) => Promise<void> } = {}) {
      const d = join(dir, name), repo = join(d, 'outboard')
      mkdirSync(d, { recursive: true }); git(d, 'clone', '-q', o.seed ?? seed, repo)
      const env = { PATH: process.env.PATH, HOME: d, USER: 'agent', LANG: 'C.UTF-8', SESSIONS_SIMULATE: '1', SESSIONS_CONFIG_DIR: join(d, 'config'), SESSIONS_DATA_DIR: join(d, 'data'), SESSIONS_APPROVAL_TTL_MS: String(opts.approvalTtl ?? 600_000), SESSIONS_ALONE_MS: '20000', SESSIONS_WATCH_MS: '1000', ANTHROPIC_API_KEY: 'sk-ant-should-never-reach-a-child-0000', CLAUDE_CONFIG_DIR: '/nonexistent/inherited' }
      const p = spawn(process.execPath, [cli, 'enroll', origin, '--name', name], { env, stdio: ['ignore', 'pipe', 'pipe'] })
      let out = ''; p.stdout.on('data', (x) => out += x); p.stderr.on('data', (x) => out += x)
      const code = (await until('enrollment code', () => out.match(/^\s+([A-Z2-9]{4} [A-Z2-9]{4})$/m)))[1]!
      const f = await admin.ok('POST', '/api/enrollments/lookup', { code })
      if (!out.includes(f.fingerprint)) throw new Error('fingerprint differs')
      if (o.approve) await o.approve(code, out); else await admin.ok('POST', '/api/enrollments/approve', { code, fingerprint: f.fingerprint })
      const id = (await until('machine listed', async () => (await admin.state()).machines.find((m: any) => m.name === name))).id as string
      await until('enrolled', () => out.includes('Enrolled'))
      for (const [pid, label, ad] of [['personal', 'Personal', 'claude'], ['work', 'Work', 'claude'], ['codex', 'Work', 'codex']]) w.sessions(env, 'profile', 'add', pid!, '--adapter', ad!, '--label', label!, '--simulated')
      w.sessions(env, 'project', 'add', repo, '--label', 'Outboard')
      if (proxy) { const f = join(d, 'config/config.json'), c = JSON.parse((await import('node:fs')).readFileSync(f, 'utf8')); c.hub = `http://localhost:${proxy.port}`; writeFileSync(f, JSON.stringify(c)) }
      machines[name] = { id, repo, env, dir: d, log: '' }
      await w.run(name)
      return { id, code, fingerprint: f.fingerprint as string }
    },
    async run(name: string) {
      const m = machines[name]!, p = m.proc = spawn(process.execPath, [cli, 'run'], { env: m.env, stdio: ['ignore', 'pipe', 'pipe'] })
      p.stdout!.on('data', (x) => m.log += x); p.stderr!.on('data', (x) => m.log += x)
      await until(name + ' ready', async () => (await admin.state()).machines.find((x: any) => x.id === m.id && x.online && x.inventory.profiles.every((q: any) => q.status !== 'checking')))
    },
    target(name: string, profileId = 'personal') { return admin.state().then((s) => { const m = s.machines.find((x: any) => x.id === machines[name]!.id); return { machineId: m.id, checkoutId: m.inventory.checkouts.find((c: any) => !c.worktree).id, profileId } }) },
    async restartHub(during?: () => Promise<void>) { await hub.close(); await during?.(); hub = await begin(cfg) },
    async upgradeHub() { await hub.close(); begin = startHub; place(join(import.meta.dirname, '..')); hub = await begin(cfg) },
    async upgrade(name: string) { cli = join(import.meta.dirname, '../dist/download/sessions.mjs'); const p = machines[name]!.proc!; p.kill('SIGTERM'); await until('daemon ended', () => p.exitCode !== null || p.signalCode !== null); await w.run(name) },
    async close() {
      for (const m of Object.values(machines)) m.proc?.kill('SIGINT') // also ends its turns, which SIGTERM does not
      await Promise.all(Object.values(machines).map((m) => m.proc && m.proc.exitCode === null && m.proc.signalCode === null ? Promise.race([new Promise((r) => m.proc!.once('exit', r)), sleep(6000).then(() => m.proc!.kill('SIGKILL'))]) : null))
      await hub.close(); idp?.close(); proxy?.close(); await pg.stop(); rmSync(dir, { recursive: true, force: true })
    },
  }
  if (!opts.idp) await admin.login('derek')
  for (const m of opts.machines ?? []) await w.addMachine(m)
  return w
}
export type World = Awaited<ReturnType<typeof world>>
export const home = homedir()
