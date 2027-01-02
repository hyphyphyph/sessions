// A turn that was cut short by a restart or a crash goes on by itself, within limits.
import { afterAll, beforeAll, expect, test } from 'vitest'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import pg from 'pg'
import { chromium } from 'playwright'
import { procId, runProcesses } from '../packages/daemon/env.ts'
import { sleep, until, world, type World } from './fixture.ts'
let w: World
beforeAll(async () => { w = await world({ machines: ['snotrock'] }) })
afterAll(() => w?.close())
const M = () => w.machines.snotrock!
const turn = (run: string) => { const d = new DatabaseSync(join(M().dir, 'data/daemon.db')); try { return d.prepare('select * from turns where run=?').get(run) as any } finally { d.close() } }
const running = async (id: string, not = '') => (await until('running', async () => { const r = (await w.admin.thread(id)).run; return r?.status === 'running' && r.id !== not && r })).id as string
/** The process of the turn, which also takes the turn of an agent with it. */
const kill = async (run: string) => process.kill((await until('process', () => { const r = turn(run); return r?.pid && procId(r.pid) === r.start && r })).pid, 'SIGKILL')
const said = async (id: string) => (await w.admin.events(id)).flatMap((e) => e.body.type === 'user_message' ? [e.body] : []), ends = async (id: string) => (await w.admin.events(id)).flatMap((e) => e.body.type === 'run_finished' ? [e.body.status] : [])
const allow = async (id: string) => w.admin.ok('POST', `/api/approvals/${(await w.admin.ask(id)).approvalId}`, { decision: 'allow' }), off = async () => { const p = M().proc!; p.kill('SIGKILL'); await until('ended', () => p.signalCode !== null) }

test('a turn whose process was lost goes on with a message that says so', async () => {
  const id = await w.admin.start(await w.target('snotrock'), '!run setsid sleep 60 & sleep 60'); await allow(id); const run = await running(id); await until('children', () => runProcesses(run).length >= 2)
  await kill(run); await running(id, run).catch(() => {}); expect(await w.admin.idle(id)).toBe('completed'); expect(runProcesses(run)).toEqual([])
  const s = await said(id); expect(s).toHaveLength(2); expect(s[1]).toMatchObject({ from: 'restart' }); expect(s[1]!.text).toContain('not from the user'); expect(s[1]!.text).toContain('continue where you stopped'); expect(await ends(id)).toEqual(['interrupted', 'completed'])
  const b = await chromium.launch()
  try {
    const p = await b.newPage({ viewport: { width: 1200, height: 800 } }); p.setDefaultTimeout(8000); await p.goto(w.origin); await p.getByRole('link', { name: /Sign in/ }).click(); await p.getByRole('link', { name: 'Derek McTavish' }).click(); await p.getByRole('link', { name: 'New session' }).first().waitFor(); await p.goto(`${w.origin}/s/${id}`)
    await p.getByText('Continued after a restart').waitFor(); await p.screenshot({ path: join(import.meta.dirname, '../test-results/190-continued.png') })
  } finally { await b.close() }
})
test('after a reboot too, and one that only waited is told what for', async () => {
  const id = await w.admin.start(await w.target('snotrock'), '!say Shall I merge?\n!bg 60000 The tests'), run = await running(id); await until('rests', async () => (await w.admin.thread(id)).run?.background)
  await off(); await kill(run); await w.run('snotrock'); await until('went on', async () => (await said(id)).length === 2); const t = (await said(id))[1]!.text; expect(t).toContain('only waiting for: The tests'); expect(t).toContain('do not decide it for them'); expect(await w.admin.idle(id)).toBe('completed')
})
test('not twice in a row, not after Stop, and not after a long time', async () => {
  const id = await w.admin.start(await w.target('snotrock'), '!sleep 30000'), one = await running(id)
  await off(); await kill(one); await w.run('snotrock'); await until('went on', async () => (await said(id)).length === 2)
  // The simulated agent answers at once, so the second interruption is staged in the database.
  await w.admin.idle(id); const c = new pg.Client({ connectionString: w.cfg.DATABASE_URL }); await c.connect()
  try {
    const long = await w.admin.start(await w.target('snotrock'), '!sleep 30000'), run = await running(long); await c.query(`update runs set client_action_id='restart-staged' where id=$1`, [run]); await kill(run)
    expect(await w.admin.idle(long)).toBe('interrupted'); await sleep(1500); expect(await said(long)).toHaveLength(1); expect((await w.admin.thread(long)).resumes).toBe(false)
    const stop = await w.admin.start(await w.target('snotrock'), '!sleep 30000'), r2 = await running(stop); await c.query('update runs set cancel_requested=true where id=$1', [r2]); await kill(r2)
    expect(await w.admin.idle(stop)).toBe('interrupted'); await sleep(1500); expect(await said(stop)).toHaveLength(1)
    const late = await w.admin.start(await w.target('snotrock'), '!sleep 30000'), r3 = await running(late); await off(); await kill(r3); await until('offline', async () => (await w.admin.thread(late)).run.status === 'unknown'); await c.query(`update machines set last_seen=now() - interval '2 hours'`); await w.run('snotrock')
    expect(await w.admin.idle(late)).toBe('interrupted'); await sleep(1500); expect(await said(late)).toHaveLength(1)
  } finally { await c.end() }
}, 120_000)
test('a follow-up of the user still comes after it, and sub-sessions are not reported as failed', async () => {
  const id = await w.admin.start(await w.target('snotrock'), '!sleep 30000'), run = await running(id); await w.admin.ok('PUT', `/api/threads/${id}/queue`, { text: 'and then this', actionId: 'f-1' }); await kill(run)
  await until('all', async () => (await said(id)).length === 3); expect((await said(id)).map((x) => x.from ?? 'user')).toEqual(['user', 'restart', 'user']); await w.admin.idle(id); expect((await w.admin.thread(id)).pending).toEqual([])
  const up = await w.admin.start(await w.target('snotrock'), `!tool start_subsessions ${JSON.stringify({ tasks: [{ name: 'One', prompt: '!write one.txt 1\n!sleep 30000' }], ignore_uncommitted: true })}`); await allow(up)
  const sub = await until('sub-session', async () => (await w.admin.thread(up)).subs[0]?.threadId), r = await running(sub); await until('file', async () => (await w.admin.events(sub)).some((e) => e.body.type === 'tool_finished')); await kill(r)
  await until('results', async () => (await said(up)).length === 2, 20_000); const s = (await w.admin.thread(up)).subs[0]; expect(s.status).not.toBe('failed'); expect((await said(up))[1]!.text).not.toContain('It failed'); expect((await said(sub)).map((x) => x.from)).toEqual(['parent', 'restart'])
}, 40_000)
