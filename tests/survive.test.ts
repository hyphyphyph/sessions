// Turns go on while the daemon is restarted, updated or killed, and nothing of a turn outlives it.
import { afterAll, beforeAll, expect, test } from 'vitest'
import { spawn } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { connect } from 'node:net'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { procId, runProcesses } from '../packages/daemon/env.ts'
import { sleep, until, world, type World } from './fixture.ts'
let w: World
beforeAll(async () => { w = await world({ machines: ['snotrock', 'brainrock'] }) })
afterAll(() => w?.close())
type Name = 'snotrock' | 'brainrock'
const M = (n: Name = 'snotrock') => w.machines[n]!, db = <T>(f: (d: DatabaseSync) => T, n?: Name) => { const d = new DatabaseSync(join(M(n).dir, 'data/daemon.db')); d.exec('pragma busy_timeout=5000'); try { return f(d) } finally { d.close() } }
const down = async (sig: NodeJS.Signals, n?: Name) => { const p = M(n).proc!; p.kill(sig); await until('daemon ended', () => p.exitCode !== null || p.signalCode !== null) }
const row = (run: string, n?: Name) => db((d) => d.prepare('select * from turns where run=?').get(run), n) as any, alive = (r: any) => !!r?.pid && procId(r.pid) === r.start
const running = async (id: string) => (await until('running', async () => { const r = (await w.admin.thread(id)).run; return r?.status === 'running' && r })).id as string
const finished = async (id: string) => (await w.admin.events(id)).flatMap((e) => e.body.type === 'run_finished' ? [e.body.status] : []), count = (f: string, n?: Name) => existsSync(join(M(n).repo, f)) ? readFileSync(join(M(n).repo, f), 'utf8').split('\n').length - 1 : 0
const allow = async (id: string, nth = 1) => w.admin.ok('POST', `/api/approvals/${(await w.admin.ask(id, nth)).approvalId}`, { decision: 'allow' })
/** Nothing of the turn is left: no process, no record of one, no socket. */
const clean = async (run: string, r: any, n?: Name) => { await until('cleaned up', () => !alive(r) && !runProcesses(run).length && !row(run, n)); expect(readdirSync(join(M(n).dir, 'data'))).not.toContain(r.sock) }

test('a turn goes on through a killed daemon, loses and repeats nothing, and ends cleanly', async () => {
  const id = await w.admin.start(await w.target('snotrock'), '!say before\n!run echo x >> once.txt; sleep 2; echo y >> once.txt\n!say one two three four five six\n!say after'); await allow(id)
  const run = await running(id), r = await until('recorded', () => { const r = row(run); return alive(r) && r }); await until('command', () => count('once.txt') === 1)
  await down('SIGKILL'); expect(alive(r)).toBe(true); await until('offline', async () => (await w.admin.thread(id)).run.status === 'unknown')
  await w.run('snotrock'); expect(await w.admin.idle(id)).toBe('completed'); expect((await w.admin.thread(id)).lastStatus).toBe('completed')
  const t = await w.admin.text(id); for (const x of ['before', 'one two three four five six', 'after']) expect(t.split(x)).toHaveLength(2)
  expect(count('once.txt')).toBe(2); expect(await finished(id)).toEqual(['completed']); await clean(run, r)
})
test('what ends while no daemon runs is reported later', async () => {
  const id = await w.admin.start(await w.target('snotrock'), '!sleep 1200\n!say finished alone'), run = await running(id), r = row(run)
  await down('SIGTERM'); await until('ended alone', () => !alive(r)); await w.run('snotrock')
  expect(await w.admin.idle(id)).toBe('completed'); expect(await w.admin.text(id)).toContain('finished alone'); expect(await finished(id)).toEqual(['completed']); await clean(run, r)
})
test('approvals, permissions, replies and Stop still reach it after a restart', async () => {
  const id = await w.admin.start(await w.target('snotrock'), '!run echo a >> after.txt\n!run echo b >> after.txt\n!bg 60000 Server'); const a = await w.admin.ask(id), run = await running(id), r = row(run)
  await down('SIGTERM'); await w.run('snotrock'); await running(id); expect((await w.admin.thread(id)).waiting).toBe(true)
  await w.admin.ok('POST', `/api/approvals/${a.approvalId}`, { decision: 'allow' }); await w.admin.ask(id, 2); expect(count('after.txt')).toBe(1)
  await w.admin.ok('PUT', `/api/threads/${id}/permission`, { permission: 'all' }); await until('rests', async () => (await w.admin.thread(id)).run?.background); expect(count('after.txt')).toBe(2)
  await down('SIGKILL'); await w.run('snotrock'); await running(id); await w.admin.ok('PUT', `/api/threads/${id}/queue`, { text: 'hello again', actionId: 'q-1' }); await until('reply', async () => (await w.admin.text(id)).includes('Heard: hello again'))
  const other = await w.admin.start({ ...(await w.target('snotrock')), checkoutId: 'home' }, '!run sleep 50'); await allow(other); const run2 = await running(other), r2 = row(run2); await until('child', () => runProcesses(run2).length)
  await down('SIGTERM'); await w.run('snotrock'); await running(other)
  for (const x of [id, other]) await w.admin.ok('POST', `/api/threads/${x}/stop`, {})
  expect(await w.admin.idle(other)).toBe('cancelled'); expect(await w.admin.idle(id)).toBe('completed'); await clean(run, r); await clean(run2, r2)
})
test('a daemon that dies at any moment of a start neither loses a turn nor starts it twice', async () => {
  const t = await w.target('brainrock')
  for (const [i, ms] of [0, 15, 40, 80, 150, 250, 400].entries()) {
    const sent = w.admin.start(t, `!sleep 300\n!write moment-${i}.txt x\n!say done-${i}`, 'moment-' + i).catch((e) => { if (!/offline\. Nothing was sent/.test(e.message)) throw e }); await sleep(ms); await down('SIGKILL', 'brainrock'); const id = await sent; await w.run('brainrock')
    if (!id) { expect(count(`moment-${i}.txt`, 'brainrock')).toBe(0); continue } // the hub had already noticed, on a busy machine
    const end = await w.admin.idle(id); expect(await finished(id)).toHaveLength(1); expect(['completed', 'rejected']).toContain(end)
    // Rejected means that it never arrived, so nothing may have happened.
    expect(count(`moment-${i}.txt`, 'brainrock')).toBe(end === 'completed' ? 1 : 0); expect((await w.admin.text(id)).split('done-' + i)).toHaveLength(end === 'completed' ? 2 : 1)
  }
  expect(db((d) => d.prepare('select * from turns').all(), 'brainrock')).toEqual([])
}, 120_000)
test('a turn tells each daemon that connects to look at the journal', async () => {
  // Otherwise what was written just before the connection was accepted stays there, and a turn that then waits for an approval looks dead.
  const id = await w.admin.start(await w.target('snotrock'), '!run true'); await w.admin.ask(id); const run = await running(id), s = connect(join(M().dir, 'data', row(run).sock)); let out = ''; s.on('data', (d) => out += d)
  try { await until('told', () => out.includes('"new"'), 3000) } finally { s.destroy() }
  await allow(id); expect(await w.admin.idle(id)).toBe('completed')
})
test('leftovers of an ended turn are stopped, and nothing else', async () => {
  const id = await w.admin.start(await w.target('snotrock'), '!say x'); await w.admin.idle(id); const run = (await w.admin.events(id)).find((e) => e.runId)!.runId!
  await down('SIGTERM')
  const go = (env: Record<string, string>) => spawn('sleep', ['77'], { env: { PATH: process.env.PATH!, ...env }, detached: true, stdio: 'ignore' }), data = join(M().dir, 'data')
  const left = go({ SESSIONS_OWNER: data, SESSIONS_RUN_ID: run }), unknown = go({ SESSIONS_OWNER: data, SESSIONS_RUN_ID: 'never-recorded' }), foreign = go({ SESSIONS_OWNER: '/somewhere/else', SESSIONS_RUN_ID: run + 'x' }), plain = go({})
  try {
    await w.run('snotrock'); await until('stopped', () => [left, unknown].every((p) => p.signalCode !== null)); await sleep(300); expect([foreign, plain].map((p) => p.signalCode)).toEqual([null, null])
  } finally { for (const p of [left, unknown, foreign, plain]) p.kill('SIGKILL') }
})
test('without a daemon for too long, a turn ends itself and all it started', async () => {
  M('brainrock').env.SESSIONS_ALONE_MS = '3000'; await down('SIGTERM', 'brainrock'); await w.run('brainrock')
  const id = await w.admin.start(await w.target('brainrock'), '!run setsid sleep 60 & sleep 60'); await allow(id); const run = await running(id), r = row(run, 'brainrock'); await until('children', () => runProcesses(run).length >= 2)
  await down('SIGKILL', 'brainrock'); await sleep(700); expect(alive(r)).toBe(true); await until('gone', () => !alive(r) && !runProcesses(run).length)
  await w.run('brainrock'); await until('reported', async () => (await finished(id))[0] === 'interrupted'); await clean(run, r, 'brainrock')
})
