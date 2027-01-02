// What the hub gives boxes for Git: SSH keys and GitHub, against a stand-in for GitHub and machines that only pretend.
import { afterAll, beforeAll, beforeEach, expect, test, vi } from 'vitest'
import { createHash, createPrivateKey, createPublicKey, randomUUID } from 'node:crypto'
import WebSocket from 'ws'
import { Access, PROTOCOL_VERSION } from '../packages/protocol/index.ts'
import { loadConfig } from '../packages/hub/config.ts'
import { repoOf } from '../packages/hub/github.ts'
import { Client, until, world, type World } from './fixture.ts'
import { startGitHub, type FakeGitHub, type Trouble } from './github.ts'

let w: World, g: FakeGitHub, sam: Client, meId = '', samId = ''; const logged: string[] = []
/** A machine whose turns go on until they are ended. */
async function pretend(name: string, access: boolean) {
  const secret = randomUUID(), e = await (await fetch(w.origin + '/api/enroll', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name, credentialHash: createHash('sha256').update(secret).digest('hex') }) })).json(), id = (await w.admin.ok('POST', '/api/enrollments/approve', { code: e.code, fingerprint: e.fingerprint })).id as string
  const runs = new Map<string, any>(), ws = new WebSocket(w.origin.replace('http', 'ws') + '/api/daemon', { headers: { authorization: `Bearer ${id}.${secret}` } }); let n = 0
  const say = (x: object) => ws.send(JSON.stringify(x)), emit = (r: any, body: object) => say({ t: 'events', events: [{ n: ++n, id: randomUUID(), runId: r.runId, threadId: r.threadId, generation: r.generation, at: Date.now(), body }] })
  const m = {
    id, asked: [] as string[], welcome: null as any, ws,
    ask(runId: string): Promise<{ ok: boolean; text: string }> { const id = randomUUID(); return new Promise((ok) => { const f = (raw: any) => { const x = JSON.parse(raw.toString()); if (x.t === 'answer' && x.id === id) { ws.off('message', f); ok(x) } }; ws.on('message', f); say({ t: 'ask', id, runId, ask: { tool: 'access', input: {} } }) }) },
    async access(runId: string) { const a = await m.ask(runId); expect(a.ok, a.text).toBe(true); return Access.parse(JSON.parse(a.text)) },
    finish(runId: string) { emit(runs.get(runId), { type: 'run_finished', status: 'completed' }) },
    /** A turn that runs. Returns its id. */
    async turn(projectId: string | null, who = w.admin, checkoutId = 'box') {
      const t = (await who.ok('POST', '/api/threads', { target: { machineId: id, checkoutId, profileId: 'personal' }, projectId, text: 'Do it', actionId: 'a-' + randomUUID() })).id; return (await until('running', () => [...runs.values()].find((r) => r.threadId === t))).runId as string
    },
  }
  ws.on('open', () => say({ t: 'hello', protocol: PROTOCOL_VERSION, inventory: { hostname: name, osUser: 'agent', daemonVersion: '1', home: '/home/x', ...(access ? { access: true } : {}), profiles: [{ id: 'personal', label: 'Personal', adapter: 'claude', simulated: false, status: 'ready', models: [], efforts: [], permission: 'ask' }], checkouts: [], boxes: { ready: true, list: [] } } }))
  ws.on('message', (raw) => {
    const f = JSON.parse(raw.toString()); if (f.t === 'welcome') m.welcome = f; if (f.t !== 'req') return
    m.asked.push(f.method); if (f.method === 'run.start') runs.set(f.params.runId, f.params)
    say({ t: 'res', id: f.id, ok: true, data: f.method === 'box.key' ? { publicKey: 'ssh-ed25519 OLD jibjarb' } : f.method === 'runs.status' ? {} : { ok: true } }); if (f.method === 'run.start') emit(f.params, { type: 'run_started', nativeId: 'n' }); if (f.method === 'run.cancel') emit(runs.get(f.params.runId), { type: 'run_finished', status: 'cancelled' })
  })
  await until('online', () => m.welcome); return m
}
let M: Awaited<ReturnType<typeof pretend>>, N: typeof M
beforeAll(async () => {
  for (const k of ['error', 'log'] as const) { const was = console[k]; vi.spyOn(console, k).mockImplementation((...a) => { logged.push(a.join(' ')); if (process.env.DEBUG) was(...a) }) }
  g = await startGitHub(); w = await world({ hub: g.env }); M = await pretend('snotrock', true); N = await pretend('brainrock', false); sam = await new Client(w.origin).login('sam'); samId = (await sam.state()).me.id; meId = (await w.admin.state()).me.id
  for (const m of [M, N]) await w.admin.ok('POST', `/api/machines/${m.id}/access`, { userId: samId, allow: true })
}, 120_000)
afterAll(async () => { M?.ws.close(); N?.ws.close(); await w?.close(); g?.close() })
beforeEach(() => { g.trouble = null; g.deny = false; g.lag = 0; g.life = 28_800; g.page = 100; g.minted.length = g.calls.length = 0 })

const settings = (e = '') => w.origin + '/settings/git' + (e && '?error=' + e), done = (x: string) => w.origin + '/settings/git?done=' + x, git = (c = w.admin) => c.ok('GET', '/api/git'), fresh = (c = w.admin) => c.follow(w.origin + '/auth/github/installed', '')
const make = async (repos: string[], who = w.admin, m = M) => (await who.ok('POST', '/api/projects', { machineId: m.id, name: 'P ' + randomUUID().slice(0, 6), repos })).id as string, row = async (id: string, c = w.admin) => (await c.state()).projects.find((p: any) => p.id === id)
const audit = async (action: string) => (await w.admin.ok('GET', '/api/audit')).filter((a: any) => a.action === action)
/** The public half, as it is shown, of a key as a turn gets it. */
const half = (key: string) => { const x = Buffer.from(createPublicKey(createPrivateKey({ key: Buffer.from(key, 'base64'), type: 'pkcs8', format: 'der' })).export({ format: 'jwk' }).x!, 'base64url'); return `ssh-ed25519 ${Buffer.concat([Buffer.from([0, 0, 0, 11]), Buffer.from('ssh-ed25519'), Buffer.from([0, 0, 0, 32]), x]).toString('base64')} jibjarb` }
/** As if this much time had passed for the token of a user. */
const age = (user: string, ms: number) => { const gh = w.hub.svc.access.github as any; return w.hub.db.one('select sealed from github_users where user_id=$1', [user]).then((r) => { const p = gh.open(r.sealed); return w.hub.db.rows('update github_users set sealed=$2 where user_id=$1', [user, gh.close({ ...p, until: p.until - ms })]) }) }

test('repositories of GitHub in every spelling, and only those', () => {
  const gh = 'https://github.com'
  for (const a of ['https://github.com/Acme/Boat', 'https://github.com/acme/boat.git', 'https://GitHub.com/acme/boat.git/', 'https://github.com:443/acme/boat', 'ssh://git@github.com/acme/boat.git', 'ssh://github.com/acme/boat', 'ssh://git@github.com:22/acme/boat', 'ssh://git@ssh.github.com:443/acme/boat.git', 'git@github.com:acme/boat.git', 'git@github.com:/acme/boat']) expect(repoOf(gh, a), a).toBe('acme/boat')
  for (const a of ['https://gitlab.com/acme/boat', 'https://github.com.evil.example/acme/boat', 'https://evilgithub.com/acme/boat', 'https://github.com:8443/acme/boat', 'ssh://git@github.com:2222/acme/boat', 'https://github.com/acme', 'https://github.com/acme/boat/tree', 'git@gitlab.com:github.com/boat', 'github.com@evil.example:acme/boat', 'ssh://github.com@evil.example/acme/boat', 'https://github.com/acme/.git', 'https://github.com/acme/..', 'git@ssh.github.com:acme/boat']) expect(repoOf(gh, a), a).toBeNull()
  const own = 'https://git.acme.example'; for (const a of ['https://git.acme.example/a/b.c.git', 'git@git.acme.example:a/b.c', 'ssh://git@git.acme.example/A/B.c']) expect(repoOf(own, a), a).toBe('a/b.c'); expect(repoOf(own, 'https://github.com/a/b')).toBeNull(); expect(repoOf('https://git.acme.example:8443', 'https://git.acme.example:8443/a/b')).toBe('a/b')
  const cfg = (x: object) => { const c = loadConfig({ DATABASE_URL: 'x', PUBLIC_URL: 'https://a.example', SESSION_SECRET: 'x'.repeat(32), OIDC_ISSUER: 'https://i.example', OIDC_CLIENT_ID: 'x', OIDC_CLIENT_SECRET: 'x', INITIAL_ADMIN_SUBJECT: 'x', ...x }); return [c.GITHUB_URL, c.GITHUB_API_URL] }
  expect(cfg({ GITHUB_URL: '', GITHUB_API_URL: '' })).toEqual(['https://github.com', 'https://api.github.com']); expect(cfg({ GITHUB_URL: 'https://git.acme.example/' })).toEqual(['https://git.acme.example', 'https://git.acme.example/api/v3']); expect(cfg({ GITHUB_URL: 'https://acme.ghe.com' })[1]).toBe('https://api.acme.ghe.com')
  for (const u of ['http://git.acme.example', 'https://me:x@github.com', 'https://github.com/x', 'nonsense']) expect(() => cfg({ GITHUB_URL: u }), u).toThrow('GITHUB_URL')
})

test('SSH keys: one for a user, made once, and one for a project', async () => {
  expect(M.welcome.access).toBe(true); const db = w.hub.db, id = await make(['git@example.com:a/b.git'])
  // Two turns and the settings need it at the same moment.
  const [a, b] = await Promise.all([M.turn(id), M.turn(null)]); await db.rows('delete from ssh_keys'); const all = await Promise.all([M.access(a), M.access(b), M.access(a), git()]), pub = all[3].publicKey as string
  expect(pub).toMatch(/^ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAA\S{44} jibjarb$/); for (const x of all.slice(0, 3)) { expect(x.keys).toHaveLength(1); expect(half(x.keys[0].key)).toBe(pub); expect(x).toMatchObject({ github: [], notes: [] }) }
  expect(await db.rows('select 1 from ssh_keys')).toHaveLength(1); const k = all[0].keys[0].key, stored = await db.one('select * from ssh_keys'); expect(JSON.stringify(stored)).not.toContain(k.slice(20, 60))
  expect(await w.admin.ok('GET', `/api/projects/${id}/key`)).toEqual({ publicKey: pub, own: false }); expect((await row(id)).ownKey).toBe(false); expect((await git(sam)).publicKey).not.toBe(pub)
  // The project gets its own, and its boxes only that one.
  const own = await w.admin.ok('POST', `/api/projects/${id}/key`, {}); expect(own).toEqual({ publicKey: expect.stringMatching(/^ssh-ed25519 /), own: true }); expect(own.publicKey).not.toBe(pub); expect(await w.admin.ok('GET', `/api/projects/${id}/key`)).toEqual(own); expect((await row(id)).ownKey).toBe(true)
  expect((await M.access(a)).keys.map((x) => half(x.key))).toEqual([own.publicKey]); expect((await M.access(b)).keys.map((x) => half(x.key))).toEqual([pub])
  for (const m of ['GET', 'POST', 'DELETE']) expect((await sam.req(m, `/api/projects/${id}/key`, m === 'GET' ? undefined : {})).status, m).toBe(404)
  const next = await w.admin.ok('POST', `/api/projects/${id}/key`, {}); expect(next.publicKey).not.toBe(own.publicKey); await w.admin.ok('DELETE', `/api/projects/${id}/key`); await w.admin.ok('DELETE', `/api/projects/${id}/key`); expect(await w.admin.ok('GET', `/api/projects/${id}/key`)).toEqual({ publicKey: pub, own: false })
  const changed = (await w.admin.ok('POST', '/api/git/key', {})).publicKey; expect(changed).not.toBe(pub); expect((await git()).publicKey).toBe(changed); expect(half((await M.access(b)).keys[0]!.key)).toBe(changed)
  for (const [x, n] of [['git.key_changed', 1], ['project.key_made', 1], ['project.key_changed', 1], ['project.key_removed', 1]] as const) expect(await audit(x), x).toHaveLength(n); expect((await audit('git.key_changed'))[0].detail).toEqual({ fingerprint: expect.stringMatching(/^SHA256:/) })
  // After another SESSION_SECRET.
  await w.admin.ok('POST', `/api/projects/${id}/key`, {}); await db.rows(`update ssh_keys set sealed='AAAA'||sealed where owner=$1`, [meId]); expect((await git()).publicKey).toBe(''); expect((await w.admin.req('GET', `/api/projects/${id}/key`)).body.error).toContain('SESSION_SECRET'); const bad = await M.access(a); expect(bad.keys).toEqual([]); expect(bad.notes).toEqual([expect.stringContaining('settings of the project')]); expect((await M.access(b)).notes).toEqual([expect.stringContaining('Git settings')])
  await w.admin.ok('POST', '/api/git/key', {}); expect((await M.access(b)).keys).toHaveLength(1); for (const r of [a, b]) M.finish(r)
})

test('only a turn that runs, in a box, on this machine, gets anything', async () => {
  const id = await make([]), r = await M.turn(id), no = async (m = M, run = r) => { const a = await m.ask(run); expect(a.ok).toBe(false); return a.text }
  expect((await M.ask(r)).ok).toBe(true); expect(await no(N)).toBe('This turn is over.'); expect(await no(M, randomUUID())).toBe('This turn is over.')
  await w.hub.db.rows('update runs set cancel_requested=true where id=$1', [r]); expect(await no()).toBe('This turn is over.'); await w.hub.db.rows('update runs set cancel_requested=false where id=$1', [r]); M.finish(r); await until('over', async () => !(await M.ask(r)).ok)
  const h = await M.turn(null, w.admin, 'home'); expect(await no(M, h)).toContain('Only sessions in boxes'); M.finish(h)
  // An old daemon only uses the keys it makes.
  const old = await make([], w.admin, N); await w.admin.ok('POST', `/api/projects/${old}/key`, {}); expect(await w.admin.ok('GET', `/api/projects/${old}/key`)).toEqual({ publicKey: 'ssh-ed25519 OLD jibjarb', own: true }); expect(M.asked).not.toContain('box.key')
})

test('the app: registered once, by administrators, from a manifest', async () => {
  expect((await git()).github).toEqual({ app: false, login: null, installUrl: null, problem: null }); expect(await g.connect(w.admin)).toBe(settings('app')); expect((await w.admin.req('GET', '/api/git/github/repos')).status).toBe(409)
  for (const m of ['POST', 'DELETE']) expect((await sam.req(m, '/api/git/github/app', {})).status).toBe(404); expect((await w.admin.req('POST', '/api/git/github/app', { organization: '../x' })).status).toBe(400)
  const f = await w.admin.ok('POST', '/api/git/github/app', { organization: 'acme' }), x = JSON.parse(f.manifest); expect(f.url).toMatch(new RegExp(`^${g.url}/organizations/acme/settings/apps/new\\?state=[\\w-]{43}$`))
  expect(x).toMatchObject({ public: true, hook_attributes: { active: false }, default_permissions: { contents: 'write', pull_requests: 'write', workflows: 'write', metadata: 'read', actions: 'read', checks: 'read' }, redirect_url: w.origin + '/auth/github/app', callback_urls: [w.origin + '/auth/github/callback'] }); expect(x.name.length).toBeLessThanOrEqual(34)
  expect((await fetch(w.origin)).headers.get('content-security-policy')).toContain(`form-action 'self' ${g.url};`)
  // Only the browser that left comes back, once, and with what GitHub gave.
  const back = (await fetch(f.url, { method: 'POST', redirect: 'manual', body: new URLSearchParams({ manifest: f.manifest }) })).headers.get('location')!; expect(await new Client(w.origin).follow(back, '')).toBe(settings('signin')); expect(await sam.follow(back, '')).toBe(settings('expired')); expect(await w.admin.follow(w.origin + '/auth/github/app?code=x&state=y', '')).toBe(settings('expired'))
  const other = await new Client(w.origin).login('derek'); expect(await other.follow(back, '')).toBe(settings('expired')); expect(g.app).toBeNull()
  expect(await w.admin.follow(back, '')).toBe(done('app')); expect(g.app?.manifest.organization).toBe('acme'); expect(await w.admin.follow(back, '')).toBe(settings('expired')); expect((await git()).github).toEqual({ app: true, login: null, installUrl: `${g.url}/apps/${g.app!.slug}/installations/new`, problem: null })
  expect((await w.admin.req('POST', '/api/git/github/app', {})).status).toBe(409); const s = JSON.stringify(await w.hub.db.rows('select * from github_app')); for (const t of [g.app!.secret, 'PRIVATE KEY']) expect(s).not.toContain(t); expect(await audit('github.app_registered')).toMatchObject([{ target: g.app!.slug, detail: { app: '4711' } }])
  await w.admin.ok('DELETE', '/api/git/github/app'); expect((await git()).github.app).toBe(false); expect(await audit('github.app_removed')).toHaveLength(1)
  g.trouble = { how: 'down', on: /conversions/ }; expect(await g.register(w.admin)).toBe(settings('github')); g.trouble = null; expect(await g.register(w.admin)).toBe(done('app'))
})

test('connecting, choosing and disconnecting', async () => {
  g.deny = true; expect(await g.connect(w.admin)).toBe(settings('denied')); g.deny = false; expect((await git()).github.login).toBeNull(); expect((await w.admin.req('GET', '/api/git/github/repos')).body.error).toBe('GitHub is not connected.')
  // The state of one session is worth nothing in another, nor twice.
  const way = async (c: Client) => { const r = await fetch(w.origin + '/auth/github', { redirect: 'manual', headers: { cookie: (c as any).cookies(w.origin) } }); return (await fetch(r.headers.get('location')!, { redirect: 'manual' })).headers.get('location')! }
  const stolen = await way(sam); expect(await w.admin.follow(stolen, '')).toBe(settings('expired')); expect((await git()).github.login).toBeNull(); const mine = await way(w.admin); expect(await w.admin.follow(mine, '')).toBe(done('connected')); expect(await w.admin.follow(mine, '')).toBe(settings('expired'))
  expect((await git()).github).toMatchObject({ login: 'derek-gh', problem: null }); expect((await git(sam)).github.login).toBeNull(); expect(await audit('github.connected')).toMatchObject([{ target: meId, detail: { login: 'derek-gh' } }]); expect(JSON.stringify(await w.hub.db.rows('select * from github_users'))).not.toMatch(/gh[ur]_/)
  // Lists in pages, the last changed first. What the address says about an installation counts for nothing.
  g.installations = []; const many = Array.from({ length: 250 }, (_, i) => ({ name: `Acme/r${i}`, updatedAt: new Date(1.7e12 + i * 1e6).toISOString(), rights: { 'derek-gh': i % 2 ? 'push' as const : 'pull' as const } })); g.install('Acme', many); g.install('derek-gh', [{ name: 'derek-gh/notes', private: false, updatedAt: '2026-12-31T00:00:00Z' }]); const secret = g.install('others', [{ name: 'others/secret', rights: { 'sam-gh': 'push' } }])
  await w.admin.follow(`${w.origin}/auth/github/installed?installation_id=${secret.id}&setup_action=install`, ''); const l = (await w.admin.ok('GET', '/api/git/github/repos')).repos; expect(l).toHaveLength(100); expect(l[0]).toEqual({ name: 'derek-gh/notes', url: `https://${new URL(g.url).host}/derek-gh/notes.git`, private: false, push: true, updatedAt: Date.parse('2026-12-31T00:00:00Z') }); expect([l[1].name, l[1].push, l[2].push]).toEqual(['Acme/r249', true, false]); expect(g.count(/repositories$/)).toBe(4)
  expect((await w.admin.ok('GET', '/api/git/github/repos?q=R7')).repos.map((r: any) => r.name)).toEqual(['Acme/r79', 'Acme/r78', 'Acme/r77', 'Acme/r76', 'Acme/r75', 'Acme/r74', 'Acme/r73', 'Acme/r72', 'Acme/r71', 'Acme/r70', 'Acme/r7']); expect(JSON.stringify(l)).not.toContain('secret'); expect(g.count(/repositories$/)).toBe(4)
  // Another person here with the same account there keeps theirs.
  expect(await g.connect(sam, 'derek-gh')).toBe(done('connected')); await sam.ok('DELETE', '/api/git/github'); expect((await git()).github.problem).toBeNull(); await fresh(); expect((await w.admin.ok('GET', '/api/git/github/repos')).repos).toHaveLength(100)
  // It ends here also while GitHub is away.
  g.trouble = { how: 'down' }; await w.admin.ok('DELETE', '/api/git/github'); expect((await git()).github.login).toBeNull(); expect(g.grants).not.toEqual([]); g.trouble = null; await g.connect(w.admin); await w.admin.ok('DELETE', '/api/git/github'); expect(g.grants).toEqual([]); expect((await audit('github.disconnected')).filter((a: any) => a.target === meId)).toHaveLength(2)
})

test('a renewal happens once, however many ask', async () => {
  await g.connect(w.admin); g.installations = []; g.install('acme', [{ name: 'acme/boat' }]); await age(meId, 28_600_000); g.lag = 150; g.calls.length = 0; const id = await make(['https://localhost/x/y'])
  const gh = w.hub.svc.access.github as any, { GitHub } = await import('../packages/hub/github.ts'), second = new GitHub(w.cfg, w.hub.db) as any // as another process of the hub
  const all: string[] = await Promise.all([...Array.from({ length: 20 }, () => gh.token(meId)), ...Array.from({ length: 5 }, () => second.token(meId))]); expect(new Set(all).size).toBe(1); expect(g.count(/access_token$/)).toBe(1); expect(g.grants).toHaveLength(1)
  // Refused before its time: one renewal, and it goes on.
  g.grants[0]!.until = 0; await fresh(); g.calls.length = 0; expect((await w.admin.ok('GET', '/api/git/github/repos')).repos).toHaveLength(1); expect(g.count(/access_token$/)).toBe(1)
  // A failure on the way leaves the pair as it is.
  await age(meId, 28_600_000); await fresh(); g.trouble = { how: 'down', on: /access_token$/ }; expect((await w.admin.req('GET', '/api/git/github/repos'))).toMatchObject({ status: 503, body: { error: expect.stringContaining('does not answer') } }); g.trouble = null; expect((await w.admin.ok('GET', '/api/git/github/repos')).repos).toHaveLength(1)
  // Ended at GitHub: said plainly, and not asked again until connected again.
  g.revoke('derek-gh'); await fresh(); expect((await git()).github).toMatchObject({ login: 'derek-gh', problem: expect.stringContaining('Connect GitHub again') }); g.calls.length = 0; expect((await w.admin.req('GET', '/api/git/github/repos'))).toMatchObject({ status: 409, body: { error: expect.stringContaining('Connect GitHub again') } }); expect(g.calls).toEqual([]); await g.connect(w.admin); expect((await git()).github.problem).toBeNull(); await w.admin.ok('DELETE', '/api/projects/' + id)
})

test('tokens for a turn: for exactly its repositories, with the rights of the user', async () => {
  const host = new URL(g.url).host; g.installations = []; const acme = g.install('Acme', [{ name: 'Acme/Boat' }, { name: 'Acme/docs', rights: { 'derek-gh': 'pull' } }, { name: 'Acme/oars' }, { name: 'Acme/other' }]), own = g.install('derek-gh', [{ name: 'derek-gh/notes' }]); g.install('hidden', [{ name: 'hidden/x', rights: { 'sam-gh': 'push' } }]); await fresh()
  const id = await make([`https://${host}/acme/docs`, 'git@localhost:derek-gh/notes.git', `https://${host}/Acme/boat.git`, 'ssh://git@localhost/acme/oars', 'git@localhost:hidden/x.git', 'git@gitlab.com:acme/other.git']), r = await M.turn(id), a = await M.access(r), ids = (...n: string[]) => acme.repos.filter((x) => n.includes(x.name)).map((x) => x.id).sort()
  expect(a.github.map((t) => t.repos)).toEqual([['derek-gh/notes'], ['acme/boat', 'acme/oars'], ['acme/docs']]); expect(a.notes).toEqual(['GitHub access does not include hidden/x. Its address is used as entered.']); expect(a.keys).toHaveLength(1)
  const by = (t: { token: string }) => { const m = g.minted.find((x) => x.token === t.token)!; return { ...m, repository_ids: [...m.repository_ids].sort() } }, write = { contents: 'write', pull_requests: 'write', workflows: 'write', metadata: 'read', actions: 'read', checks: 'read' }
  expect(g.minted).toHaveLength(3); expect(by(a.github[0]!)).toMatchObject({ installation: own.id, permissions: write }); expect(by(a.github[1]!)).toMatchObject({ installation: acme.id, repository_ids: ids('Acme/Boat', 'Acme/oars'), permissions: write }); expect(by(a.github[2]!)).toMatchObject({ repository_ids: ids('Acme/docs'), permissions: { contents: 'read', pull_requests: 'read', metadata: 'read', actions: 'read', checks: 'read' } }); for (const t of a.github) { expect(t.token.length).toBeGreaterThan(500); expect(t.until).toBe(by(t).until) }
  // Nobody else's, and nothing without a project.
  const free = await M.turn(null); expect(await M.access(free)).toMatchObject({ github: [], notes: [] }); M.finish(free); const theirs = await make([`https://${host}/acme/boat`], sam), s = await M.turn(theirs, sam); expect(await M.access(s)).toMatchObject({ github: [], notes: [] }); await g.connect(sam, 'sam-gh'); acme.repos[0]!.rights = { 'derek-gh': 'push' }; await fresh(sam); expect(await M.access(s)).toMatchObject({ github: [], notes: [expect.stringContaining('does not include acme/boat')] }); M.finish(s)
  // What changes at GitHub counts here: fewer rights, a repository taken out while it was still remembered, fewer permissions.
  acme.repos[0]!.rights = { 'derek-gh': 'pull' }; await fresh(); expect((await M.access(r)).github.map((t) => t.repos)).toEqual([['derek-gh/notes'], ['acme/oars'], ['acme/docs', 'acme/boat']])
  acme.repos.splice(0, 1); const less = await M.access(r); expect(less.github.flatMap((t) => t.repos).sort()).toEqual(['acme/docs', 'acme/oars', 'derek-gh/notes']); expect(less.notes[0]).toContain('does not include acme/boat, hidden/x')
  delete own.permissions.workflows; await fresh(); g.minted.length = 0; const few = await M.access(r); expect(by(few.github.find((t) => t.repos[0] === 'derek-gh/notes')!).permissions).not.toHaveProperty('workflows')
  // A repository leaves the project.
  const p = await row(id); await w.admin.ok('PUT', '/api/projects/' + id, { name: p.name, machineId: p.machineId, checkoutId: p.checkoutId, profileId: null, model: null, permission: null, repos: [`https://${host}/acme/oars`] }); expect((await M.access(r)).github.map((t) => t.repos)).toEqual([['acme/oars']])
  // Suspended or removed there.
  acme.suspended = true; await fresh(); expect(await M.access(r)).toMatchObject({ github: [], notes: [expect.stringContaining('suspended')] }); expect((await git()).github.problem).toContain('suspended at GitHub for acme'); acme.suspended = false; await fresh(); await M.access(r); acme.suspended = true; expect(await M.access(r)).toMatchObject({ github: [], notes: [expect.stringContaining('suspended')] }); acme.suspended = false; await fresh(); await M.access(r); g.uninstall('Acme'); expect(await M.access(r)).toMatchObject({ github: [], notes: [expect.stringContaining('does not include')] }); M.finish(r)
})

test('a turn starts whatever happens to GitHub, and nothing secret is said', async () => {
  const host = new URL(g.url).host; g.installations = []; g.install('acme', [{ name: 'acme/boat' }]); const id = await make([`https://${host}/acme/boat`]), r = await M.turn(id)
  for (const how of ['down', 'drop', 'junk'] as Trouble[]) for (const on of [/installations$/, /access_tokens$/]) { await fresh(); g.trouble = { how, on }; const a = await M.access(r); expect([how, a.keys.length, a.github, a.notes.length]).toEqual([how, 1, [], 1]); expect(a.notes[0]).toContain('GitHub does not answer'); g.trouble = null; expect((await M.access(r)).github).toHaveLength(1) }
  // Slow: there is a limit, and the settings do not wait that long.
  await fresh(); g.trouble = { how: 'slow' }; let t = Date.now(); expect((await git()).github).toMatchObject({ login: 'derek-gh', problem: expect.stringContaining('does not answer') }); expect(Date.now() - t).toBeLessThan(9000); t = Date.now(); expect((await M.access(r)).notes[0]).toContain('does not answer'); expect(Date.now() - t).toBeLessThan(20_000); g.trouble = null
  // Too many requests: it stops asking for as long as GitHub says.
  await fresh(); g.trouble = { how: 'limit' }; expect((await M.access(r)).notes[0]).toContain('Try again in 2 minutes'); g.trouble = null; g.calls.length = 0; await fresh(); expect((await w.admin.req('GET', '/api/git/github/repos')).status).toBe(503); expect(g.calls).toEqual([]); (w.hub.svc.access.github as any).quiet.clear(); expect((await M.access(r)).github).toHaveLength(1)
  // The secret of the hub changed.
  const was = (await w.hub.db.one('select sealed from github_users where user_id=$1', [meId])).sealed; await fresh(); await w.hub.db.rows(`update github_users set sealed='AAAA' where user_id=$1`, [meId]); expect((await git()).github.problem).toContain('SESSION_SECRET'); expect((await M.access(r)).notes[0]).toContain('SESSION_SECRET'); await w.hub.db.rows('update github_users set sealed=$2 where user_id=$1', [meId, was])
  const app = (await w.hub.db.one('select sealed from github_app')).sealed; await w.hub.db.rows(`update github_app set sealed='AAAA'`); expect((await git()).github).toMatchObject({ app: true, problem: expect.stringContaining('administrator') }); expect(await g.connect(w.admin)).toBe(settings('app')); await w.hub.db.rows('update github_app set sealed=$1', [app])
  // The app was deleted at GitHub.
  const a = g.app!, old = g.grants; await fresh(); g.app = null; expect((await git()).github.problem).toContain('app of JibJarb'); expect((await M.access(r)).notes[0]).toContain('app of JibJarb'); g.app = a; g.grants = old; await fresh(); expect((await git()).github.problem).toBeNull(); M.finish(r)
  await w.admin.ok('DELETE', '/api/git/github/app'); expect(await w.hub.db.rows('select 1 from github_users')).toEqual([]); expect((await git(sam)).github).toMatchObject({ app: false, login: null })
  const told = logged.join('\n') + JSON.stringify(await w.admin.ok('GET', '/api/audit')); expect(told).toContain('github: installations: 502'); expect(told).not.toMatch(/gh[urs]_|cs_[0-9a-f]|PRIVATE KEY|MC4CAQ|Bearer|Basic |conversions/); for (const m of g.minted) expect(told).not.toContain(m.token.slice(4, 30))
}, 180_000)
