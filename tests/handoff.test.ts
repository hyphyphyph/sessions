import { afterAll, beforeAll, expect, test } from 'vitest'
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Client, git, makeRepo, sleep, until, world, type World } from './fixture.ts'
let w: World
beforeAll(async () => { w = await world({ machines: ['snotrock', 'brainrock'] }); const other = join(w.dir, 'other'); makeRepo(other); await w.addMachine('pandashark', { seed: other }) })
afterAll(() => w?.close())
const S = () => w.machines.snotrock!.repo, B = () => w.machines.brainrock!, trees = (n = 'brainrock') => { const d = join(w.machines[n]!.env.SESSIONS_DATA_DIR!, 'worktrees'); return existsSync(d) ? readdirSync(d).filter((x) => existsSync(join(d, x, 'outboard'))) : [] }
const prep = (id: string, m: string, profileId: string) => w.admin.ok('POST', `/api/threads/${id}/handoffs`, { machineId: w.machines[m]!.id, profileId })
const commit = (h: any, o: object = {}) => w.admin.req('POST', `/api/handoffs/${h.id}/commit`, { confirm: true, context: h.context, untracked: [], text: '', actionId: 'c' + h.id, ...o })
const reset = () => { git(S(), 'reset', '-q', '--hard'); git(S(), 'clean', '-qfdx') }

test('switching Claude login takes the whole conversation along, there and back', async () => {
  reset(); const id = await w.admin.start(await w.target('snotrock'), 'Fix the channel teardown'); await w.admin.idle(id); await w.admin.say(id, 'more'); await w.admin.idle(id)
  const h = await prep(id, 'snotrock', 'work'); expect(h).toMatchObject({ mode: 'native', sameHost: true, blockers: [], context: '', omitted: [], crosses: ['account: Work will receive the whole conversation'] })
  expect((await commit(h, { text: '!env' })).status).toBe(200); expect(await w.admin.idle(id)).toBe('completed')
  const x = await w.admin.text(id); expect(x).toContain('(Work), turn 3. Carried over.'); expect(x).toContain('profiles/work'); expect(x).not.toContain('portable context')
  expect((await w.admin.events(id)).find((e) => e.body.type === 'boundary')!.body).toMatchObject({ mode: 'native', provenance: 'The whole conversation came along.' })
  await w.admin.say(id, 'next'); await w.admin.idle(id); expect(await w.admin.text(id)).toContain('(Work), turn 4. Carried over.') // every later turn has to say so too
  const back = await prep(id, 'snotrock', 'personal'); expect(back.mode).toBe('native'); expect((await commit(back, { text: 'home again' })).status).toBe(200); await w.admin.idle(id)
  expect(await w.admin.text(id)).toContain('(Personal), turn 5. Carried over.') // with what was said on the other login
})
test('a conversation that is not on the machine any more continues from a summary', async () => {
  reset(); const id = await w.admin.start(await w.target('snotrock'), 'Fix the channel teardown'); await w.admin.idle(id)
  const s = join(w.machines.snotrock!.env.SESSIONS_CONFIG_DIR!, 'profiles/personal/sessions'), h = await prep(id, 'snotrock', 'work'); expect(h.mode).toBe('native'); rmSync(s, { recursive: true })
  const r = await commit(h); expect(r.status).toBe(409); expect((await w.admin.thread(id)).label.profile).toBe('Personal')
  const again = await prep(id, 'snotrock', 'work'); expect(again.mode).toBe('portable'); expect(again.context).toContain('Fix the channel teardown'); expect((await commit(again, { text: 'go on' })).status).toBe(200); await w.admin.idle(id); expect(await w.admin.text(id)).toContain('(Work), turn 1. Received the portable context')
})
test('switching to Codex keeps the checkout, starts fresh, and leaves other threads alone', async () => {
  reset(); const other = await w.admin.start(await w.target('brainrock'), '!say other'); await w.admin.idle(other)
  const id = await w.admin.start(await w.target('snotrock'), 'Fix the channel teardown\n!write src/channel.c fixed'); await w.admin.idle(id)
  const h = await prep(id, 'snotrock', 'codex'); expect(h).toMatchObject({ mode: 'portable', sameHost: true, blockers: [] }); expect(h.context).toContain('Fix the channel teardown'); expect(h.context).toContain('src/channel.c'); expect(h.omitted.length).toBeGreaterThan(0)
  expect((await commit(h, { context: h.context + '\nEDITED BY USER', text: '!env\ncontinue' })).status).toBe(200); await w.admin.idle(id)
  const t = await w.admin.thread(id); expect(t.label).toMatchObject({ adapter: 'codex', machine: 'snotrock' }); expect(t.path).toBe(S())
  const x = await w.admin.text(id); expect(x).toContain('(Work), turn 1. Received the portable context'); expect(x).toContain('profiles/codex')
  const b = (await w.admin.events(id)).find((e) => e.body.type === 'boundary')!.body as any; expect(b.context).toContain('EDITED BY USER'); expect(b.provenance).toContain('edited by you')
  expect((await w.admin.thread(other)).label.profile).toBe('Personal')
  await w.admin.say(id, 'next'); await w.admin.idle(id); expect(await w.admin.text(id)).toContain('(Work), turn 2.') // exact native resume
  expect((await commit(h)).status).toBe(200); expect((await w.admin.events(id)).filter((e) => e.body.type === 'boundary')).toHaveLength(1) // idempotent
})
test('moving to Codex on another machine carries the exact edits into a new worktree', async () => {
  reset(); writeFileSync(join(B().repo, 'README.md'), 'dirty destination\n') // must survive untouched
  const id = await w.admin.start(await w.target('snotrock'), 'Fix channel cleanup\n!write src/channel.c one\\ntwo'); await w.admin.idle(id)
  git(S(), 'add', 'src/channel.c'); appendFileSync(join(S(), 'src/channel.c'), 'unstaged line\n'); writeFileSync(join(S(), 'logo.bin'), Buffer.from([0, 1, 2, 255, 0, 7])); git(S(), 'add', 'logo.bin')
  mkdirSync(join(S(), 'tests')); writeFileSync(join(S(), 'tests/channel_test.c'), 'int main(){}\n'); writeFileSync(join(S(), '.env'), 'SECRET=1\n'); mkdirSync(join(S(), 'build')); writeFileSync(join(S(), 'build/out.o'), 'x'); writeFileSync(join(S(), 'note.txt'), 'leave me\n')
  const h = await prep(id, 'brainrock', 'codex'); expect(h.blockers).toEqual([]); expect(h.crosses).toHaveLength(2)
  const un = Object.fromEntries(h.inspection.untracked.map((u: any) => [u.path, u.blocked ?? null])); expect(un).toEqual({ '.env': 'looks like a credential', 'note.txt': null, 'tests/channel_test.c': null })
  expect((await commit(h, { untracked: ['.env'] })).status).toBe(409)
  const h2 = await prep(id, 'brainrock', 'codex'), r = await commit(h2, { untracked: ['tests/channel_test.c'], text: '!run cat src/channel.c && pwd' }); expect([r.status, r.body]).toEqual([200, { ok: true }])
  const t = await w.admin.thread(id); expect(t.label).toMatchObject({ machine: 'brainrock', adapter: 'codex' }); expect(t.path).toContain('/worktrees/')
  const a = await w.admin.ask(id); expect(a.cwd).toBe(t.path); await w.admin.ok('POST', `/api/approvals/${a.approvalId}`, { decision: 'allow' }); expect(await w.admin.idle(id)).toBe('completed')
  for (const args of [['diff', '--cached', '--binary'], ['diff', '--binary']]) expect(git(t.path, ...args)).toBe(git(S(), ...args)) // index state preserved
  expect(readFileSync(join(t.path, 'logo.bin')).equals(readFileSync(join(S(), 'logo.bin')))).toBe(true); expect(existsSync(join(t.path, 'tests/channel_test.c'))).toBe(true)
  for (const f of ['.env', 'note.txt', 'build/out.o']) expect(existsSync(join(t.path, f))).toBe(false)
  expect(readFileSync(join(B().repo, 'README.md'), 'utf8')).toBe('dirty destination\n'); expect(existsSync(join(S(), 'note.txt'))).toBe(true)
  expect((await w.admin.events(id)).some((e) => e.body.type === 'tool_finished' && e.body.output?.includes(t.path))).toBe(true)
  // Losing any machine the thread used hides all of it.
  await w.admin.ok('POST', `/api/machines/${w.machines.snotrock!.id}/access`, { userId: (await w.admin.state()).me.id, allow: false }); expect((await w.admin.req('GET', `/api/threads/${id}/events`)).status).toBe(404)
  await w.admin.ok('POST', `/api/machines/${w.machines.snotrock!.id}/access`, { userId: (await w.admin.state()).me.id, allow: true })
})
test('blockers name the problem and keep the source usable', async () => {
  reset(); const id = await w.admin.start(await w.target('snotrock'), '!write a.txt hello'); await w.admin.idle(id)
  expect((await prep(id, 'pandashark', 'personal')).blockers.join()).toMatch(/not found on the destination/) // a different repository
  git(S(), 'add', '.'); git(S(), 'commit', '-qm', 'only here'); const h = await prep(id, 'brainrock', 'work'); expect(h.blockers.join()).toMatch(/is missing on this machine/); expect((await commit(h)).status).toBe(409)
  git(S(), 'reset', '-q', '--hard', 'HEAD~1'); writeFileSync(join(B().env.SESSIONS_CONFIG_DIR!, 'profiles/work/signed-out'), ''); await w.admin.ok('POST', `/api/machines/${B().id}/check`, {})
  await until('signed out', async () => (await w.admin.state()).machines.find((m: any) => m.id === B().id).inventory.profiles.some((p: any) => p.status === 'signed_out'))
  expect((await prep(id, 'brainrock', 'work')).blockers.join()).toMatch(/jibjarb login work/); rmSync(join(B().env.SESSIONS_CONFIG_DIR!, 'profiles/work/signed-out')); await w.admin.ok('POST', `/api/machines/${B().id}/check`, {})
  expect((await w.admin.thread(id)).label.machine).toBe('snotrock'); expect((await w.admin.say(id, '!say still works')).status).toBe(200); await w.admin.idle(id)
})
test('files changed after the preview stop the transfer, and nothing is left behind', async () => {
  reset(); const id = await w.admin.start(await w.target('snotrock'), '!write README.md changed'); await w.admin.idle(id); const before = trees()
  const h = await prep(id, 'brainrock', 'personal'); appendFileSync(join(S(), 'README.md'), 'late edit\n'); const r = await commit(h); expect(r.status).toBe(409); expect(r.body.error).toMatch(/changed since the preview.*still on snotrock/)
  expect(trees()).toEqual(before); expect((await w.admin.thread(id)).label.machine).toBe('snotrock')
})
test('cancelling during the transfer never activates the target', async () => {
  reset(); const id = await w.admin.start(await w.target('snotrock'), '!write README.md changed'); await w.admin.idle(id); const before = trees()
  const h = await prep(id, 'brainrock', 'personal'), call = w.hub.svc.links.call.bind(w.hub.svc.links)
  w.hub.svc.links.call = (async (m: any, k: any, p: any, t: any) => { const v = await call(m, k, p, t); if (k === 'handoff.prepare') await w.admin.ok('POST', `/api/handoffs/${h.id}/cancel`, {}); return v }) as any
  const r = await commit(h, { text: 'go' }); w.hub.svc.links.call = call as any
  expect(r.status).toBe(409); expect(r.body.error).toMatch(/cancelled/); await until('cleaned', () => trees().length === before.length)
  expect((await w.admin.thread(id)).label.machine).toBe('snotrock'); expect((await w.admin.events(id)).some((e) => e.body.type === 'boundary')).toBe(false)
})
test('handoff waits for the running turn, and only to machines you may use', async () => {
  reset(); const id = await w.admin.start(await w.target('snotrock'), '!sleep 900'); expect((await w.admin.req('POST', `/api/threads/${id}/handoffs`, { machineId: B().id, profileId: 'work' })).status).toBe(409); await w.admin.idle(id)
  const sam = await new Client(w.origin).login('sam'), u = (await sam.state()).me.id; await w.admin.ok('POST', `/api/machines/${w.machines.snotrock!.id}/access`, { userId: u, allow: true, direct: true })
  const mine = await sam.start(await w.target('snotrock'), '!say x'); await sam.idle(mine); expect((await sam.req('POST', `/api/threads/${mine}/handoffs`, { machineId: B().id, profileId: 'work' })).status).toBe(404); await sleep(0)
})
test('a slow earlier preview does not cancel the one the user is looking at', async () => {
  reset(); const id = await w.admin.start(await w.target('snotrock'), '!say x'); await w.admin.idle(id); const links = w.hub.svc.links, call = links.call.bind(links); let release = () => {}, reached = () => {}
  const gate = new Promise<void>((r) => { release = r }), waiting = new Promise<void>((r) => { reached = r }); links.call = (async (m: any, k: any, p: any, t: any) => { const v = await call(m, k, p, t); if (k === 'handoff.check') { reached(); await gate } return v }) as any
  try { const slow = prep(id, 'brainrock', 'personal'); await waiting; const h = await prep(id, 'snotrock', 'work'); release(); await slow; expect((await commit(h)).status).toBe(200) } finally { release(); links.call = call as any }
  expect((await w.admin.thread(id)).label).toMatchObject({ machine: 'snotrock', profile: 'Work' })
})
