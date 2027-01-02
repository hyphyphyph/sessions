// Sessions and schedules in the home directory of a machine, without a project.
import { afterAll, beforeAll, expect, test } from 'vitest'
import { chromium, type Browser } from 'playwright'
import { existsSync, mkdirSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { Client, git, sleep, until, world, type World } from './fixture.ts'
let w: World, b: Browser
const errors: string[] = [], shots = join(import.meta.dirname, '../test-results')
beforeAll(async () => { w = await world({ machines: ['snotrock', 'brainrock'] }); b = await chromium.launch(); mkdirSync(shots, { recursive: true }) }, 60_000)
afterAll(async () => { await b?.close(); await w?.close() })
const S = () => w.machines.snotrock!, B = () => w.machines.brainrock!, free = (m: { id: string }, profileId = 'personal') => ({ machineId: m.id, checkoutId: 'home', profileId })
/** As if the daemon were one from before this existed, until the returned function is called. */
const forget = async (id: string) => { const [m] = await w.hub.db.rows('select inventory from machines where id=$1', [id]); await w.hub.db.rows(`update machines set inventory=inventory-'home' where id=$1`, [id]); return () => w.hub.db.rows('update machines set inventory=$2 where id=$1', [id, m!.inventory]) }

test('works in the home directory, several at once, and belongs to no project', async () => {
  const one = await w.admin.start(free(S()), '!sleep 1500\n!say first'), two = await w.admin.start(free(S()), '!write notes.txt hello\n!say second'), three = await w.admin.start(await w.target('snotrock'), '!say in the project')
  await w.admin.idle(two); expect((await w.admin.thread(one)).run).toBeTruthy() // the other was not in the way
  for (const id of [one, two, three]) expect(await w.admin.idle(id)).toBe('completed'); expect(existsSync(join(S().dir, 'notes.txt'))).toBe(true)
  expect(await w.admin.thread(two)).toMatchObject({ project: null, projectId: null, path: realpathSync(S().dir), branch: null, target: { checkoutId: 'home' } }); expect((await w.admin.thread(three)).project).toBe('Outboard'); expect((await w.admin.state()).projects).toHaveLength(1)
  expect((await w.admin.say(two, '!say again')).status).toBe(200); await w.admin.idle(two); expect(await w.admin.text(two)).toContain('turn 2')
  // Home may itself be a repository. It is still not listed or compared as one.
  git(S().dir, 'init', '-q'); expect(await w.admin.ok('GET', `/api/threads/${two}/diff`)).toMatchObject({ files: [], head: null }); expect((await w.admin.ok('GET', `/api/machines/${S().id}/files?checkout=home&q=notes`)).files).toEqual([])
  expect((await w.admin.ok('GET', '/api/state?q=second')).threads.map((t: any) => t.id)).toContain(two)
  // Two turns in one project still exclude each other.
  const t = await w.target('snotrock'), busy = await w.admin.start(t, '!sleep 800'); expect((await w.admin.req('POST', '/api/threads', { target: t, text: 'x', actionId: 'clash-0001' })).status).toBe(409); await w.admin.idle(busy)
}, 40_000)

test('continues with another login, and on another machine without its files', async () => {
  const id = await w.admin.start(free(S()), '!say one'); await w.admin.idle(id); const move = (m: { id: string }, profileId: string) => w.admin.ok('POST', `/api/threads/${id}/handoffs`, { machineId: m.id, profileId, model: null })
  const go = async (h: any, text = '!say moved') => { await w.admin.ok('POST', `/api/handoffs/${h.id}/commit`, { confirm: true, context: h.context, untracked: [], text, actionId: 'move-' + h.id }); return w.admin.idle(id) }
  const same = await move(S(), 'work'); expect(same).toMatchObject({ blockers: [], sameHost: true }); expect(await go(same)).toBe('completed')
  const other = await move(B(), 'personal'); expect(other).toMatchObject({ blockers: [], sameHost: false, inspection: null, destination: realpathSync(B().dir) }); expect(other.context).toContain('no files came along'); expect(await go(other)).toBe('completed')
  expect(await w.admin.thread(id)).toMatchObject({ projectId: null, path: realpathSync(B().dir), target: { machineId: B().id, checkoutId: 'home' } }); expect((await w.admin.events(id)).filter((e) => e.body.type === 'boundary').at(-1)!.body).toMatchObject({ files: 0, provenance: expect.stringContaining('No files were moved.') })
}, 40_000)

test('a schedule without a project, beside other work, and only where it is allowed', async () => {
  const make = (x: object = {}) => ({ projectId: null, name: 'Disk check', prompt: '!say fine', rule: { kind: 'hours', every: 1, minute: 0 }, zone: 'UTC', targets: [S(), B()].map((m) => ({ machineId: m.id, profileId: null, model: null })), permission: null, tidy: true, enabled: true, ...x })
  const long = await w.admin.start(free(S()), '!sleep 2500'), id = (await w.admin.ok('POST', '/api/schedules', make())).id, get = async () => (await w.admin.state()).schedules.find((s: any) => s.id === id); expect(await get()).toMatchObject({ project: null, projectId: null }); await w.hub.db.rows('update schedules set next_at=now() where id=$1', [id])
  const s = await until('both ran', async () => { const s = await get(); return s.runs.length === 2 && s.runs.every((r: any) => r.outcome === 'completed') && s }); expect((await w.admin.thread(long)).run).toBeTruthy(); for (const r of s.runs) expect(await w.admin.thread(r.threadId)).toMatchObject({ title: 'Disk check', projectId: null, scheduled: true, target: { checkoutId: 'home' } }); await w.admin.idle(long)
  const sam = await new Client(w.origin).login('sam'); expect((await sam.req('POST', '/api/schedules', make())).status).toBe(404); expect((await sam.req('POST', '/api/threads', { target: free(S()), text: 'x', actionId: 'sam-00001' })).status).toBe(404); expect((await w.admin.req('POST', '/api/projects', { machineId: S().id, checkoutId: 'home' })).status).toBe(409)
  const back = await forget(B().id), old = await w.admin.req('POST', '/api/threads', { target: free(B()), text: 'x', actionId: 'old-00001' }); expect(old.status).toBe(409); expect(JSON.stringify(old.body)).toContain('Update the daemon on brainrock'); expect((await w.admin.req('POST', '/api/schedules', make())).status).toBe(409); await back(); await w.admin.ok('DELETE', `/api/schedules/${id}`)
}, 40_000)

test('chosen in the browser, on desktop and phone', async () => {
  const open = async (phone: boolean) => {
    const p = await (await b.newContext({ timezoneId: 'Europe/Berlin', viewport: phone ? { width: 390, height: 844 } : { width: 1280, height: 900 }, colorScheme: phone ? 'light' : 'dark', hasTouch: phone, isMobile: phone, reducedMotion: 'reduce' })).newPage(); p.setDefaultTimeout(6000); p.on('pageerror', (e) => errors.push(e.message)); p.on('console', (m) => { if (['error', 'warning'].includes(m.type()) && !/40[19]|ERR_/.test(m.text())) errors.push(m.text()) })
    await p.goto(w.origin); await p.getByRole('link', { name: /Sign in/ }).click(); await p.getByRole('link', { name: 'Derek McTavish' }).click(); await p.getByRole('link', { name: 'New session' }).or(p.getByRole('button', { name: 'Open sessions' })).first().waitFor(); await p.goto(w.origin + '/new'); await p.getByRole('heading', { name: 'What are we working on?' }).waitFor(); return p
  }
  const p = await open(false), none = p.getByRole('button', { name: /^On this machine/ }), box = p.getByRole('combobox', { name: 'Message' }), group = p.getByRole('group', { name: 'No project' }); await none.click(); expect(await none.getAttribute('aria-pressed')).toBe('true'); expect(await box.getAttribute('placeholder')).toBe('What should be done on brainrock?')
  await sleep(150); await p.screenshot({ path: join(shots, '120-no-project.png') }); await box.fill('!say tidy home'); await p.getByRole('button', { name: 'Send' }).click(); await p.waitForURL(/\/s\//); await p.locator('.md').getByText('tidy home').waitFor(); await group.getByText('!say tidy home').waitFor(); expect(await p.getByRole('button', { name: 'Show changes' }).count()).toBe(0); await p.locator('header small').getByText(/^No project · brainrock/).waitFor(); await p.screenshot({ path: join(shots, '121-no-project-session.png') })
  // Remembered as the last choice. The plus in the sidebar chooses it outright, a project in the list replaces it.
  await p.getByRole('link', { name: 'New session', exact: true }).click(); await until('remembered', async () => (await none.getAttribute('aria-pressed')) === 'true'); await p.getByRole('option').first().click(); expect(await none.getAttribute('aria-pressed')).toBe('false'); expect(await box.getAttribute('placeholder')).toBe('What should be done in Outboard?'); await p.getByRole('link', { name: 'Start a session without a project' }).click(); await until('chosen', async () => (await none.getAttribute('aria-pressed')) === 'true')
  await p.getByRole('link', { name: /^Schedules/ }).click(); await p.getByRole('button', { name: 'New schedule' }).click(); const sheet = p.getByRole('dialog'); await sheet.getByLabel('Name').fill('Updates'); await sheet.getByLabel('Prompt').fill('!say up to date'); await sheet.getByLabel('Project').click(); await p.getByRole('option', { name: /^No project/ }).click(); await sheet.getByText('brainrock', { exact: true }).waitFor(); await sleep(150); await p.screenshot({ path: join(shots, '122-no-project-schedule.png') }); await sheet.getByRole('button', { name: 'Save' }).click(); await sheet.waitFor({ state: 'detached' })
  const card = p.getByRole('region', { name: 'Updates' }); await card.getByText(/^No project, on/).waitFor(); await card.getByRole('button', { name: 'Run now' }).click(); await card.getByText(/· Completed$/).waitFor(); await card.getByRole('button', { name: 'Edit Updates' }).click(); expect(await sheet.getByLabel('Project').innerText()).toContain('No project'); await p.context().close()
  const m = await open(true); await m.getByRole('button', { name: /^On this machine/ }).tap(); await sleep(200); await m.screenshot({ path: join(shots, '123-no-project-phone.png') }); expect(await m.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true); await m.context().close(); expect(errors).toEqual([])
}, 120_000)
