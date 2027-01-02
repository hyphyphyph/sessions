import { createHash, sign } from 'node:crypto'
import { HTTPException } from 'hono/http-exception'
import type { Access, GitHubRepo, GitView } from '../protocol/index.ts'
import type { User } from './auth.ts'
import type { Config } from './config.ts'
import type { Db, Q } from './db.ts'
import { fail, seal, sha, token, unseal, within } from './util.ts'

/** One request to GitHub, and what the settings wait for it. */
const TIME = 10_000, LOOK = 5_000
/** How long a turn waits for all of it. Without an answer it starts with the SSH key alone. */
const PATIENCE = 25_000
/** How long what GitHub said about rights is believed, and how long before its end a token of a user is renewed. */
const KEEP = 60_000, EARLY = 5 * 60_000
/** Lists come in pages of 100. Nobody looks through more than this. */
const PAGES = 100, AT_ONCE = 5
const WRITE = { contents: 'write', pull_requests: 'write', workflows: 'write', metadata: 'read', actions: 'read', checks: 'read' }, READ = { contents: 'read', pull_requests: 'read', metadata: 'read', actions: 'read', checks: 'read' }
const DOWN = 'GitHub does not answer at the moment. Try again later.', NONE = 'GitHub is not connected.'
const REVOKED = 'GitHub does not accept the connection any more, for example because it was ended there. Connect GitHub again.', SEALED = 'The connection to GitHub can no longer be read, because SESSION_SECRET of the hub was changed. Connect GitHub again.'
const APP = 'GitHub does not accept the app of JibJarb any more. It was deleted or suspended there, or the clock of the hub is wrong. An administrator has to look at it.', APP_SEALED = 'The app at GitHub can no longer be used, because SESSION_SECRET of the hub was changed. An administrator has to remove it here and set it up again.'

/** Its text is for the user and says nothing secret. `code` is the status GitHub gave, 0 for none. */
export class GitHubError extends HTTPException { constructor(readonly code: number, message: string, status: 409 | 502 | 503 = 409, readonly reason = '') { super(status, { message }) } }
/** `owner/name` in lower case if this is an address of a repository at GitHub, in any spelling Git takes. */
export function repoOf(github: string, address: string): string | null {
  const own = new URL(github), a = address.trim(), u = a.match(/^(https|ssh):\/\/(?:[^@/]+@)?([^:/@]+)(?::(\d+))?\/(.*)$/i), s = u ? null : a.match(/^[^@:/]+@([^:/@]+):(.*)$/), host = (u?.[2] ?? s?.[1] ?? '').toLowerCase(), port = u?.[3]
  if (u?.[1]!.toLowerCase() === 'https' ? host !== own.hostname || (port ?? '443') !== (own.port || '443')
    // GitHub also takes SSH at this name, for networks that only let 443 through.
    : !(host === own.hostname && (port ?? '22') === '22') && !(own.hostname === 'github.com' && host === 'ssh.github.com' && port === '443')) return null
  const m = (u?.[4] ?? s?.[2] ?? '').replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '').match(/^([\w-]+)\/([\w.-]+)$/)
  return m && !['.', '..'].includes(m[2]!) ? `${m[1]}/${m[2]}`.toLowerCase() : null
}

type App = { client: string; id: string; slug: string; url: string; pem: string; secret: string }
/** `until` 0: it does not end. */
type Pair = { access: string; until: number; refresh: string | null }
type Installation = { id: number; account: string; suspended: boolean; permissions: Record<string, string> | null }
type Repo = GitHubRepo & { id: number }
const str = (v: unknown, max = 10_000) => typeof v === 'string' && v && v.length <= max ? v : null

/** JibJarb as a GitHub App. What somebody may use is always what GitHub says with their own token, never what the browser says. */
export class GitHub {
  private kept = new Map<string, { until: number; value: Promise<any> }>()
  private renewing = new Map<string, Promise<string>>()
  /** Who has to wait until when, because GitHub said so. */
  private quiet = new Map<string, number>()
  private held = 0; private line: (() => void)[] = []
  constructor(private cfg: Config, private db: Db) {}

  // ---------- requests ----------
  /** `what` is for the log, where addresses and answers do not belong: they can hold secrets. */
  private async call(what: string, who: string, url: string, o: { auth?: string; method?: string; body?: object } = {}): Promise<any> {
    const limited = (until: number) => { const n = Math.ceil((until - Date.now()) / 60_000); return new GitHubError(429, `GitHub takes no more requests for now. Try again in ${n === 1 ? 'a minute' : n + ' minutes'}.`, 503) }
    const wait = this.quiet.get(who); if (wait && wait > Date.now()) throw limited(wait)
    let r: Response, text: string
    try {
      r = await fetch(url, { method: o.method ?? 'GET', redirect: 'manual', signal: AbortSignal.timeout(TIME), headers: { accept: url.startsWith(this.cfg.GITHUB_API_URL + '/') ? 'application/vnd.github+json' : 'application/json', 'x-github-api-version': '2022-11-28', 'user-agent': 'JibJarb', ...(o.auth ? { authorization: o.auth } : {}), ...(o.body ? { 'content-type': 'application/json' } : {}) }, body: o.body && JSON.stringify(o.body) })
      text = await r.text()
    } catch (e: any) { console.error(`github: ${what}:`, e.cause?.code ?? e.name); throw new GitHubError(0, DOWN, 503) }
    let d: any = null; try { d = text ? JSON.parse(text) : {} } catch { /* a page that says it is down */ }
    if (!r.ok) console.error(`github: ${what}:`, r.status)
    const after = Number(r.headers.get('retry-after')), none = r.headers.get('x-ratelimit-remaining') === '0'
    if (r.status === 429 || (r.status === 403 && (after || none || /rate limit/i.test(d?.message ?? '')))) {
      const now = Date.now(), until = Math.min(now + 3_600_000, Math.max(now + 1000, after ? now + after * 1000 : none ? Number(r.headers.get('x-ratelimit-reset')) * 1000 || 0 : now + 60_000))
      for (const [k, v] of this.quiet) if (v < now) this.quiet.delete(k)
      this.quiet.set(who, until); throw limited(until)
    }
    if (r.status >= 500 || (r.ok && (!d || typeof d !== 'object'))) throw new GitHubError(r.status, DOWN, 503)
    if (!r.ok) throw new GitHubError(r.status, 'GitHub refused this request.', 502, str(d?.error, 60) ?? '')
    return d
  }
  /** Both ways to a token of a user: with the code of the web flow, and with the refresh token. */
  private async exchange(a: App, who: string, body: object): Promise<Pair> {
    const d = await this.call('user token', who, this.cfg.GITHUB_URL + '/login/oauth/access_token', { method: 'POST', body: { client_id: a.client, client_secret: a.secret, ...body } }).catch((e) => { if (e.code === 404) throw new GitHubError(404, APP); if (e.reason) return { error: e.reason }; throw e })
    const access = str(d.access_token); if (access) return { access, until: Number(d.expires_in) > 0 ? Date.now() + Number(d.expires_in) * 1000 : 0, refresh: str(d.refresh_token) }
    const why = /^[a-z_]{1,60}$/.test(d.error) ? d.error : 'no token'; console.error('github: user token:', why)
    if (why === 'bad_refresh_token' || why === 'bad_verification_code') throw new GitHubError(401, REVOKED)
    throw ['incorrect_client_credentials', 'application_suspended'].includes(why) ? new GitHubError(404, APP) : new GitHubError(0, DOWN, 503)
  }

  // ---------- the app ----------
  private async app(q?: Q): Promise<App | null> {
    const r = await this.db.one('select * from github_app', [], q); if (!r) return null
    try { return { client: r.client_id, id: r.app_id, slug: r.slug, url: r.url, ...JSON.parse(unseal(this.cfg.SESSION_SECRET, r.sealed)) } } catch { throw new GitHubError(0, APP_SEALED) }
  }
  private async mustApp(q?: Q) { return await this.app(q) ?? fail(409, 'GitHub is not set up. An administrator can do that in the Git settings.') }
  private jwt(a: App) {
    const now = Math.floor(Date.now() / 1000), part = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url')
    // In the past, and not the full ten minutes, because clocks differ.
    const text = `${part({ alg: 'RS256', typ: 'JWT' })}.${part({ iat: now - 60, exp: now + 540, iss: a.client })}`
    return `${text}.${sign('RSA-SHA256', Buffer.from(text), a.pem).toString('base64url')}`
  }
  /** What the page sends to GitHub, as a form with `manifest` as its only field. */
  async register(user: User, organization: string | null) {
    if (await this.db.one('select 1 from github_app')) return fail(409, 'JibJarb is already set up at GitHub. Remove it here first.')
    const at = this.cfg.origin, state = await this.send(user, 'app')
    return {
      url: `${this.cfg.GITHUB_URL}/${organization ? `organizations/${organization}/` : ''}settings/apps/new?state=${state}`,
      // Names of apps are unique at GitHub and have up to 34 characters. It can be changed there before it is made.
      manifest: JSON.stringify({ name: `JibJarb ${new URL(at).hostname}`.slice(0, 34), url: at, hook_attributes: { url: at, active: false }, redirect_url: at + '/auth/github/app', callback_urls: [at + '/auth/github/callback'], setup_url: at + '/auth/github/installed', setup_on_update: true, public: true, request_oauth_on_install: false, default_permissions: WRITE, default_events: [] }),
    }
  }
  /** Ends everybody's connection too, as their tokens belong to the app. At GitHub it has to be deleted by hand. */
  async forgetApp(user: string) {
    await this.db.tx(async (q) => { const a = await this.db.one('delete from github_app returning slug', [], q); await q.query('delete from github_users'); await q.query('delete from github_states'); if (a) await this.note(q, user, 'github.app_removed', a.slug, null) })
    this.kept.clear(); this.quiet.clear()
  }

  // ---------- there and back ----------
  /** Only the browser session that left can come back with it, once. */
  private async send(user: User, kind: 'app' | 'user', verifier: string | null = null) {
    const state = token(); await this.db.rows('delete from github_states where expires_at < now()')
    await this.db.rows(`insert into github_states(id,session,kind,verifier,expires_at) values ($1,$2,$3,$4, now() + interval '${kind === 'app' ? '1 hour' : '10 minutes'}')`, [sha(state), user.session, kind, verifier && seal(this.cfg.SESSION_SECRET, verifier)]); return state
  }
  /** Always an address of the settings. What went wrong is one of a few words, as anybody can make a link with a text in it. */
  private async back(what: string, user: User | undefined, kind: 'app' | 'user', q: Record<string, string | undefined>, f: (user: User, code: string, verifier: string | null) => Promise<void>) {
    const end = (e = '') => '/settings/git?' + (e ? 'error=' + e : 'done=' + (kind === 'app' ? 'app' : 'connected')); if (!user) return end('signin')
    const s = await this.db.one('delete from github_states where id=$1 and session=$2 and kind=$3 and expires_at > now() returning verifier', [sha(q.state ?? ''), user.session, kind]); if (!s) return end('expired')
    if (!q.code || q.code.length > 500) return end(q.error === 'access_denied' ? 'denied' : 'github')
    try { await f(user, q.code, s.verifier && unseal(this.cfg.SESSION_SECRET, s.verifier)); return end() } catch (e: any) {
      if (!(e instanceof HTTPException)) console.error(`github: ${what}:`, e.code ?? e.name)
      return end(e instanceof GitHubError && e.code === 401 ? 'expired' : e instanceof GitHubError && e.code !== 404 && e.status !== 409 ? 'github' : e instanceof HTTPException ? 'app' : 'github')
    }
  }
  registered(user: User | undefined, q: Record<string, string | undefined>) {
    return this.back('app', user, 'app', q, async (u, code) => {
      if (!u.isAdmin) return fail(403, 'Only administrators can do this.')
      const d = await this.call('app', 'app', `${this.cfg.GITHUB_API_URL}/app-manifests/${encodeURIComponent(code)}/conversions`, { method: 'POST' }).catch((e) => { throw e.code === 404 || e.code === 422 ? new GitHubError(401, REVOKED) : e })
      const pem = str(d.pem), secret = str(d.client_secret), client = str(d.client_id, 200), slug = str(d.slug, 200); if (!pem || !secret || !client || !slug || !d.id) throw new GitHubError(0, DOWN, 503)
      const page = str(d.html_url, 500)
      await this.db.tx(async (q) => {
        if (!(await this.db.one('insert into github_app(app_id,client_id,slug,url,sealed) values ($1,$2,$3,$4,$5) on conflict do nothing returning slug', [String(d.id), client, slug, page?.startsWith(this.cfg.GITHUB_URL + '/') ? page : `${this.cfg.GITHUB_URL}/apps/${encodeURIComponent(slug)}`, seal(this.cfg.SESSION_SECRET, JSON.stringify({ pem, secret }))], q))) return fail(409, 'JibJarb is already set up at GitHub.')
        await this.note(q, u.id, 'github.app_registered', slug, { app: String(d.id) })
      })
      this.kept.clear(); this.quiet.clear()
    })
  }
  /** The address at GitHub where the user agrees. */
  async start(user: User | undefined) {
    if (!user) return '/settings/git?error=signin'
    const a = await this.app().catch((e) => { if (e instanceof GitHubError) return null; throw e }); if (!a) return '/settings/git?error=app'
    const verifier = token(), q = new URLSearchParams({ client_id: a.client, redirect_uri: this.cfg.origin + '/auth/github/callback', state: await this.send(user, 'user', verifier), code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256', scope: 'offline_access' }) // the only scope there is for apps: tokens that end
    return `${this.cfg.GITHUB_URL}/login/oauth/authorize?${q}`
  }
  connected(user: User | undefined, q: Record<string, string | undefined>) {
    return this.back('connecting', user, 'user', q, async (u, code, verifier) => {
      const a = await this.mustApp(), pair = await this.exchange(a, 'user ' + u.id, { code, redirect_uri: this.cfg.origin + '/auth/github/callback', code_verifier: verifier }), me = await this.call('user', 'user ' + u.id, this.cfg.GITHUB_API_URL + '/user', { auth: 'Bearer ' + pair.access }), login = str(me.login, 200); if (!login || !me.id) throw new GitHubError(0, DOWN, 503)
      await this.db.tx(async (q) => {
        // Not if the app was removed or replaced meanwhile: these tokens belong to it.
        if (!(await this.db.one('select 1 from github_app where client_id=$1 for share', [a.client], q))) return fail(409, 'GitHub is not set up.')
        await q.query('insert into github_users(user_id,github_id,login,sealed) values ($1,$2,$3,$4) on conflict (user_id) do update set github_id=excluded.github_id, login=excluded.login, sealed=excluded.sealed, problem=null, updated_at=now()', [u.id, String(me.id), login, this.close(pair)])
        await this.note(q, u.id, 'github.connected', u.id, { login })
      })
      this.forget(u.id)
    })
  }
  /** After choosing repositories at GitHub. What the address says about it can be made up, so it is not read: it only means to ask again. */
  installed(user: User | undefined) { if (user) this.forget(user.id); return '/settings/git?' + (user ? 'done=installed' : 'error=signin') }
  /** Ends here at once, whatever GitHub says, and then there too if it answers. */
  async disconnect(user: string) {
    const r = await this.db.tx(async (q) => {
      const r = await this.db.one('delete from github_users where user_id=$1 returning github_id, login, sealed', [user], q); if (r) await this.note(q, user, 'github.disconnected', user, { login: r.login })
      // Ending the grant also ends the tokens of another person here who uses the same account there.
      return r && { ...r, shared: !!(await this.db.one('select 1 from github_users where github_id=$1', [r.github_id], q)) }
    })
    this.forget(user); if (!r) return
    try {
      const a = await this.mustApp(); let p = this.open(r.sealed); if (!this.good(p) && p.refresh) p = await this.exchange(a, 'user ' + user, { grant_type: 'refresh_token', refresh_token: p.refresh })
      await this.call('disconnecting', 'user ' + user, `${this.cfg.GITHUB_API_URL}/applications/${encodeURIComponent(a.client)}/${r.shared ? 'token' : 'grant'}`, { method: 'DELETE', auth: 'Basic ' + Buffer.from(`${a.client}:${a.secret}`).toString('base64'), body: { access_token: p.access } })
    } catch (e) { if (!(e instanceof HTTPException)) throw e }
  }

  // ---------- tokens of users ----------
  private close(p: Pair) { return seal(this.cfg.SESSION_SECRET, JSON.stringify(p)) }
  private open(sealed: string): Pair { try { return JSON.parse(unseal(this.cfg.SESSION_SECRET, sealed)) } catch { throw new GitHubError(0, SEALED) } }
  private good(p: Pair, refused?: string) { return p.access !== refused && (!p.until || p.until > Date.now() + EARLY) }
  /** `refused`: GitHub did not take this one, so another is needed whatever its time says. */
  private async token(user: string, refused?: string): Promise<string> {
    const r = await this.db.one('select sealed, problem from github_users where user_id=$1', [user]); if (!r) throw new GitHubError(0, NONE)
    if (r.problem) throw new GitHubError(401, r.problem)
    const p = this.open(r.sealed); if (this.good(p, refused)) return p.access
    let job = this.renewing.get(user); if (!job) { job = this.few(() => this.renew(user, refused)).finally(() => this.renewing.delete(user)); this.renewing.set(user, job) }
    const t = await job; return t === refused ? this.token(user, refused) : t
  }
  /** A refresh token works once and its use ends the old pair, so the row is locked until the new pair is stored: another hub process must not use it too. */
  private async renew(user: string, refused?: string): Promise<string> {
    const a = await this.mustApp(), r = await this.db.tx(async (q): Promise<{ access: string } | { problem: string }> => {
      const r = await this.db.one('select sealed, problem from github_users where user_id=$1 for update', [user], q); if (!r) return { problem: NONE }
      if (r.problem) return { problem: r.problem }
      const p = this.open(r.sealed); if (this.good(p, refused)) return { access: p.access }
      const next = p.refresh ? await this.exchange(a, 'user ' + user, { grant_type: 'refresh_token', refresh_token: p.refresh }).catch((e) => { if (e.code === 401) return null; throw e }) : null
      // Returned and not thrown, because that would undo it. Only connecting again helps now, so nothing is asked before that.
      if (!next) { await q.query('update github_users set problem=$2, updated_at=now() where user_id=$1', [user, REVOKED]); return { problem: REVOKED } }
      await q.query('update github_users set sealed=$2, updated_at=now() where user_id=$1', [user, this.close(next)]); return { access: next.access }
    })
    if ('problem' in r) throw new GitHubError(401, r.problem); return r.access
  }
  /** Each renewal holds a connection to the database while GitHub answers. Should that be slow, the rest of the hub still needs some. */
  private async few<T>(f: () => Promise<T>): Promise<T> {
    if (this.held >= 4) await new Promise<void>((ok) => this.line.push(ok)); else this.held++
    try { return await f() } finally { const next = this.line.shift(); if (next) next(); else this.held-- }
  }
  private async asUser(user: string, what: string, path: string): Promise<any> {
    const go = (t: string) => this.call(what, 'user ' + user, this.cfg.GITHUB_API_URL + path, { auth: 'Bearer ' + t }), t = await this.token(user)
    return go(t).catch(async (e) => { if (e.code !== 401) throw e; return go(await this.token(user, t)).catch((e) => { throw e.code === 401 ? new GitHubError(401, REVOKED) : e }) })
  }

  // ---------- what a user may use ----------
  private keep<T>(user: string, what: string, make: () => Promise<T>): Promise<T> {
    const k = `${user} ${what}`, now = Date.now(), had = this.kept.get(k); if (had && had.until > now) return had.value
    for (const [x, v] of this.kept) if (v.until <= now) this.kept.delete(x)
    const e = { until: now + KEEP, value: make() }; this.kept.set(k, e); e.value.catch(() => { if (this.kept.get(k) === e) this.kept.delete(k) }); return e.value
  }
  /** Asks GitHub again the next time. */
  private forget(user: string) { for (const k of this.kept.keys()) if (k.startsWith(user + ' ')) this.kept.delete(k) }
  private async pages(user: string, what: string, path: string, field: string): Promise<any[]> {
    const get = async (n: number) => { const d = await this.asUser(user, what, `${path}?per_page=100&page=${n}`); if (!Array.isArray(d[field])) throw new GitHubError(0, DOWN, 503); return d }
    const first = await get(1), all = [...first[field]], last = Math.min(PAGES, Math.ceil((Number(first.total_count) || 0) / 100))
    for (let n = 2; n <= last; n += AT_ONCE) for (const d of await Promise.all(Array.from({ length: Math.min(AT_ONCE, last - n + 1) }, (_, i) => get(n + i)))) all.push(...d[field])
    return all
  }
  private installations(user: string): Promise<Installation[]> {
    return this.keep(user, 'installations', async () => (await this.pages(user, 'installations', '/user/installations', 'installations')).filter((i) => Number.isSafeInteger(i?.id)).map((i) => ({ id: i.id, account: String(i.account?.login ?? i.account?.slug ?? '').toLowerCase(), suspended: !!i.suspended_at, permissions: i.permissions && typeof i.permissions === 'object' ? i.permissions : null })))
  }
  private repos(user: string, installation: number): Promise<Repo[]> {
    const host = new URL(this.cfg.GITHUB_URL).host
    return this.keep(user, 'repos ' + installation, async () => (await this.pages(user, 'repositories', `/user/installations/${installation}/repositories`, 'repositories')).filter((r) => Number.isSafeInteger(r?.id) && str(r.full_name, 300)).map((r) => ({ id: r.id, name: r.full_name, url: `https://${host}/${r.full_name}.git`, private: !!r.private, push: r.permissions?.push === true, updatedAt: Date.parse(r.pushed_at ?? r.updated_at) || 0 })))
  }
  /** To choose from, the last changed first. One account that does not work does not hide the others. */
  async list(user: string, search: string): Promise<GitHubRepo[]> {
    await this.mustApp()
    const l = await Promise.allSettled((await this.installations(user)).filter((i) => !i.suspended).map((i) => this.repos(user, i.id))), good = l.filter((r) => r.status === 'fulfilled'), bad = l.find((r) => r.status === 'rejected')
    if (bad && !good.length) throw bad.reason
    const q = search.toLowerCase(); return good.flatMap((r) => r.value).filter((r) => r.name.toLowerCase().includes(q)).sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 100).map(({ id, ...r }) => r)
  }
  async view(user: string): Promise<GitView['github']> {
    const r = await this.db.one('select slug, url from github_app'); if (!r) return { app: false, login: null, installUrl: null, problem: null }
    const u = await this.db.one('select login from github_users where user_id=$1', [user])
    // Asked each time, as an authorization or the app can be ended at GitHub without a word to us.
    const problem = await this.app().then(async () => {
      const off = u && (await within(LOOK, this.installations(user), DOWN)).filter((i) => i.suspended).map((i) => i.account)
      return off?.length ? `The app is suspended at GitHub for ${off.slice(0, 5).join(', ')}.` : null
    }).catch((e) => { if (e instanceof HTTPException) return e.message; throw e })
    return { app: true, login: u?.login ?? null, installUrl: r.url + '/installations/new', problem }
  }

  // ---------- for a turn ----------
  /** Tokens for exactly these repositories, as far as the user has them at GitHub. Those that can write come first, in the order of the project. It never fails: what went wrong is in the notes. */
  forTurn(user: string, addresses: string[]): Promise<Pick<Access, 'github' | 'notes'>> {
    return within(PATIENCE, this.tokens(user, addresses), DOWN).catch((e) => { if (!(e instanceof HTTPException)) console.error('github:', e.code ?? e.name); return { github: [], notes: [(e instanceof HTTPException ? e.message : 'GitHub access did not work.') + ' This turn goes on without it.'] } })
  }
  private async tokens(user: string, addresses: string[]): Promise<Pick<Access, 'github' | 'notes'>> {
    const names = [...new Set(addresses.map((a) => repoOf(this.cfg.GITHUB_URL, a)).filter((n) => n !== null))]
    if (!names.length || !(await this.db.one('select 1 from github_users where user_id=$1', [user]))) return { github: [], notes: [] }
    const r = await this.grant(user, names, true); if (r) return r
    this.forget(user); return (await this.grant(user, names, false))!
  }
  /** Null: what was kept is out of date, so ask again. */
  private async grant(user: string, names: string[], first: boolean): Promise<Pick<Access, 'github' | 'notes'> | null> {
    const a = await this.mustApp(), groups = new Map<string, { i: Installation; push: boolean; ids: number[]; repos: string[] }>(), notes: string[] = [], left = new Set(names), of = (owner: string) => names.filter((n) => n.startsWith(owner + '/')), fine = (e: any) => { if (!(e instanceof GitHubError)) throw e; return e }
    await Promise.all((await this.installations(user)).filter((i) => of(i.account).length).map(async (i) => {
      const mine = of(i.account), drop = (why: string) => { mine.forEach((n) => left.delete(n)); notes.push(`${why} No GitHub access for ${mine.join(', ')} in this turn.`) }
      if (i.suspended) return drop(`The app is suspended at GitHub for ${i.account}.`)
      const all = await this.repos(user, i.id).catch(fine); if (all instanceof GitHubError) return drop(all.message)
      const by = new Map(all.map((r) => [r.name.toLowerCase(), r]))
      for (const n of mine) { const r = by.get(n); if (!r) continue; left.delete(n); const k = `${i.id} ${r.push}`, g = groups.get(k) ?? { i, push: r.push, ids: [], repos: [] }; groups.set(k, g); g.ids.push(r.id); g.repos.push(n) }
    }))
    const made = await Promise.all([...groups.values()].map(async (g) => ({ g, t: await this.mint(a, g.i, g.ids, g.push).catch(fine) })))
    if (first && made.some(({ t }) => t instanceof GitHubError && [403, 404, 422].includes(t.code))) return null
    const github = made.flatMap(({ g, t }) => t instanceof GitHubError ? (notes.push(`${t.message} No GitHub access for ${g.repos.join(', ')} in this turn.`), []) : [{ write: t.write, at: Math.min(...g.repos.map((n) => names.indexOf(n))), repos: g.repos, token: t.token, until: t.until }])
    if (left.size) notes.push(`GitHub access does not include ${[...left].join(', ')}. ${left.size > 1 ? 'Their addresses are' : 'Its address is'} used as entered.`)
    return { github: github.sort((x, y) => Number(y.write) - Number(x.write) || x.at - y.at).map(({ repos, token, until }) => ({ repos, token, until })), notes }
  }
  private async mint(a: App, i: Installation, ids: number[], push: boolean) {
    // What the owner of the account has not agreed to cannot be asked for.
    const permissions = Object.fromEntries(Object.entries(push ? WRITE : READ).map(([k, v]) => [k, i.permissions?.[k] === 'read' ? 'read' : i.permissions && !i.permissions[k] ? '' : v]).filter(([k, v]) => v && !(k === 'workflows' && v === 'read')))
    if (!permissions.contents) throw new GitHubError(0, `The app may not read files at GitHub for ${i.account}.`)
    const d = await this.call('token', 'installation ' + i.id, `${this.cfg.GITHUB_API_URL}/app/installations/${i.id}/access_tokens`, { method: 'POST', auth: 'Bearer ' + this.jwt(a), body: { repository_ids: ids, permissions } }).catch((e) => { throw e.code === 401 ? new GitHubError(401, APP) : e }), t = str(d.token), until = Date.parse(d.expires_at)
    if (!t || !until) throw new GitHubError(0, DOWN, 503)
    return { token: t, until, write: permissions.contents === 'write' }
  }
  private note(q: Q, user: string, action: string, target: string, detail: object | null) { return q.query('insert into audit(actor,action,target,detail) values ($1,$2,$3,$4)', [user, action, target, detail]) }
}
