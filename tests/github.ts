// A stand-in for GitHub, as far as the hub uses it: the app from a manifest, the web flow, tokens that end, installations, repositories and installation tokens. The pages a person would click through agree at once.
import { createHash, generateKeyPairSync, randomBytes, verify } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Client } from './fixture.ts'

export type Repo = { id: number; /** owner/name */ name: string; private: boolean; updatedAt: string; /** What people may do: by login, or `*` for all. */ rights: Record<string, 'push' | 'pull'> }
export type Installation = { id: number; account: string; suspended: boolean; permissions: Record<string, string>; repos: Repo[] }
type App = { id: number; slug: string; client: string; secret: string; pem: string; publicKey: string; manifest: any; suspended?: boolean }
type Grant = { login: string; access: string; refresh: string; until: number }
export type Minted = { installation: number; repository_ids: number[]; permissions: Record<string, string>; token: string; until: number }
/** down: answers 502. slow: never answers. drop: breaks the connection. limit: too many requests. junk: a page in place of JSON. */
export type Trouble = 'down' | 'slow' | 'drop' | 'limit' | 'junk'
const rnd = (n = 20) => randomBytes(n).toString('hex'), hash = (s: string) => createHash('sha256').update(s).digest('base64url')

export async function startGitHub(port = 0) {
  const codes = new Map<string, { kind: 'app'; manifest: any } | { kind: 'user'; login: string; challenge: string; redirect: string }>(), people: Record<string, number> = { 'derek-gh': 101, 'sam-gh': 102 }
  const g = {
    url: '', api: '', /** Settings for the hub, as `hub` of `world()`. */ env: {} as Record<string, string>,
    app: null as App | null, installations: [] as Installation[], grants: [] as Grant[], minted: [] as Minted[], people,
    /** Every request, such as `GET /user/installations`. Without what follows a `?`. */ calls: [] as string[], /** Who is signed in at GitHub in the browser. */ as: 'derek-gh', /** The person does not agree. */ deny: false,
    /** What goes wrong, for requests whose `GET /path` matches. */ trouble: null as null | { how: Trouble; on?: RegExp }, /** Seconds to wait, told with `limit`. */ retry: 120, /** How long tokens of users last, in seconds. */ life: 28_800, /** Milliseconds a renewal takes. */ lag: 0, /** In a page of a list. Real ones have 100. */ page: 100,
    count: (on: RegExp) => g.calls.filter((c) => on.test(c)).length,
    install(account: string, repos: (Partial<Repo> & { name: string })[], more: Partial<Installation> = {}) {
      const i: Installation = { id: 1000 + Math.floor(Math.random() * 1e9), account, suspended: false, permissions: { ...g.app?.manifest.default_permissions }, repos: repos.map((r) => ({ id: 1 + Math.floor(Math.random() * 1e9), private: true, updatedAt: '2027-01-01T00:00:00Z', rights: { '*': 'push' }, ...r })), ...more }
      g.installations.push(i); return i
    },
    uninstall(account: string) { g.installations = g.installations.filter((i) => i.account !== account) },
    /** As a person who ends the authorization in the settings of GitHub. */
    revoke(login: string) { g.grants = g.grants.filter((x) => x.login !== login) },
    /** As an administrator with a browser: registers JibJarb as an app. */
    async register(c: Client, organization?: string) {
      const f = await c.ok('POST', '/api/git/github/app', { organization }), r = await fetch(f.url, { method: 'POST', redirect: 'manual', body: new URLSearchParams({ manifest: f.manifest }) })
      return c.follow(r.headers.get('location')!, '')
    },
    /** As somebody who is signed in to JibJarb and connects this person at GitHub. Returns where they end. */
    async connect(c: Client, login = 'derek-gh') { g.as = login; return c.follow(c.origin + '/auth/github', '') },
    close() { server.closeAllConnections(); server.close() },
  }
  const pair = (login: string) => { const x = { login, access: 'ghu_' + rnd(), refresh: 'ghr_' + rnd(), until: Date.now() + g.life * 1000 }; g.grants.push(x); return { access_token: x.access, expires_in: g.life, refresh_token: x.refresh, refresh_token_expires_in: 15_897_600, scope: '', token_type: 'bearer' } }
  const server = createServer((q, s) => void answer(q, s).catch((e) => { s.writeHead(500).end(String(e)) }))
  async function answer(q: IncomingMessage, s: ServerResponse) {
    const u = new URL(q.url!, g.url), path = u.pathname.replace(/^\/api\/v3/, ''), line = `${q.method} ${path}`; g.calls.push(line)
    let raw = ''; for await (const d of q) raw += d
    const json = (status: number, d?: object, h = {}) => void s.writeHead(status, { 'content-type': 'application/json', ...h }).end(d && JSON.stringify(d)), go = (to: string, p: Record<string, string>) => { const t = new URL(to); for (const [k, v] of Object.entries(p)) t.searchParams.set(k, v); s.writeHead(302, { location: t.href }).end() }
    const t = g.trouble; if (t && (!t.on || t.on.test(line))) {
      if (t.how === 'slow') return
      if (t.how === 'drop') return void q.socket.destroy()
      if (t.how === 'limit') return json(403, { message: 'API rate limit exceeded' }, { 'retry-after': String(g.retry), 'x-ratelimit-remaining': '0' })
      return void s.writeHead(t.how === 'junk' ? 200 : 502, { 'content-type': 'text/html' }).end('<h1>Unicorn!</h1>')
    }
    const body = () => { try { return JSON.parse(raw) } catch { return Object.fromEntries(new URLSearchParams(raw)) } }, auth = q.headers.authorization ?? '', bearer = auth.replace(/^Bearer /, '')
    let m: RegExpMatchArray | null

    // ----- pages -----
    if ((m = path.match(/^\/(?:organizations\/([\w-]+)\/)?settings\/apps\/new$/)) && q.method === 'POST') {
      const f = JSON.parse(body().manifest), code = rnd(); if (!f.url || !f.redirect_url || (f.hook_attributes && !f.hook_attributes.url)) return json(422, { message: 'Invalid manifest' })
      codes.set(code, { kind: 'app', manifest: { ...f, organization: m[1] } }); return go(f.redirect_url, { code, state: u.searchParams.get('state') ?? '' })
    }
    if (path === '/login/oauth/authorize') {
      const p = Object.fromEntries(u.searchParams); if (!g.app || p.client_id !== g.app.client) return json(404, { message: 'Not Found' })
      if (!g.app.manifest.callback_urls.includes(p.redirect_uri)) return json(400, { message: 'The redirect_uri is not associated with this application.' })
      if (p.code_challenge_method !== 'S256' || p.code_challenge?.length !== 43) return json(400, { message: 'PKCE is missing' })
      if (g.deny) return go(p.redirect_uri!, { error: 'access_denied', state: p.state ?? '' })
      const code = rnd(); codes.set(code, { kind: 'user', login: g.as, challenge: p.code_challenge, redirect: p.redirect_uri! }); return go(p.redirect_uri!, { code, state: p.state ?? '' })
    }
    if (path.match(/^\/apps\/[\w-]+\/installations\/new$/)) return g.app ? go(g.app.manifest.setup_url, { installation_id: '1', setup_action: 'install' }) : json(404)
    if (path === '/login/oauth/access_token') {
      const b = body(); if (!g.app) return json(404, { error: 'Not Found' })
      if (b.client_id !== g.app.client || b.client_secret !== g.app.secret) return json(200, { error: 'incorrect_client_credentials' })
      if (b.grant_type === 'refresh_token') {
        // Used up as soon as it arrives, so a second one that comes meanwhile gets nothing.
        const old = g.grants.find((x) => x.refresh === b.refresh_token); g.grants = g.grants.filter((x) => x !== old); await new Promise((r) => setTimeout(r, g.lag))
        return json(200, old ? pair(old.login) : { error: 'bad_refresh_token' })
      }
      const c = codes.get(b.code); codes.delete(b.code); return json(200, c?.kind === 'user' && c.redirect === b.redirect_uri && hash(b.code_verifier ?? '') === c.challenge ? pair(c.login) : { error: 'bad_verification_code' })
    }

    // ----- the API -----
    if (!q.headers['user-agent']) return json(403, { message: 'Request forbidden by administrative rules.' })
    if ((m = path.match(/^\/app-manifests\/(\w+)\/conversions$/)) && q.method === 'POST') {
      const c = codes.get(m[1]!); codes.delete(m[1]!); if (c?.kind !== 'app') return json(404, { message: 'Not Found' })
      const k = generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs1', format: 'pem' } }), slug = c.manifest.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')
      const a = g.app = { id: 4711, slug, client: 'Iv23' + rnd(8), secret: 'cs_' + rnd(), pem: k.privateKey, publicKey: k.publicKey, manifest: c.manifest }
      return json(201, { id: a.id, slug, name: c.manifest.name, html_url: `${g.url}/apps/${slug}`, client_id: a.client, client_secret: a.secret, webhook_secret: null, pem: a.pem })
    }
    if ((m = path.match(/^\/applications\/([^/]+)\/(grant|token)$/)) && q.method === 'DELETE') {
      if (!g.app || auth !== 'Basic ' + Buffer.from(`${g.app.client}:${g.app.secret}`).toString('base64')) return json(404, { message: 'Not Found' })
      const x = g.grants.find((x) => x.access === body().access_token); if (!x) return json(422, { message: 'Validation Failed' })
      g.grants = g.grants.filter((y) => m![2] === 'grant' ? y.login !== x.login : y !== x); return void s.writeHead(204).end()
    }
    if ((m = path.match(/^\/app\/installations\/(\d+)\/access_tokens$/)) && q.method === 'POST') {
      const [h, p, sig] = bearer.split('.'), part = (x?: string) => JSON.parse(Buffer.from(x ?? '', 'base64url').toString() || '{}'), now = Date.now() / 1000, c = part(p)
      if (!g.app || part(h).alg !== 'RS256' || c.iss !== g.app.client || !(c.iat <= now) || !(c.exp > now && c.exp <= now + 600) || !verify('RSA-SHA256', Buffer.from(`${h}.${p}`), g.app.publicKey, Buffer.from(sig ?? '', 'base64url'))) return json(401, { message: 'A JSON web token could not be decoded' })
      const i = g.installations.find((i) => i.id === Number(m![1])), b = body(); if (!i) return json(404, { message: 'Not Found' })
      if (i.suspended) return json(403, { message: 'This installation has been suspended' })
      if (!Array.isArray(b.repository_ids) || !b.repository_ids.length || b.repository_ids.length > 500 || !b.repository_ids.every((id: number) => i.repos.some((r) => r.id === id))) return json(422, { message: 'There is at least one repository that does not exist or is not accessible to the parent installation.' })
      if (!Object.entries(b.permissions ?? {}).every(([k, v]) => i.permissions[k] === 'write' || (v === 'read' && i.permissions[k] === 'read'))) return json(422, { message: 'The permissions requested are not granted to this installation.' })
      const x = { installation: i.id, repository_ids: b.repository_ids, permissions: b.permissions, token: 'ghs_' + rnd(260), until: Math.floor(now + 3600) * 1000 }; g.minted.push(x); return json(201, { token: x.token, expires_at: new Date(x.until).toISOString().replace('.000', ''), permissions: x.permissions })
    }
    const me = g.app && g.grants.find((x) => x.access === bearer && x.until > Date.now()); if (!me) return json(401, { message: 'Bad credentials' })
    const may = (r: Repo) => r.rights[me.login] ?? r.rights['*'], n = Math.max(1, Number(u.searchParams.get('page')) || 1), size = Math.min(g.page, Number(u.searchParams.get('per_page')) || 30), some = <T>(l: T[]) => l.slice((n - 1) * size, n * size)
    if (path === '/user') return json(200, { id: people[me.login], login: me.login })
    const mine = g.installations.filter((i) => i.repos.some(may) || i.account === me.login)
    if (path === '/user/installations') return json(200, { total_count: mine.length, installations: some(mine).map((i) => ({ id: i.id, account: { login: i.account }, suspended_at: i.suspended ? '2027-01-01T00:00:00Z' : null, permissions: i.permissions, repository_selection: 'selected' })) })
    if ((m = path.match(/^\/user\/installations\/(\d+)\/repositories$/))) {
      const i = mine.find((i) => i.id === Number(m![1])); if (!i) return json(404, { message: 'Not Found' })
      const l = i.repos.filter(may); return json(200, { total_count: l.length, repositories: some(l).map((r) => ({ id: r.id, full_name: r.name, private: r.private, pushed_at: r.updatedAt, updated_at: r.updatedAt, permissions: { admin: false, pull: true, push: may(r) === 'push' } })) })
    }
    return json(404, { message: 'Not Found' })
  }
  await new Promise<void>((r) => server.listen(port, '127.0.0.1', r))
  g.url = `http://localhost:${(server.address() as AddressInfo).port}`; g.api = g.url + '/api/v3'; g.env = { GITHUB_URL: g.url, GITHUB_API_URL: g.api }
  return g
}
export type FakeGitHub = Awaited<ReturnType<typeof startGitHub>>
