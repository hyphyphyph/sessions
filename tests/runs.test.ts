import { afterAll, beforeAll, expect, test } from 'vitest'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { runProcesses } from '../packages/daemon/env.ts'
import { sleep, until, world, type World } from './fixture.ts'
let w: World
beforeAll(async () => { w = await world({ machines: ['snotrock'], proxy: true, approvalTtl: 4000 }) })
afterAll(() => w?.close())
const count = (n: string) => { const f = join(w.machines.snotrock!.repo, n); return existsSync(f) ? readFileSync(f, 'utf8').split('\n').length - 1 : 0 }
const finished = async (id: string) => (await w.admin.events(id)).filter((e) => e.body.type === 'run_finished').length

test('streams in order, and a reattached client replays without gaps or repeats', async () => {
  const k = w.admin.socket(); await k.open()
  const id = await w.admin.start(await w.target('snotrock'), '!say one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen\n!sleep 600\n!say end'); k.sub(id)
  await until('some output', () => k.events().some((e) => e.body.type === 'text')); const seen = k.events(); k.ws.terminate()
  const j = w.admin.socket(); await j.open(); j.sub(id, seen.at(-1)!.seq)
  await until('finished', () => j.events().some((e) => e.body.type === 'run_finished'))
  const seq = [...seen, ...j.events()].map((e) => e.seq); expect(seq).toEqual(seq.map((_, i) => i + 1))
  expect((await w.admin.events(id)).map((e) => e.seq)).toEqual(seq)
  expect((await w.admin.events(id)).filter((e) => e.body.type === 'user_message')).toHaveLength(1); j.ws.close()
})
test('two Claude logins run at once with separate directories and no inherited keys', async () => {
  // Separate checkouts are required, so the second login uses a second registered clone.
  const m = w.machines.snotrock!, { git } = await import('./fixture.ts'), other = join(m.dir, 'second'); git(m.dir, 'clone', '-q', m.repo, other)
  w.sessions(m.env, 'project', 'add', other); m.proc!.kill('SIGTERM'); await until('stopped', () => m.proc!.exitCode !== null)
  await w.run('snotrock')
  const inv = (await w.admin.state()).machines[0].inventory, [c1, c2] = [m.repo, other].map((p) => inv.checkouts.find((c: any) => c.path === p).id), id = m.id
  const [a, b] = await Promise.all([w.admin.start({ machineId: id, checkoutId: c1, profileId: 'personal' }, '!env\n!sleep 1200'), w.admin.start({ machineId: id, checkoutId: c2, profileId: 'work' }, '!env\n!sleep 1200')])
  await until('both running', async () => (await w.admin.thread(a)).run && (await w.admin.thread(b)).run)
  await Promise.all([w.admin.idle(a), w.admin.idle(b)]); const [x, y] = [await w.admin.text(a), await w.admin.text(b)]
  expect(x).toContain('profiles/personal'); expect(x).toContain('keys:none'); expect(y).toContain('profiles/work'); expect(y).not.toContain('profiles/personal')
})
test('one writer per thread and per checkout, and a resent message runs once', async () => {
  const t = await w.target('snotrock'), id = await w.admin.start(t, '!run echo x >> once.txt', 'a-dup'); expect(await w.admin.start(t, '!run echo x >> once.txt', 'a-dup')).toBe(id)
  expect((await w.admin.say(id, 'again')).status).toBe(409)
  expect((await w.admin.req('POST', '/api/threads', { target: t, text: 'x', actionId: 'a-other' })).body.error).toMatch(/Another session/)
  const a = await w.admin.ask(id), r = await Promise.all([1, 2, 3, 4].map((i) => w.admin.req('POST', `/api/approvals/${a.approvalId}`, { decision: i % 2 ? 'allow' : 'deny' })))
  expect(r.map((x) => x.status).sort()).toEqual([200, 410, 410, 410]) // the first device wins
  await w.admin.idle(id); const won = r[0]!.status === 200 || r[2]!.status === 200; expect(count('once.txt')).toBe(won ? 1 : 0)
  const s = await Promise.all([1, 2, 3].map(() => w.admin.say(id, '!say hi', 'a-same'))); expect(s.some((x) => x.status === 200)).toBe(true); await w.admin.idle(id)
  expect((await w.admin.events(id)).filter((e) => e.body.type === 'user_message')).toHaveLength(2)
})
test('approvals expire and cannot be answered later', async () => {
  const id = await w.admin.start(await w.target('snotrock'), '!run echo x >> expired.txt'), a = await w.admin.ask(id)
  expect(a.cwd).toBe(w.machines.snotrock!.repo); expect(a.command).toBe('echo x >> expired.txt')
  await w.admin.idle(id); expect((await w.admin.req('POST', `/api/approvals/${a.approvalId}`, { decision: 'allow' })).status).toBe(410); expect(count('expired.txt')).toBe(0)
})
test('stop ends detached child processes too', async () => {
  const id = await w.admin.start(await w.target('snotrock'), '!run setsid sh -c "sleep 60" & sleep 60'), a = await w.admin.ask(id)
  await w.admin.ok('POST', `/api/approvals/${a.approvalId}`, { decision: 'allow' }); const run = (await w.admin.thread(id)).run.id
  await until('children', () => runProcesses(run).length >= 2); await w.admin.ok('POST', `/api/threads/${id}/stop`, {})
  expect(await w.admin.idle(id)).toBe('cancelled'); expect(runProcesses(run)).toEqual([])
})
test('hub restart mid-stream loses and repeats nothing', async () => {
  const id = await w.admin.start(await w.target('snotrock'), '!say before\n!run echo x >> restart.txt\n!sleep 1500\n!say after'), a = await w.admin.ask(id)
  await w.admin.ok('POST', `/api/approvals/${a.approvalId}`, { decision: 'allow' })
  await w.restartHub(async () => { await sleep(700) }); expect(await w.admin.idle(id)).toBe('completed')
  expect(await w.admin.text(id)).toContain('after'); expect(count('restart.txt')).toBe(1); expect(await finished(id)).toBe(1)
})
test('a lost acknowledgment after dispatch never launches a second run', async () => {
  w.proxy!.arm('cut-after', 'run.start')
  const id = await w.admin.start(await w.target('snotrock'), '!sleep 300\n!say only-once'); expect(w.proxy!.hits).toBe(1)
  expect(await w.admin.idle(id)).toBe('completed'); expect((await w.admin.text(id)).split('only-once')).toHaveLength(2); expect(await finished(id)).toBe(1)
  await until('back', async () => (await w.admin.state()).machines[0].online)
})
test('a message that never arrived is reported as not run', async () => {
  const before = w.proxy!.hits; w.proxy!.arm('drop-before', 'run.start')
  const id = await w.admin.start(await w.target('snotrock'), '!say never'); expect(w.proxy!.hits).toBe(before + 1)
  expect(await w.admin.idle(id)).toBe('rejected'); expect((await w.admin.events(id)).some((e) => e.body.type === 'notice' && e.body.code === 'not_received')).toBe(true); expect(await w.admin.text(id)).toBe('')
})
test('an offline machine is unknown, not completed, and refuses new work', async () => {
  await until('online', async () => (await w.admin.state()).machines[0].online)
  const id = await w.admin.start(await w.target('snotrock'), '!sleep 1200\n!say survived'); w.proxy!.down(true)
  await until('unknown', async () => (await w.admin.thread(id)).run?.status === 'unknown'); expect((await w.admin.say(id, 'x')).status).toBe(409)
  await sleep(1500); expect((await w.admin.thread(id)).run.status).toBe('unknown'); w.proxy!.down(false)
  expect(await w.admin.idle(id)).toBe('completed'); expect(await w.admin.text(id)).toContain('survived')
})
test('a killed daemon reports interrupted work and leaves nothing running', async () => {
  const id = await w.admin.start(await w.target('snotrock'), '!run sleep 60'), a = await w.admin.ask(id); await w.admin.ok('POST', `/api/approvals/${a.approvalId}`, { decision: 'allow' })
  const run = (await w.admin.thread(id)).run.id; await until('child', () => runProcesses(run).length > 0)
  w.machines.snotrock!.proc!.kill('SIGKILL'); await until('offline', async () => !(await w.admin.state()).machines[0].online)
  await until('unknown', async () => (await w.admin.thread(id)).run.status === 'unknown'); await w.run('snotrock')
  expect(await w.admin.idle(id)).toBe('interrupted'); expect(runProcesses(run)).toEqual([])
})
test('unregistered targets are refused, and usage limits never switch logins', async () => {
  const t = await w.target('snotrock')
  for (const bad of [{ checkoutId: '/etc' }, { checkoutId: 'nope' }, { profileId: 'nope' }, { model: 'gpt-imaginary' }]) expect((await w.admin.req('POST', '/api/threads', { target: { ...t, ...bad }, text: 'x', actionId: 'b' + Math.random() })).status).toBeGreaterThanOrEqual(400)
  const id = await w.admin.start(t, '!limit'); expect(await w.admin.idle(id)).toBe('failed')
  const x = await w.admin.thread(id); expect(x.target.profileId).toBe('personal'); expect((await w.admin.events(id)).find((e) => e.body.type === 'notice')!.body).toMatchObject({ code: 'limit', resetsAt: expect.any(Number) })
})
test('login and project changes apply without a restart or disturbing a running turn', async () => {
  const m = w.machines.snotrock!, { git } = await import('./fixture.ts'), extra = join(m.dir, 'extra'), conf = join(m.env.SESSIONS_CONFIG_DIR!, 'config.json'), pid = m.proc!.pid
  const inv = async () => (await w.admin.state()).machines.find((x: any) => x.id === m.id).inventory
  git(m.dir, 'clone', '-q', m.repo, extra)
  const id = await w.admin.start(await w.target('snotrock', 'work'), '!sleep 5000\n!say survived'); await until('running', async () => (await w.admin.thread(id)).run)
  w.sessions(m.env, 'project', 'add', extra); w.sessions(m.env, 'profile', 'add', 'late', '--adapter', 'claude', '--simulated'); w.sessions(m.env, 'profile', 'remove', 'work')
  const now = await until('reloaded', async () => { const i = await inv(); return i.checkouts.some((c: any) => c.path === extra) && i.profiles.find((p: any) => p.id === 'late')?.status === 'ready' && !i.profiles.some((p: any) => p.id === 'work') && i })
  expect((await w.admin.thread(id)).run).toBeTruthy()
  const other = await w.admin.start({ machineId: m.id, checkoutId: now.checkouts.find((c: any) => c.path === extra).id, profileId: 'late' }, '!say hello'); expect(await w.admin.idle(other)).toBe('completed')
  expect(await w.admin.idle(id)).toBe('completed'); expect(await w.admin.text(id)).toContain('survived')
  const good = readFileSync(conf, 'utf8'); writeFileSync(conf, '{ broken'); await until('rejected', () => m.log.includes('Ignored an invalid config.json'))
  expect((await inv()).checkouts.some((c: any) => c.path === extra)).toBe(true); writeFileSync(conf, good)
  expect(m.proc!.pid).toBe(pid); expect(m.proc!.exitCode).toBeNull()
})
