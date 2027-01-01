// Projects are found on the machine, created from the browser, and chosen on the new-session page.
import { afterAll, beforeAll, expect, test } from 'vitest'
import { chromium, type Browser, type Page } from 'playwright'
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Client, git, makeRepo, sleep, until, world, type World } from './fixture.ts'
let w: World, b: Browser
const errors: string[] = [], shots = join(import.meta.dirname, '../test-results')
beforeAll(async () => { w = await world({ machines: ['snotrock', 'brainrock'] }); b = await chromium.launch(); mkdirSync(shots, { recursive: true }) }, 60_000)
afterAll(async () => { await b?.close(); await w?.close() })
const M = () => w.machines.snotrock!, list = async (c = w.admin): Promise<any[]> => (await c.state()).machines.find((m: any) => m.id === M().id).inventory.checkouts
const scan = () => w.admin.ok('POST', `/api/machines/${M().id}/projects/scan`, {}), create = (name: unknown, c = w.admin, into?: unknown) => c.req('POST', `/api/machines/${M().id}/projects`, { name, in: into }), browse = (path: string, c = w.admin) => c.req('GET', `/api/machines/${M().id}/folders?path=${encodeURIComponent(path)}`)
const names = async () => (await list()).map((c) => c.path.slice(M().dir.length + 1)).sort()

test('repositories in the projects folder are found, and nothing else', async () => {
  const d = M().dir
  makeRepo(join(d, 'website')); makeRepo(join(d, 'code/engine')); makeRepo(join(d, 'code/deep/er')); makeRepo(join(d, '.hidden/x')); makeRepo(join(d, 'node_modules/y')); mkdirSync(join(d, 'plain')); symlinkSync(join(d, 'website'), join(d, 'link'))
  makeRepo(join(d, 'website/nested')); await scan(); await until('found', async () => (await names()).includes('website'))
  expect(await names()).toEqual(['code/engine', 'outboard', 'website']) // the registered one is listed once, under its own label
  expect((await list()).find((c) => c.path === M().repo).project).toBe('Outboard'); const site = (await list()).find((c) => c.project === 'website'); expect(site).toMatchObject({ branch: 'main', worktree: false, activeAt: expect.any(Number) })
  // The id survives a restart and registering the same folder.
  M().proc!.kill('SIGTERM'); await until('stopped', () => M().proc!.exitCode !== null); await w.run('snotrock'); w.sessions(M().env, 'project', 'add', join(d, 'website'), '--label', 'Site')
  await until('renamed', async () => (await list()).some((c) => c.project === 'Site')); expect((await list()).find((c) => c.project === 'Site').id).toBe(site.id)
  const id = await w.admin.start({ ...await w.target('snotrock'), checkoutId: (await list()).find((c) => c.path.endsWith('code/engine')).id }, '!say hi'); expect(await w.admin.idle(id)).toBe('completed'); expect((await w.admin.thread(id)).project).toBe('engine')
})

test('a project is created by name only, inside the folder, by those with access', async () => {
  const r = await create('My game'); expect(r.status).toBe(200); expect(git(join(M().dir, 'My game'), 'rev-parse', '--is-inside-work-tree')).toBe('true'); expect((await list()).find((c) => c.id === r.body.checkoutId)).toMatchObject({ project: 'My game' }) // listed before the answer arrives
  for (const bad of ['../out', 'a/b', '.config', '-x', '', ' ', 'a\nb', 'x'.repeat(101), '..', null, '/etc/x']) expect((await create(bad)).status, String(bad)).toBe(400)
  const again = await create('plain'); expect(again.status).toBe(502); expect(again.body.error).toMatch(/already exists/); expect(existsSync(join(M().dir, 'plain/.git'))).toBe(false)
  const sam = await new Client(w.origin).login('sam'); expect((await create('sneaky', sam)).status).toBe(404); expect((await sam.req('POST', `/api/machines/${M().id}/projects/scan`, {})).status).toBe(404); expect(existsSync(join(M().dir, 'sneaky'))).toBe(false)
  // Work before the first commit runs and shows up as changes.
  const id = await w.admin.start({ ...await w.target('snotrock'), checkoutId: r.body.checkoutId }, '!write a.txt hello'); await w.admin.idle(id)
  expect((await w.admin.ok('GET', `/api/threads/${id}/diff`)).files).toMatchObject([{ path: 'a.txt', additions: 1 }]); git(join(M().dir, 'My game'), 'add', '.'); expect((await w.admin.ok('GET', `/api/threads/${id}/diff`)).files).toMatchObject([{ path: 'a.txt', additions: 1 }])
})

test('folders are browsed one at a time, and nothing outside, hidden, linked or inside a project', async () => {
  const d = M().dir; mkdirSync(join(d, 'code/games/2d'), { recursive: true }); symlinkSync('/etc', join(d, 'code/escape'))
  const top = (await browse('')).body.folders; expect(top).toContainEqual({ name: 'website', repo: true }); expect(top).toContainEqual({ name: 'code', repo: false }); expect(top.map((f: any) => f.name)).not.toEqual(expect.arrayContaining(['link'])); expect(top.some((f: any) => /^\.|node_modules/.test(f.name))).toBe(false)
  expect((await browse('code')).body.folders).toEqual([{ name: 'deep', repo: false }, { name: 'engine', repo: true }, { name: 'games', repo: false }])
  for (const bad of ['..', 'code/../..', '/etc', '.hidden', 'code//games', 'code/', './code']) { expect((await browse(bad)).status, bad).toBe(400); expect((await create('x', w.admin, bad)).status, bad).toBe(400) }
  for (const bad of ['link', 'code/escape', 'website', 'website/nested', 'missing']) { expect((await browse(bad)).status, bad).toBe(502); expect((await create('x', w.admin, bad)).status, bad).toBe(502) }
  expect(existsSync(join(d, 'website/x'))).toBe(false); const sam = await new Client(w.origin).login('sam'); expect((await browse('', sam)).status).toBe(404)
  // New folders follow the same rules.
  const add = (name: unknown, into: unknown, c = w.admin) => c.req('POST', `/api/machines/${M().id}/folders`, { name, in: into })
  expect((await add('tools', 'code')).status).toBe(200); expect((await browse('code')).body.folders).toContainEqual({ name: 'tools', repo: false }); expect(existsSync(join(d, 'code/tools/.git'))).toBe(false); expect((await add('tools', 'code')).body.error).toMatch(/already exists/)
  for (const [n, into, status] of [['../x', '', 400], ['.x', '', 400], ['a/b', '', 400], ['x', '..', 400], ['x', 'code/escape', 502], ['x', 'website', 502]] as const) expect((await add(n, into)).status, n + into).toBe(status)
  expect((await add('x', '', sam)).status).toBe(404); expect(existsSync(join(d, 'x'))).toBe(false)
  // Deeper than the search goes: it stays listed after another search and a restart.
  const r = await create('pong', w.admin, 'code/games/2d'); expect(r.status).toBe(200); expect(existsSync(join(d, 'code/games/2d/pong/.git'))).toBe(true); const there = async () => (await list()).some((c) => c.id === r.body.checkoutId)
  expect(await there()).toBe(true); await scan(); await sleep(400); expect(await there()).toBe(true); M().proc!.kill('SIGTERM'); await until('stopped', () => M().proc!.exitCode !== null); await w.run('snotrock'); expect(await there()).toBe(true)
})

test('the folder can be changed on the machine, and a session can move to a clone nobody registered', async () => {
  const B = w.machines.brainrock!, code = join(B.dir, 'code'); mkdirSync(code); git(code, 'clone', '-q', join(M().dir, 'code/engine')); w.sessions(B.env, 'project', 'folder', code); expect(JSON.parse(readFileSync(join(B.env.SESSIONS_CONFIG_DIR!, 'config.json'), 'utf8')).folder).toBe(code)
  const inv = async () => (await w.admin.state()).machines.find((m: any) => m.id === B.id).inventory; await until('moved', async () => (await inv()).folder === code && (await inv()).checkouts.some((c: any) => c.path === join(code, 'engine')))
  const id = await w.admin.start({ ...await w.target('snotrock'), checkoutId: (await list()).find((c) => c.path.endsWith('code/engine')).id }, '!write b.txt hi'); await w.admin.idle(id)
  expect((await w.admin.ok('POST', `/api/threads/${id}/handoffs`, { machineId: B.id, profileId: 'work' })).blockers).toEqual([])
  w.sessions(B.env, 'project', 'folder', B.dir); await until('back', async () => (await inv()).folder === B.dir)
})

const open = async (phone = false) => {
  const p = await (await b.newContext({ viewport: phone ? { width: 390, height: 844 } : { width: 1280, height: 860 }, colorScheme: phone ? 'light' : 'dark', hasTouch: phone, isMobile: phone, reducedMotion: 'reduce' })).newPage(); p.setDefaultTimeout(6000)
  p.on('pageerror', (e) => errors.push(e.message)); p.on('console', (m) => { if (['error', 'warning'].includes(m.type()) && !/40[019]|502|ERR_/.test(m.text())) errors.push(m.text()) })
  await p.goto(w.origin); await p.getByRole('link', { name: /Sign in/ }).click(); await p.getByRole('link', { name: 'Derek McTavish' }).click(); await p.getByRole('link', { name: 'New session' }).or(p.getByRole('button', { name: 'Open sessions' })).first().waitFor(); await p.goto(w.origin + '/new'); return p
}
const shot = async (p: Page, n: string) => { await sleep(150); await p.screenshot({ path: join(shots, n + '.png') }) }

test('the new-session page: pick, search, create, switch machine, send', async () => {
  const p = await open(), box = p.getByRole('combobox', { name: 'Message' }), projects = p.getByRole('listbox', { name: 'Projects' }), picked = () => projects.locator('[aria-selected=true] b').innerText(), here = () => box.evaluate((e) => e === document.activeElement)
  const dest = p.getByRole('button', { name: /^Destination/ }), menu = p.getByRole('dialog', { name: 'Where it runs' }), find = p.getByLabel('Search projects')
  await projects.waitFor(); await until('ready to type', here); const pick = (name: string) => projects.getByRole('option').filter({ has: p.getByText(name, { exact: true }) })
  // brainrock comes first by name; what is typed stays while everything else changes.
  await box.fill('!say from here'); await dest.click(); await menu.getByText('snotrock').click(); expect(await menu.isVisible()).toBe(true); await menu.getByText('Claude · Work').click(); await until('destination', async () => (await dest.getAttribute('aria-label')) === 'Destination: Claude, Work, snotrock. Change'); await shot(p, '71-destination'); await p.keyboard.press('Escape'); await menu.waitFor({ state: 'detached' })
  await pick('Site').click(); expect(await picked()).toBe('Site'); await until('typing goes on', here); expect(await box.inputValue()).toBe('!say from here'); expect(await box.getAttribute('placeholder')).toBe('What should be done in Site?'); await shot(p, '70-new')
  // A choice stays put when the list changes around it.
  makeRepo(join(M().dir, 'newest')); await scan(); await pick('newest').waitFor(); expect(await picked()).toBe('Site')
  // With more projects than fit, the chosen one is still in sight.
  for (let i = 0; i < 14; i++) { mkdirSync(join(M().dir, 'many', 'p' + i), { recursive: true }); git(join(M().dir, 'many', 'p' + i), 'init', '-q') }
  await scan(); await until('many', async () => (await projects.getByRole('option').count()) > 18); await until('in sight', () => projects.evaluate((l) => { const a = l.getBoundingClientRect(), b = l.querySelector('[aria-selected=true]')!.getBoundingClientRect(); return l.scrollHeight > l.clientHeight && b.top >= a.top && b.bottom <= a.bottom + 1 }))
  // By keyboard: search, arrows, Enter.
  await find.fill('eng'); await until('one left', async () => (await projects.getByRole('option').count()) === 1); await find.press('Enter'); await until('engine', async () => (await picked()) === 'engine'); await until('typing again', here)
  await find.fill(''); await find.press('ArrowDown'); await find.press('ArrowDown'); await until('marked', () => projects.locator('[data-highlighted]').count()); await find.press('Enter'); await until('typing once more', here)
  // Nothing found becomes the name of a new project.
  await find.fill('rocket'); await p.getByText('No project matches.').waitFor(); await p.getByRole('button', { name: 'New project' }).click(); const name = p.getByLabel('Project name'); expect(await name.inputValue()).toBe('rocket'); 
  // The place is filled in: where most projects are. Most of the time nothing else is needed.
  const place = p.getByRole('button', { name: /^Location/ }), at = p.getByRole('group', { name: 'Location' }), dir = p.getByLabel('Find or create a folder'), row = (n: string) => at.getByRole('option').filter({ has: p.getByText(n, { exact: true }) }), up = (n: string | RegExp) => at.getByRole('button', { name: n, exact: true }), typing = () => until('in the box', () => dir.evaluate((e) => e === document.activeElement)), goes = (x: string) => p.getByText(`${x}/rocket on snotrock`).waitFor()
  await goes('/many'); await shot(p, '72-new-project'); await place.click(); await typing(); await at.getByText('14 projects are in this folder.', { exact: false }).waitFor(); await up(/snotrock$/).click(); await goes('/snotrock')
  // What is open is the choice. Projects are not in the way.
  await row('code').click(); await row('games').waitFor(); await goes('/code'); expect(await row('engine').count()).toBe(0); await shot(p, '76-folders'); await typing()
  // By keyboard: type and Enter goes in, Backspace goes back up, Enter takes it.
  await dir.fill('gam'); await until('one and a new one', async () => (await at.getByRole('option').count()) === 2); await dir.press('Enter'); await goes('/code/games'); await row('2d').waitFor(); await dir.press('Backspace'); await goes('/code'); await row('games').waitFor()
  // The folder is shown at once and read again. What the arrow keys marked meanwhile stays marked.
  let answer = () => {}; const held = new Promise<void>((ok) => { answer = ok }), slow = (u: URL) => u.pathname.endsWith('/folders'); await p.route(slow, async (r) => { await held; await r.continue() })
  await up(/snotrock$/).click(); await row('code').click(); await row('games').waitFor(); await dir.press('ArrowDown'); await until('marked', () => at.locator('[data-highlighted]').count()); const again = p.waitForResponse((r) => slow(new URL(r.url()))); answer(); await again; await sleep(200); expect(await at.locator('[data-highlighted]').count()).toBe(1); await p.unroute(slow)
  await dir.press('ArrowDown'); await until('marked', () => at.locator('[data-highlighted]').count()); await dir.press('Enter'); await until('went in', async () => !(await p.getByText('/code/rocket on snotrock').count())); await up('code').click(); await row('games').click(); await goes('/code/games')
  // A name that is not there makes a folder, which is open at once and can hold another.
  await dir.fill('arcade'); await at.getByText('New folder').waitFor(); await shot(p, '77-new-folder'); await dir.press('Enter'); await goes('/code/games/arcade'); await at.getByText('No folders inside.').waitFor(); await dir.fill('retro'); await dir.press('Enter'); await goes('/code/games/arcade/retro'); expect(existsSync(join(M().dir, 'code/games/arcade/retro'))).toBe(true)
  await dir.fill('.hidden'); await dir.press('Enter'); await at.getByRole('alert').waitFor(); await dir.press('Escape'); await at.waitFor({ state: 'detached' }); expect(await name.isVisible()).toBe(true)
  await place.click(); await typing(); await up('games').click(); await row('arcade').waitFor(); await dir.press('Enter'); await place.waitFor(); await goes('/code/games')
  await name.fill('2d'); await name.press('Enter'); await p.getByRole('alert').getByText(/already exists/).waitFor(); await name.fill('rocket'); await name.press('Enter'); await until('created', async () => (await picked()) === 'rocket'); expect(existsSync(join(M().dir, 'code/games/rocket/.git'))).toBe(true); await until('ready to write', here)
  expect(await box.inputValue()).toBe('!say from here'); await box.press('Enter'); await p.waitForURL(/\/s\//); await p.locator('.md').getByText('from here').waitFor(); const t = (await w.admin.state()).threads[0]; expect(t).toMatchObject({ project: 'rocket', label: { machine: 'snotrock', profile: 'Work' } })
  await p.getByRole('link', { name: 'New session' }).click(); await until('remembered', async () => (await picked()) === 'rocket'); expect(await projects.getByRole('option').first().innerText()).toContain('rocket')
  // The next one starts where this one went, unless that is gone.
  await p.getByRole('button', { name: 'New project' }).click(); await p.getByRole('button', { name: /code\/games\. Change$/ }).waitFor(); await p.getByRole('button', { name: 'Back to projects' }).click(); await p.evaluate(() => { for (const k of Object.keys(localStorage)) if (k.includes('place:')) localStorage.setItem(k, '/not/there') }); await p.getByRole('button', { name: 'New project' }).click(); await p.getByRole('button', { name: /^Location: .*snotrock\. Change$/ }).waitFor(); await p.context().close()
}, 40_000)

test('it fits a phone', async () => {
  const p = await open(true), dest = p.getByRole('button', { name: /^Destination/ }); await p.getByRole('listbox', { name: 'Projects' }).waitFor(); await dest.tap(); await p.getByRole('dialog', { name: 'Where it runs' }).getByText('snotrock').tap(); await shot(p, '74-destination-phone'); await p.getByRole('button', { name: 'Done' }).tap()
  await p.getByRole('option').filter({ hasText: 'engine' }).tap(); await shot(p, '73-new-phone'); expect(await p.evaluate(() => document.activeElement?.tagName)).not.toBe('TEXTAREA') // no keyboard over the list
  await p.getByRole('button', { name: 'New project' }).tap(); await p.getByRole('button', { name: /^Location/ }).tap(); const at = p.getByRole('group', { name: 'Location' }); await at.getByRole('button', { name: /snotrock$/ }).tap(); await at.getByText('code', { exact: true }).tap(); await sleep(300); await shot(p, '75-new-project-phone'); await at.getByText('games', { exact: true }).waitFor(); expect(await p.evaluate(() => document.activeElement?.getAttribute('aria-label'))).not.toBe('Find or create a folder'); await shot(p, '75-new-project-phone')
  expect(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true); const c = (await p.locator('.composer').boundingBox())!; expect(c.y + c.height).toBeLessThan(844); expect(c.y).toBeGreaterThan(600); await p.context().close()
})
test('nothing was logged as an error along the way', () => expect(errors).toEqual([]))
