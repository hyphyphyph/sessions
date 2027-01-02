// Accounts at GitLab, Forgejo and Gitea, against stand-ins for them.
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest'
import { requests } from '../packages/daemon/furnish.ts'
import { Db } from '../packages/hub/db.ts'
import { bases, Forges, sshOf } from '../packages/hub/forges.ts'
import { place } from '../packages/hub/outside.ts'
import type { ForgeKind } from '../packages/protocol/index.ts'
import { Client, world, type World } from './fixture.ts'
import { startForge, type FakeForge } from './forges.ts'

const KEY = 'ssh-ed25519 AAAAone jibjarb', NEXT = 'ssh-ed25519 AAAAtwo jibjarb', ALL = { login: 'ann', may: ['list', 'keys'] }
let w: World, db: Db, F: Forges, me: { id: string; isAdmin: boolean }, sam: typeof me; const host = {} as Record<ForgeKind, FakeForge>, logged: string[] = [], KINDS = ['gitlab', 'forgejo', 'gitea'] as const
beforeAll(async () => {
  vi.spyOn(console, 'error').mockImplementation((...a) => { logged.push(a.join(' ')) })
  w = await world(); db = new Db(w.cfg.DATABASE_URL); me = { id: (await w.admin.state()).me.id, isAdmin: true }; sam = { id: (await (await new Client(w.origin).login('sam')).state()).me.id, isAdmin: false }
  for (const k of KINDS) host[k] = await startForge(k)
}, 120_000)
afterAll(async () => { for (const f of Object.values(host)) f.close(); await db?.pool.end(); await w?.close() })
beforeEach(async () => { await db.rows('delete from forges'); F = new Forges(w.cfg, db); logged.length = 0; for (const f of Object.values(host)) { f.trouble = null; f.most = 100; f.totals = true; f.closed = false; f.keys.length = f.calls.length = 0; f.repos = []; f.tokens.clear(); f.tokens.set('tok-all', ALL).set('tok-list', { login: 'ann', may: ['list'] }).set('tok-none', { login: 'ann', may: [] }).set('tok-bea', { login: 'bea', may: ['list', 'keys'] }) } })
const no = async (p: Promise<unknown>) => { const e: any = await p.then(() => { throw new Error('it worked') }, (e) => e); expect(e.status, e.stack).toBeDefined(); return e.message as string }

describe.each(KINDS)('%s', (kind) => {
  const add = (token = 'tok-all', who = me, key = KEY) => F.connect(who, { url: host[kind].url, token }, key)
  test('an address and a token are enough: it is recognized, gets the key, and lists the repositories', async () => {
    const f = host[kind]; f.repos = [{ name: 'ann/old', at: 1e12 }, { name: 'crew/deep/new', at: 2e12, push: true, public: true }, { name: 'bob/look', at: 1.5e12, push: false }, { name: 'ann/gone', archived: true }]
    const id = await add(' tok-all\n'), [v] = await F.view(me.id, KEY); expect(v).toEqual({ id, kind, url: f.url, login: 'ann', ssh: expect.stringMatching(/^localhost:\d+$/), keyed: true, endsAt: kind === 'gitlab' ? Date.parse('2027-02-01') : null, problem: null })
    expect(f.keys).toMatchObject([{ login: 'ann', title: expect.stringMatching(/^JibJarb localhost \w{6}$/) }]); expect(f.calls.filter((c) => c.path.endsWith('/version')).map((c) => c.token)).toEqual([null, null])
    expect((await F.list(me.id, id, '')).map((r) => [r.name, r.push, r.private])).toEqual([['crew/deep/new', true, false], ['bob/look', false, true], ['ann/old', true, true]]); expect((await F.list(me.id, id, 'OLD')).map((r) => r.url)).toEqual([expect.stringMatching(/^ssh:\/\/git@localhost:\d+\/ann\/old\.git$/)])
    const [row] = await db.rows('select sealed from forges'); expect(row.sealed).not.toContain('tok-all'); expect(JSON.stringify(await db.rows('select * from audit'))).not.toContain('tok-all')
  })
  test('a new key takes the place of the old one, and disconnecting takes it out', async () => {
    const f = host[kind], id = await add(); await F.rekey(me.id, NEXT); expect(f.keys.map((k) => k.key.split(' ')[1])).toEqual(['AAAAtwo']); expect(await F.view(me.id, NEXT)).toMatchObject([{ keyed: true }])
    expect(await add()).toBe(id); expect(f.keys.map((k) => k.key.split(' ')[1])).toEqual(['AAAAone']) // connected again: the same entry
    await no(F.disconnect(sam.id, id).then(() => F.list(sam.id, id, ''))); expect(f.keys.length).toBe(1)
    f.trouble = null; await F.disconnect(me.id, id); expect(f.keys).toEqual([]); expect(await F.view(me.id, KEY)).toEqual([])
  })
  test('a token that may only list is fine, and the key is then added by hand', async () => {
    const f = host[kind], id = await add('tok-list'); expect(await F.view(me.id, KEY)).toMatchObject([{ keyed: false, problem: null }]); expect(await no(F.key(me.id, id, KEY))).toMatch(/by hand/)
    f.keys.push({ id: 99, login: 'ann', title: 'mine', key: KEY + ' x' }); await add(); expect(await F.view(me.id, KEY)).toMatchObject([{ keyed: true }]); expect(f.keys.length).toBe(1)
  })
  test('another account at the same address: the key moves there', async () => { const f = host[kind]; await add(); await add('tok-bea'); expect(f.keys).toMatchObject([{ login: 'bea' }]); expect(await F.view(me.id, KEY)).toMatchObject([{ login: 'bea', keyed: true }]) })
  test('a key that is in use elsewhere, a bad token, and one that may do nothing are told', async () => {
    const f = host[kind]; f.keys.push({ id: 98, login: 'bea', title: 'x', key: KEY }); const id = await add(); expect(await no(F.key(me.id, id, KEY))).toMatch(/another account/)
    expect(await no(add('tok-wrong'))).toMatch(/does not accept the token/); expect(await no(add('tok-none'))).toMatch(/at least read/); expect(await no(add('a b'))).toMatch(/does not look like an access token/)
    f.tokens.delete('tok-all'); expect(await F.view(me.id, KEY)).toMatchObject([{ problem: expect.stringMatching(/does not accept the token/) }])
  })
  test('all pages are read, also if the host gives fewer than asked for or does not say how many there are', async () => {
    const f = host[kind]; f.most = 7; f.repos = Array.from({ length: 40 }, (_, i) => ({ name: `ann/r${i}`, at: 1e12 + i })); const id = await add()
    expect((await F.list(me.id, id, '')).length).toBe(40); f.totals = false; F = new Forges(w.cfg, db); expect((await F.list(me.id, id, '')).map((r) => r.name)).toEqual(Array.from({ length: 40 }, (_, i) => `ann/r${39 - i}`))
  })
  test('a host in trouble says so, tells no secrets, and the next try works', async () => {
    const f = host[kind]; f.repos = [{ name: 'ann/a' }]; const id = await add()
    for (const t of ['down', 'html', 'redirect', 'limit'] as const) { f.trouble = t; const e = await no(F.list(me.id, id, '')); expect(e).not.toContain('tok-'); expect((await F.view(me.id, KEY))[0]!.problem).toBeTruthy() }
    expect(f.calls.some((c) => c.redirected)).toBe(false); expect(logged.join()).not.toContain('tok-'); f.trouble = null; expect((await F.list(me.id, id, '')).length).toBe(1)
  })
})

test('a host in a folder, the address of a page there, and a closed one', async () => {
  const f = await startForge('gitea', '/git'); f.tokens.set('tok-all', ALL); try { await F.connect(me, { url: f.url + '/ann/boat', token: 'tok-all' }, KEY); expect(await F.view(me.id, KEY)).toMatchObject([{ url: f.url, kind: 'gitea' }]) } finally { f.close() }
  await F.connect(me, { url: host.gitlab.url + '/ann/boat/-/issues?x=1#y', token: 'tok-all' }, KEY); host.gitea.closed = true; await F.connect(me, { url: host.gitea.url, token: 'tok-all' }, KEY); expect((await F.view(me.id, KEY)).map((v) => [v.url, v.kind])).toContainEqual([host.gitlab.url, 'gitlab'])
})
test('only an administrator opens the private network, and nobody the addresses of the cloud', async () => {
  const url = host.forgejo.url, one = (url: string, who = sam) => no(F.connect(who, { url, token: 'tok-all' }, KEY))
  for (const u of [url, url.replace('localhost', '127.0.0.1'), url.replace('localhost', '[::1]'), url.replace('localhost', '0x7f.1'), url.replace('localhost', '[::ffff:127.0.0.1]')]) expect(await one(u), u).toMatch(/private network/)
  for (const u of ['http://169.254.169.254', 'http://0.0.0.0:1', 'http://[::ffff:169.254.169.254]']) expect(await one(u, me), u).toMatch(/does not connect to this address/)
  expect(host.forgejo.calls).toEqual([]); await F.connect(me, { url, token: 'tok-all' }, KEY); await F.connect(sam, { url, token: 'tok-bea' }, NEXT); expect(host.forgejo.keys.length).toBe(2); expect(await one(host.gitea.url)).toMatch(/private network/)
  expect(await one('ftp://x.example')).toMatch(/Enter the address/); expect(await one('http://93.184.215.14')).toMatch(/https/); expect(await one(w.origin, me)).toMatch(/does not look like/)
})
test('a changed SESSION_SECRET is told, and connecting again helps', async () => {
  const f = host.gitlab, id = await F.connect(me, { url: f.url, token: 'tok-all' }, KEY); F = new Forges({ ...w.cfg, SESSION_SECRET: 'another-secret-another-secret-another' }, db); expect(await F.view(me.id, KEY)).toMatchObject([{ problem: expect.stringMatching(/SESSION_SECRET/) }]); expect(await no(F.list(me.id, id, ''))).toMatch(/SESSION_SECRET/)
  await F.connect(me, { url: f.url, token: 'tok-all' }, KEY); expect(await F.view(me.id, KEY)).toMatchObject([{ id, problem: null, keyed: true }])
})
test('disconnected while the key is being added: it does not stay there', async () => {
  const f = host.gitea, id = await F.connect(me, { url: f.url, token: 'tok-all' }, ''); expect(f.keys).toEqual([]); const q = F.key(me.id, id, KEY); await vi.waitFor(() => expect(f.calls.some((c) => c.method === 'POST')).toBe(true), { interval: 1 }); await Promise.allSettled([q, F.disconnect(me.id, id)]); expect(f.keys).toEqual([])
})
test('over the requests of the hub: the key of the user goes there, a new one follows, and others see nothing', async () => {
  const f = host.forgejo, other = await new Client(w.origin).login('sam'); f.repos = [{ name: 'ann/boat' }]; const { id } = await w.admin.ok('POST', '/api/git/hosts', { url: f.url, token: 'tok-all' }), v = await w.admin.ok('GET', '/api/git'); expect(v.hosts).toMatchObject([{ id, kind: 'forgejo', keyed: true }]); expect(f.keys.map((k) => k.key)).toEqual([v.publicKey]); expect(JSON.stringify(v)).not.toContain('tok-all')
  const next = (await w.admin.ok('POST', '/api/git/key')).publicKey; expect(next).not.toBe(v.publicKey); expect(f.keys.map((k) => k.key)).toEqual([next]); expect((await w.admin.ok('GET', `/api/git/hosts/${id}/repos?q=boat`)).repos).toMatchObject([{ name: 'ann/boat' }]); await w.admin.ok('POST', `/api/git/hosts/${id}/key`)
  expect((await other.req('GET', `/api/git/hosts/${id}/repos`)).status).toBe(404); expect((await other.req('POST', `/api/git/hosts/${id}/key`)).status).toBe(404); await other.ok('DELETE', '/api/git/hosts/' + id); expect((await other.ok('GET', '/api/git')).hosts).toEqual([]); expect(f.keys.length).toBe(1)
  await w.admin.ok('DELETE', '/api/git/hosts/' + id); expect(f.keys).toEqual([]); expect((await w.admin.req('POST', '/api/git/hosts', { url: '', token: '' })).status).toBe(400)
})
test('agents are told how to open requests, for the hosts there are', () => {
  expect(requests(['git@github.com:a/b.git', 'https://tangled.org/a/b'])).toBe(''); const a = requests(['git@gitlab.com:a/b.git']), b = requests(['https://codeberg.org/a/b']), c = requests(['ssh://git@git.corp.example:2222/a/b']); expect(a).toContain('merge_request.create'); expect(a).not.toContain('refs/for'); expect(b).toContain('refs/for'); expect(b).not.toContain('merge_request'); expect(c).toContain('At git.corp.example '); expect(c).toContain('refs/for'); expect(c).toContain('merge_request')
})
test('addresses', () => {
  expect(bases('codeberg.org')).toEqual(['https://codeberg.org']); expect(bases(' https://a.example/git/ ')).toEqual(['https://a.example/git', 'https://a.example']); for (const x of ['', 'https://u:p@a.example', 'javascript:alert(1)', 'https://']) expect(bases(x), x).toEqual([])
  expect(['git@gitlab.com:a/b.git', 'ssh://git@h.example:2222/a/b', 'ssh://git@h.example:22/a/b', 'https://x/y'].map(sshOf)).toEqual(['gitlab.com', 'h.example:2222', 'h.example', null])
  expect(['10.1.2.3', '192.168.1.1', '100.64.0.1', 'fd12::1', '::1', '::ffff:10.0.0.1', '64:ff9b::a00:1'].map(place)).toEqual(Array(7).fill('near')); expect(['169.254.169.254', 'fe80::1', '::', '0.0.0.0', '64:ff9b::a9fe:a9fe', 'fd00:ec2::254', '100.100.100.200', '255.255.255.255'].map(place)).toEqual(Array(8).fill('never')); expect(['1.1.1.1', '2606:4700::1', '64:ff9b::101:101'].map(place)).toEqual(Array(3).fill('open'))
})
