// Prompts that start sessions at set times, once, on each chosen machine.
import { afterAll, beforeAll, expect, test } from 'vitest'
import { chromium, type Browser } from 'playwright'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { nextRun } from '../packages/hub/schedule.ts'
import type { ScheduleRule } from '../packages/protocol/index.ts'
import { Client, sleep, until, world, type World } from './fixture.ts'
let w: World, b: Browser, project = ''
const errors: string[] = [], shots = join(import.meta.dirname, '../test-results')
beforeAll(async () => { w = await world({ machines: ['snotrock', 'brainrock'] }); b = await chromium.launch(); mkdirSync(shots, { recursive: true }); const t = await w.target('snotrock'); project = (await w.admin.ok('POST', '/api/projects', { machineId: t.machineId, checkoutId: t.checkoutId })).id }, 60_000)
afterAll(async () => { await b?.close(); await w?.close() })
const S = () => w.machines.snotrock!, B = () => w.machines.brainrock!, at = (machineId: string, x: object = {}) => ({ machineId, profileId: null, model: null, ...x })
/** Half a day away, so that nothing is ever due by itself while this runs. */
const FAR = `${String((Number(new Date().toLocaleString('en-GB', { timeZone: 'Europe/Berlin', hour: '2-digit' })) + 12) % 24).padStart(2, '0')}:00`
const make = (x: object = {}) => ({ projectId: project, name: 'Check', prompt: '!say hello', rule: { kind: 'days', days: [0, 1, 2, 3, 4, 5, 6], time: FAR }, zone: 'Europe/Berlin', targets: [at(S().id)], permission: null, tidy: true, enabled: true, ...x })
const add = async (x: object = {}) => (await w.admin.ok('POST', '/api/schedules', make(x))).id as string, get = async (id: string) => (await w.admin.state()).schedules.find((s: any) => s.id === id), due = (id: string, ago = 0) => w.hub.db.rows(`update schedules set next_at=now()-$2*interval '1 minute' where id=$1`, [id, ago])
const ran = (id: string, n = 1) => until('ran', async () => { const s = await get(id); return s.runs.length >= n && s.runs.every((r: any) => r.status !== 'pending' && !['dispatching', 'running'].includes(r.outcome)) && s }), drop = (id: string) => w.admin.ok('DELETE', `/api/schedules/${id}`)

test('the next time, also when the clocks change', () => {
  const t = (s: string) => Date.parse(s), next = (r: ScheduleRule, after: string, zone = 'Europe/Berlin') => new Date(nextRun(r, zone, t(after))).toISOString().slice(0, 16), daily = (time: string, days = [0, 1, 2, 3, 4, 5, 6]): ScheduleRule => ({ kind: 'days', days, time })
  expect(next(daily('09:00'), '2027-01-01T07:59:00Z')).toBe('2027-01-01T08:00'); expect(next(daily('09:00'), '2027-01-01T08:00:00Z')).toBe('2027-01-02T08:00'); expect(next(daily('09:00', [1]), '2027-01-04T08:00:00Z')).toBe('2027-01-11T08:00'); expect(next(daily('09:00', [1, 2, 3, 4, 5]), '2027-01-01T12:00:00Z')).toBe('2027-01-04T08:00')
  expect(next(daily('00:30'), '2027-01-01T23:00:00Z')).toBe('2027-01-01T23:30'); expect(next(daily('09:00'), '2027-01-01T20:00:00Z', 'Asia/Tokyo')).toBe('2027-01-02T00:00'); expect(next(daily('09:00'), '2027-01-01T00:00:00Z', 'America/Los_Angeles')).toBe('2027-01-01T17:00')
  // Forward on 28 March at 02:00, back on 31 October at 03:00.
  expect(next(daily('09:00'), '2027-03-27T08:00:00Z')).toBe('2027-03-28T07:00'); expect(next(daily('02:30'), '2027-03-27T12:00:00Z')).toBe('2027-03-28T01:30'); expect(next(daily('02:30'), '2027-03-28T01:30:00Z')).toBe('2027-03-29T00:30')
  expect(next(daily('02:30'), '2027-10-30T12:00:00Z')).toBe('2027-10-31T00:30'); expect(next(daily('02:30'), '2027-10-31T00:30:00Z')).toBe('2027-11-01T01:30')
  const h = (every: 1 | 4, minute = 0): ScheduleRule => ({ kind: 'hours', every, minute }); expect(next(h(4, 15), '2027-01-01T07:15:00Z')).toBe('2027-01-01T11:15'); expect(next(h(1), '2027-01-01T22:59:59Z')).toBe('2027-01-01T23:00')
  for (const zone of ['Europe/Berlin', 'America/New_York', 'Asia/Kolkata', 'Australia/Lord_Howe', 'UTC']) for (const r of [h(1), h(4, 30), daily('02:15'), daily('23:59', [0])]) { let a = t('2027-01-01T00:00:00Z'); while (a < t('2028-01-01T00:00:00Z')) { const n = nextRun(r, zone, a); expect(n > a && n - a <= 8 * 864e5).toBe(true); a = Math.max(n, a + 47 * 36e5) } }
})

test('a due schedule starts one session on every machine, with its settings', async () => {
  const id = await add({ targets: [at(S().id, { profileId: 'work', model: 'sim-large' }), at(B().id)], permission: 'edits', prompt: '!say on time' }); expect((await get(id)).nextAt).toBeGreaterThan(Date.now()); await due(id); const s = await ran(id, 2)
  expect(s.runs).toHaveLength(2); expect(s.nextAt).toBeGreaterThan(Date.now()); const t = (await w.admin.state()).threads; expect(t).toHaveLength(2)
  expect(t.find((x: any) => x.target.machineId === S().id)).toMatchObject({ title: 'Check', projectId: project, permission: 'edits', scheduled: true, target: { profileId: 'work', model: 'sim-large' } }); expect(t.find((x: any) => x.target.machineId === B().id)).toMatchObject({ projectId: project, path: B().repo }); expect(await w.admin.text(t[0].id)).toContain('on time')
  await sleep(2500); expect((await get(id)).runs).toHaveLength(2) // and no more
  // The previous sessions are archived, except one that was continued.
  await w.admin.say(t.find((x: any) => x.target.machineId === B().id).id, '!say thanks'); await w.admin.idle(t.find((x: any) => x.target.machineId === B().id).id); await w.admin.ok('POST', `/api/schedules/${id}/run`, {}); await ran(id, 4)
  const left = (await w.admin.state()).threads.filter((x: any) => !x.archived); expect(left.filter((x: any) => x.target.machineId === S().id)).toHaveLength(1); expect(left.filter((x: any) => x.target.machineId === B().id)).toHaveLength(2); await drop(id); expect((await w.admin.state()).threads).toHaveLength(4)
}, 40_000)

test('busy, offline, paused, late, and a hub that restarts', async () => {
  // Another session works in the folder: it waits, then starts.
  const long = await w.admin.start(await w.target('snotrock'), '!sleep 2500\n!say done'), id = await add(); await due(id); await until('waits', async () => /working in this checkout/.test((await get(id)).runs[0]?.error ?? '')); await w.admin.idle(long); expect((await ran(id)).runs).toMatchObject([{ status: 'started', outcome: 'completed' }])
  // Offline, with the hub restarting in between: once, when the machine is back.
  B().proc!.kill('SIGTERM'); await until('offline', async () => !(await w.admin.state()).machines.find((m: any) => m.id === B().id).online); const off = await add({ targets: [at(B().id)] }); await due(off); await until('waits', async () => /offline/.test((await get(off)).runs[0]?.error ?? ''))
  await w.restartHub(); await w.run('brainrock'); expect((await ran(off)).runs).toMatchObject([{ status: 'started' }]); await sleep(1500); expect((await get(off)).runs).toHaveLength(1)
  // Much too late is not run. Paused never is.
  const late = await add(); await due(late, 90); expect((await ran(late)).runs).toMatchObject([{ status: 'failed', threadId: null, error: 'The hub was not running at that time.' }]); const paused = await add({ enabled: false }); await due(paused); await sleep(1500); expect((await get(paused)).runs).toEqual([])
  for (const x of [id, off, late, paused]) await drop(x)
}, 40_000)

test('only for the owner, and only where they may work', async () => {
  const bad = async (x: object, status: number) => expect((await w.admin.req('POST', '/api/schedules', make(x))).status, JSON.stringify(x)).toBe(status), uuid = '00000000-0000-4000-8000-000000000000'
  await bad({ name: ' ' }, 400); await bad({ prompt: '' }, 400); await bad({ targets: [] }, 400); await bad({ targets: [at(S().id), at(S().id)] }, 400); await bad({ zone: 'Mars/Base' }, 400); await bad({ rule: { kind: 'days', days: [], time: '09:00' } }, 400); await bad({ rule: { kind: 'days', days: [1], time: '24:00' } }, 400); await bad({ rule: { kind: 'hours', every: 5, minute: 0 } }, 400); await bad({ targets: [at(uuid)] }, 404); await bad({ targets: [at(S().id, { profileId: 'nope' })] }, 409); await bad({ targets: [at(S().id, { model: 'sim-large' })] }, 400); await bad({ projectId: uuid }, 404)
  const id = await add(), sam = await new Client(w.origin).login('sam'); expect((await sam.state()).schedules).toEqual([]); for (const [m, p, x] of [['PUT', '', make()], ['DELETE', '', undefined], ['POST', '/run', {}]] as const) expect((await sam.req(m, `/api/schedules/${id}${p}`, x)).status, m + p).toBe(404); expect((await sam.req('POST', '/api/schedules', make())).status).toBe(404)
  // Access that was taken away ends it.
  const me = (await w.admin.state()).me.id; await w.admin.ok('POST', `/api/machines/${S().id}/access`, { userId: me, allow: false }); await w.hub.db.rows('update schedules set next_at=now() where id=$1', [id]); expect((await ran(id)).runs).toMatchObject([{ status: 'failed', threadId: null }]); await w.admin.ok('POST', `/api/machines/${S().id}/access`, { userId: me, allow: true }); await drop(id)
  expect((await w.admin.ok('GET', '/api/audit')).map((a: any) => a.action)).toEqual(expect.arrayContaining(['schedule.created', 'schedule.deleted']))
})

test('made, run, paused and deleted in the browser', async () => {
  const open = async (phone: boolean) => {
    const p = await (await b.newContext({ timezoneId: 'Europe/Berlin', viewport: phone ? { width: 390, height: 844 } : { width: 1280, height: 900 }, colorScheme: phone ? 'light' : 'dark', hasTouch: phone, isMobile: phone, reducedMotion: 'reduce' })).newPage(); p.setDefaultTimeout(6000); p.on('pageerror', (e) => errors.push(e.message)); p.on('console', (m) => { if (['error', 'warning'].includes(m.type()) && !/40[19]|ERR_/.test(m.text())) errors.push(m.text()) })
    await p.goto(w.origin); await p.getByRole('link', { name: /Sign in/ }).click(); await p.getByRole('link', { name: 'Derek McTavish' }).click(); await p.getByRole('link', { name: 'New session' }).or(p.getByRole('button', { name: 'Open sessions' })).first().waitFor(); if (phone) await p.getByRole('button', { name: 'Open sessions' }).tap(); await p.getByRole('link', { name: /^Schedules/ }).click(); await p.getByRole('heading', { name: 'Schedules', level: 2 }).waitFor(); return p
  }
  const p = await open(false), sheet = p.getByRole('dialog'); await p.getByText('No schedules yet.').waitFor(); await p.getByRole('button', { name: 'New schedule' }).click(); await sheet.getByLabel('Name').fill('Morning check'); await sheet.getByLabel('Prompt').fill('!say good morning'); expect(await sheet.getByRole('button', { name: 'Save' }).isEnabled()).toBe(true)
  await sheet.getByRole('button', { name: 'Friday' }).click(); await sheet.getByLabel('Time').fill('07:30'); await sheet.getByText('brainrock', { exact: true }).click(); await sleep(150); await p.screenshot({ path: join(shots, '110-schedule-form.png') }); await sheet.getByRole('button', { name: 'Save' }).click(); await sheet.waitFor({ state: 'detached' })
  const card = p.getByRole('region', { name: 'Morning check' }); await card.getByText(/Mon, Tue, Wed, Thu at 07:30 · next/).waitFor(); await card.getByRole('button', { name: 'Run now' }).click(); await until('both completed', async () => (await card.getByText(/· Completed$/).count()) === 2); await sleep(150); await p.screenshot({ path: join(shots, '111-schedules.png') })
  await card.getByRole('button', { name: 'Pause' }).click(); await card.getByText(/paused$/).waitFor(); await card.getByRole('button', { name: 'Edit Morning check' }).click(); expect(await sheet.getByLabel('Time').inputValue()).toBe('07:30'); await sheet.getByLabel('Repeats').click(); await p.getByRole('option', { name: 'Every few hours' }).click(); await sheet.getByRole('button', { name: 'Save' }).click(); await card.getByText(/Every hour at :00 · paused/).waitFor(); await card.getByRole('link', { name: 'Open' }).first().click(); await p.waitForURL(/\/s\//); await p.locator('.md').getByText('good morning').waitFor(); await p.context().close()
  const m = await open(true); await m.getByText(/Every hour/).waitFor(); await sleep(250); await m.screenshot({ path: join(shots, '112-schedules-phone.png') }); expect(await m.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true); await m.getByRole('button', { name: 'Edit Morning check' }).tap(); await sleep(250); await m.screenshot({ path: join(shots, '113-form-phone.png') }); await m.getByRole('button', { name: 'Delete' }).tap(); await m.getByRole('button', { name: 'Confirm: delete' }).tap(); await m.getByText('No schedules yet.').waitFor(); await m.context().close(); expect(errors).toEqual([])
}, 40_000)
