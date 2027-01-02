// Stands in for GitLab, Forgejo and Gitea, as far as JibJarb uses them. How they answer is taken from GitLab 19.7, Forgejo 14.0 and Gitea 29.0; `pnpm check:forges` compares with real ones.
import { createServer, type IncomingMessage } from 'node:http'
import type { ForgeKind } from '../packages/protocol/index.ts'

type Repo = { name: string; push?: boolean; public?: boolean; at?: number; archived?: boolean }
export async function startForge(kind: ForgeKind, folder = '') {
  const gl = kind === 'gitlab'; let port = 0, ids = 0
  const f = {
    url: '', /** What each token may do: `list`, `keys`. */ tokens: new Map<string, { login: string; may: string[] }>(), repos: [] as Repo[], keys: [] as { id: number; login: string; title: string; key: string }[],
    calls: [] as { method: string; path: string; token: string | null; redirected?: boolean }[], trouble: null as null | 'down' | 'html' | 'redirect' | 'slow' | 'limit', /** Most on a page, whatever is asked for. */ most: 100, /** Whether it says how many there are. */ totals: true, /** Says nothing to those who are not signed in. */ closed: false,
    close: () => { s.closeAllConnections(); s.close() },
  }
  const read = (q: IncomingMessage) => new Promise<any>((ok) => { let t = ''; q.on('data', (d) => t += d); q.on('end', () => ok(t ? JSON.parse(t) : null)) })
  const s = createServer(async (q, r) => {
    const u = new URL(q.url!, 'http://x'), token = (q.headers['private-token'] as string | undefined) ?? q.headers.authorization?.match(/^token (.*)$/)?.[1] ?? null; f.calls.push({ method: q.method!, path: u.pathname, token, ...(u.pathname === '/elsewhere' ? { redirected: true } : {}) })
    const say = (code: number, d?: unknown, h: Record<string, string> = {}) => { r.writeHead(code, { 'content-type': 'application/json', ...h }); r.end(d === undefined ? '' : JSON.stringify(d)) }, body = await read(q)
    if (f.trouble === 'down') return say(503, { message: 'token is ' + token }); if (f.trouble === 'html') { r.writeHead(200, { 'content-type': 'text/html' }); return r.end('<p>Hello') } if (f.trouble === 'redirect') return say(302, {}, { location: f.url + '/elsewhere' }); if (f.trouble === 'limit') return say(429, {}); if (f.trouble === 'slow') return
    const api = folder + (gl ? '/api/v4' : '/api/v1'); if (!u.pathname.startsWith(api + '/')) return say(404, { message: '404 Not Found' })
    const path = u.pathname.slice(api.length), who = token ? f.tokens.get(token) : undefined, no = () => say(401, { message: gl ? '401 Unauthorized' : 'invalid username, password or token' }), may = (x: string) => who!.may.includes(x) || (say(403, gl ? { error: 'insufficient_scope' } : { message: 'token does not have at least one of required scope(s)' }), false)
    if (token && !who) return no()
    if (path === '/version' && !(gl || f.closed) || path === '/version' && who) return say(200, { version: gl ? '19.7.0' : kind === 'forgejo' ? '14.0.5+gitea-1.22.0' : '29.0.0' })
    if (!who) return f.closed && !gl ? say(403, { message: 'Only signed in user is allowed to call APIs.' }) : no()
    if (path === '/user') return say(200, { id: [...who.login].reduce((n, c) => n * 31 + c.charCodeAt(0), 7), ...(gl ? {} : { login: who.login }), username: who.login })
    if (path === '/personal_access_tokens/self' && gl) return say(200, { expires_at: '2027-02-01', scopes: who.may })
    if (path === (gl ? '/projects' : '/user/repos')) {
      if (!may('list')) return
      const all = f.repos.filter((x) => !(gl && u.searchParams.get('archived') === 'false' && x.archived)), size = Math.min(f.most, Number(u.searchParams.get(gl ? 'per_page' : 'limit'))), n = Number(u.searchParams.get('page')), ssh = (x: Repo) => `ssh://git@localhost:${port + 1}/${x.name}.git`, at = (x: Repo) => new Date(x.at ?? 1e12).toISOString()
      return say(200, all.slice((n - 1) * size, n * size).map((x) => gl ? { id: 1, path_with_namespace: x.name, ssh_url_to_repo: ssh(x), visibility: x.public ? 'public' : 'private', last_activity_at: at(x), archived: !!x.archived, permissions: x.push === undefined ? { project_access: null, group_access: null } : { project_access: { access_level: x.push ? 40 : 20 }, group_access: null } }
        : { id: 1, full_name: x.name, ssh_url: ssh(x), private: !x.public, updated_at: at(x), archived: !!x.archived, permissions: { admin: false, push: x.push !== false, pull: true } }), f.totals ? { [gl ? 'x-total' : 'x-total-count']: String(all.length) } : {})
    }
    if (path === '/user/keys' && q.method === 'GET') return say(200, f.keys.filter((k) => k.login === who.login))
    if (path === '/user/keys') {
      if (!may('keys')) return
      const same = f.keys.some((k) => k.key.split(' ')[1] === body.key.split(' ')[1]); if (same) return gl ? say(400, { message: { fingerprint_sha256: ['has already been taken'] } }) : say(422, { message: 'Key content has been used as non-deploy key' })
      if (!gl && f.keys.some((k) => k.login === who.login && k.title === body.title)) return say(422, { message: 'Key title has been used' })
      const k = { id: ++ids, login: who.login, title: body.title, key: gl ? body.key.replace(/ [^ ]*$/, ' Somebody (host)') : body.key }; f.keys.push(k); return say(201, k)
    }
    if (path.startsWith('/user/keys/') && q.method === 'DELETE') { if (!may('keys')) return; const i = f.keys.findIndex((k) => String(k.id) === path.slice(11) && k.login === who.login); if (i < 0) return say(404, {}); f.keys.splice(i, 1); return say(204) }
    say(404, { message: '404 Not Found' })
  })
  await new Promise<void>((ok) => s.listen(0, 'localhost', ok)); port = (s.address() as any).port; f.url = `http://localhost:${port}${folder}`; return f
}
export type FakeForge = Awaited<ReturnType<typeof startForge>>
