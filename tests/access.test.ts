import { afterAll, beforeAll, expect, test } from 'vitest'
import { randomUUID, createHash } from 'node:crypto'
import { statSync } from 'node:fs'
import { join } from 'node:path'
import { Client, sleep, until, world, type World } from './fixture.ts'
let w: World, sam: Client, first: { code: string; fingerprint: string }
beforeAll(async () => { w = await world({ hub: { CLAIMS_REFRESH_SECONDS: '1' } }); first = await w.addMachine('snotrock'); await w.addMachine('brainrock'); sam = await new Client(w.origin).login('sam') })
afterAll(() => w?.close())
const grant = (m: string, b: object) => w.admin.ok('POST', `/api/machines/${w.machines[m]!.id}/access`, b)
const uid = async (n: string) => (await w.admin.ok('GET', `/api/machines/${w.machines.snotrock!.id}/access`)).users.find((u: any) => u.name.startsWith(n)).id

test('a second identity sees nothing and guessed IDs look nonexistent', async () => {
  const id = await w.admin.start(await w.target('snotrock'), '!say private words'); await w.admin.idle(id)
  const s = await sam.state()
  expect(s.machines).toEqual([]); expect(s.threads).toEqual([]); expect(s.me.isAdmin).toBe(false)
  const m = w.machines.snotrock!.id
  for (const [me, p, b] of [['GET', `/api/threads/${id}/events`], ['GET', `/api/threads/${id}/diff`], ['GET', `/api/threads/${id}/export`], ['PATCH', `/api/threads/${id}`, { title: 'x' }], ['POST', `/api/threads/${id}/stop`, {}], ['POST', `/api/threads/${id}/messages`, { text: 'hi', actionId: 'a1' }],
    ['POST', `/api/threads/${id}/handoffs`, { machineId: m, profileId: 'work' }], ['POST', '/api/threads', { target: await w.target('snotrock'), text: 'x', actionId: 'a2' }], ['POST', `/api/machines/${m}/check`, {}], ['GET', `/api/machines/${m}/access`], ['DELETE', `/api/machines/${m}`], ['POST', '/api/enrollments/lookup', { code: 'ABCDEFGH' }], ['GET', '/api/audit'], ['POST', `/api/approvals/${randomUUID()}`, { decision: 'allow' }]] as [string, string, any][])
    expect([p, (await sam.req(me, p, b)).status]).toEqual([p, 404])
  const k = sam.socket(); await k.open(); k.sub(id)
  await until('removed', () => k.msgs.some((x) => x.t === 'removed')); expect(k.events()).toEqual([]); k.ws.close()
})
test('administration alone does not reveal transcripts', async () => {
  await grant('snotrock', { userId: await uid('Sam'), allow: true, direct: true })
  const id = await sam.start(await w.target('snotrock'), '!say sams secret'); await sam.idle(id)
  expect((await w.admin.req('GET', `/api/threads/${id}/events`)).status).toBe(404)
  expect((await w.admin.state()).threads.some((t: any) => t.id === id)).toBe(false)
})
test('requests without a session, CSRF token or matching origin are refused', async () => {
  expect((await new Client(w.origin).req('GET', '/api/state')).status).toBe(401)
  expect((await w.admin.req('POST', '/api/threads', {}, { 'x-csrf-token': 'no' })).status).toBe(403)
  expect((await w.admin.req('POST', '/api/threads', {}, { origin: 'https://evil.example' })).status).toBe(403)
  const bad = w.admin.socket({ origin: 'https://evil.example' }); await until('refused', () => bad.refused === 403)
  const anon = new Client(w.origin).socket(); await until('refused', () => anon.refused === 401)
})
test('enrollment codes are single use, expire, and bind the fingerprint', async () => {
  expect((await w.admin.req('POST', '/api/enrollments/lookup', { code: first.code })).status).toBe(404)
  expect((await w.admin.req('POST', '/api/enrollments/approve', { code: first.code, fingerprint: first.fingerprint })).status).toBe(410)
  const e = await (await fetch(w.origin + '/api/enroll', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'x', credentialHash: createHash('sha256').update('s').digest('hex') }) })).json()
  expect((await w.admin.req('POST', '/api/enrollments/approve', { code: e.code, fingerprint: 'AAAA' })).status).toBe(410)
  await w.hub.db.rows("update enrollments set expires_at=now()-interval '1 second' where machine_id is null")
  expect((await w.admin.req('POST', '/api/enrollments/approve', { code: e.code, fingerprint: e.fingerprint })).status).toBe(410)
})
test('machine credentials are private, hashed at the hub, and never on a command line', async () => {
  const m = w.machines.snotrock!, f = join(m.env.SESSIONS_CONFIG_DIR!, 'credential')
  expect(statSync(f).mode & 0o777).toBe(0o600)
  const secret = (await import('node:fs')).readFileSync(f, 'utf8')
  expect(JSON.stringify(await w.hub.db.rows('select * from machines'))).not.toContain(secret)
  expect(m.log).not.toContain(secret)
})
test('revocation closes open sockets, cancels approvals and stops the run', async () => {
  const u = await uid('Sam'); await grant('brainrock', { userId: u, allow: true, direct: true })
  const id = await sam.start(await w.target('brainrock'), '!run sleep 30 && touch must-not-exist'), a = await sam.ask(id)
  const k = sam.socket(); await k.open(); k.sub(id); await until('stream', () => k.events().length > 1)
  await grant('brainrock', { userId: u, allow: false })
  await until('removed', () => k.msgs.some((x) => x.t === 'removed' && x.threadId === id)); const seen = k.events().length
  expect((await sam.req('POST', `/api/approvals/${a.approvalId}`, { decision: 'allow' })).status).toBe(404)
  expect((await sam.req('GET', `/api/threads/${id}/events`)).status).toBe(404)
  expect((await sam.state()).machines.some((m: any) => m.id === w.machines.brainrock!.id)).toBe(false)
  await until('stopped', async () => (await w.hub.db.one('select status from runs where thread_id=$1', [id])).status === 'cancelled')
  await sleep(200); expect(k.events().length).toBe(seen); k.ws.close()
  await grant('brainrock', { userId: u, allow: true }); expect((await sam.events(id)).length).toBeGreaterThan(1) // hidden, not deleted
})
test('group membership is reconciled from fresh claims while a session is open', async () => {
  const alex = await new Client(w.origin).login('alex'); expect((await alex.state()).machines).toEqual([])
  await grant('snotrock', { group: 'devs', allow: true }); expect((await alex.state()).machines).toHaveLength(1); await grant('snotrock', { userId: await uid('Alex'), direct: true })
  const id = await alex.start(await w.target('snotrock'), '!sleep 20000'); await until('running', async () => (await alex.thread(id)).run)
  w.accounts.alex!.groups = []
  await until('group access removed', async () => !(await alex.state()).machines.length, 15_000)
  await until('stopped', async () => (await w.hub.db.one('select status from runs where thread_id=$1', [id])).status === 'cancelled')
})
test('signing out ends live connections at once', async () => {
  const c = await new Client(w.origin).login('sam'), k = c.socket(); await k.open()
  await c.ok('POST', '/auth/logout', {}); await until('closed', () => k.code === 4401)
  expect((await c.req('GET', '/api/state')).status).toBe(401)
})
test('a disconnected machine cannot return and its work is quarantined', async () => {
  const id = await w.admin.start(await w.target('brainrock'), '!sleep 20000'); await until('running', async () => (await w.admin.thread(id))?.run?.status === 'running')
  await w.admin.ok('DELETE', `/api/machines/${w.machines.brainrock!.id}`)
  expect(await w.admin.idle(id)).toBe('quarantined')
  await until('daemon told', () => w.machines.brainrock!.log.includes('disconnected by an administrator'))
  expect((await w.admin.say(id, 'more')).status).toBe(404)
  expect((await w.admin.events(id)).length).toBeGreaterThan(0)
})
