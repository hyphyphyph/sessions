// A project holds defaults; its sessions start from them, may differ, and stay in it.
import { afterAll, beforeAll, expect, test } from 'vitest'
import { chromium, type Browser, type Page } from 'playwright'
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { Db } from '../packages/hub/db.ts'
import { Client, git, makeRepo, sleep, until, world, type World } from './fixture.ts'
let w: World, b: Browser
const errors: string[] = [], shots = join(import.meta.dirname, '../test-results')
beforeAll(async () => { w = await world({ machines: ['snotrock', 'brainrock'] }); b = await chromium.launch(); mkdirSync(shots, { recursive: true }) }, 60_000)
afterAll(async () => { await b?.close(); await w?.close() })
const S = () => w.machines.snotrock!, B = () => w.machines.brainrock!
const machine = async (id: string) => (await w.admin.state()).machines.find((m: any) => m.id === id), folder = async (id: string, end: string) => (await machine(id)).inventory.checkouts.find((c: any) => c.path.endsWith(end))?.id as string
const projects = async (c = w.admin): Promise<any[]> => (await c.state()).projects, named = async (n: string) => (await projects()).find((p) => p.name === n)
const post = (body: object) => w.admin.req('POST', '/api/threads', { text: '!say hi', actionId: randomUUID(), ...body }), put = (p: any, x: object, c = w.admin) => c.req('PUT', `/api/projects/${p.id}`, { name: p.name, machineId: p.machineId, checkoutId: p.checkoutId, profileId: p.profileId, model: p.model, permission: p.permission, ...x })
const repo = async (m: { id: string; dir: string }, name: string) => { makeRepo(join(m.dir, name)); await w.admin.ok('POST', `/api/machines/${m.id}/projects/scan`, {}); return until(name + ' found', () => folder(m.id, '/' + name)) }

test('sessions from before projects are sorted into them', async () => {
  const from = join(import.meta.dirname, '../packages/hub/migrations'), old = mkdtempSync(join(w.dir, 'old-')); for (const f of ['001_init.sql', '002_composer.sql', '003_permission.sql']) copyFileSync(join(from, f), join(old, f))
  const root = new Db(w.cfg.DATABASE_URL); await root.rows('create database old'); await root.pool.end(); const db = new Db(w.cfg.DATABASE_URL.replace(/\/sessions$/, '/old'))
  try {
    await db.migrate(old); const id = async (sql: string, a: unknown[]) => (await db.one(sql + ' returning id', a))!.id as string
    const [u1, u2] = [await id("insert into users(issuer,subject) values ('i',$1)", ['1']), await id("insert into users(issuer,subject) values ('i',$1)", ['2'])], [m1, m2] = [await id("insert into machines(name,fingerprint,credential_hash) values ('a','f',$1)", ['1']), await id("insert into machines(name,fingerprint,credential_hash) values ('b','f',$1)", ['2'])]
    const thread = async (owner: string, title: string, key: string, day: number, segs: [string, string, string][]) => {
      const t = await id("insert into threads(owner,title,project,project_id,updated_at) values ($1,$2,'App',$3,now()-$4*interval '1 day')", [owner, title, key, day]); let s = ''
      for (const [i, [m, c, login]] of segs.entries()) s = await id("insert into segments(thread_id,machine_id,checkout_id,path,adapter,profile_id,profile_label,created_at) values ($1,$2,$3,$4,'claude',$5,'L',now()+$6*interval '1 second')", [t, m, c, '/p/' + c, login, i])
      await db.rows('update threads set segment_id=$2 where id=$1', [t, s]); return t
    }
    await thread(u1, 'newest', 'k', 0, [[m1, 'c1', 'work'], [m2, 'wt', 'x']]); await thread(u1, 'older', 'k', 1, [[m1, 'c1', 'personal']]); await thread(u1, 'other machine', 'k', 2, [[m2, 'c2', 'x']]); await thread(u1, 'second clone', 'k', 3, [[m1, 'c3', 'x']]); await thread(u1, 'other repo', 'z', 4, [[m1, 'c4', 'x']]); await thread(u2, 'someone else', 'k', 5, [[m1, 'c1', 'x']])
    for (const f of readdirSync(from)) if (f < '016') copyFileSync(join(from, f), join(old, f))
    await db.migrate(old)
    const rows = await db.rows('select t.title, p.id, p.owner, p.checkout_id as c, p.profile_id as l from threads t join projects p on p.id=t.parent and p.owner=t.owner order by t.updated_at desc')
    expect(rows.map((r) => [r.title, r.c, r.l])).toEqual([['newest', 'c1', 'work'], ['older', 'c1', 'work'], ['other machine', 'c1', 'work'], ['second clone', 'c3', 'x'], ['other repo', 'c4', 'x'], ['someone else', 'c1', 'x']]); expect(new Set(rows.map((r) => r.id)).size).toBe(4)
    // A login that came from the first session gives way to the last choice. One that was set stays.
    await db.rows("update projects set permission='edits' where checkout_id='c3'"); await db.rows("update projects set profile_id='set' where checkout_id='c4'"); await db.migrate(from)
    expect((await db.rows('select checkout_id as c, profile_id as l from projects where owner=$1 order by 1', [u1])).map((r) => [r.c, r.l])).toEqual([['c1', null], ['c3', 'x'], ['c4', 'set']]); const l = (await db.rows('select logins from users order by subject')).map((r) => r.logins as string[]); expect(l[0]![0]).toBe('x'); expect([...l[0]!].sort()).toEqual(['personal', 'work', 'x']); expect(l[1]).toEqual(['x'])
  } finally { await db.pool.end() }
})

test('a session belongs to its project, wherever it runs', async () => {
  const site = await repo(S(), 'site'), { id } = await w.admin.ok('POST', '/api/projects', { machineId: S().id, checkoutId: site }); expect(await w.admin.ok('POST', '/api/projects', { machineId: S().id, checkoutId: site })).toEqual({ id })
  expect((await projects()).find((p) => p.id === id)).toMatchObject({ name: 'site', machineId: S().id, checkoutId: site, profileId: null, model: null, permission: null, empty: true })
  // Other machine, folder and login: still a child of the project, and the project does not change.
  const r = await post({ projectId: id, target: await w.target('brainrock', 'work'), permission: 'edits' }); expect(r.status).toBe(200); await w.admin.idle(r.body.id)
  expect(await w.admin.thread(r.body.id)).toMatchObject({ project: 'site', projectId: id, permission: 'edits', label: { machine: 'brainrock', profile: 'Work' } }); expect((await projects()).find((p) => p.id === id)).toMatchObject({ machineId: S().id, checkoutId: site, permission: null, empty: false })
  // Without a project it goes by the folder; a clone on another machine joins the same project.
  const one = await w.admin.start(await w.target('snotrock', 'work'), '!say hi'), two = await w.admin.start(await w.target('brainrock'), '!say hi'); await w.admin.idle(one); await w.admin.idle(two)
  const [t1, t2] = [await w.admin.thread(one), await w.admin.thread(two)]; expect(t1.projectId).toBe(t2.projectId); expect(await named('Outboard')).toMatchObject({ id: t1.projectId, machineId: S().id, profileId: null })
  // Asked for by hand, the clone gets a project of its own.
  const own = (await w.admin.ok('POST', '/api/projects', { machineId: B().id, checkoutId: await folder(B().id, '/outboard') })).id; expect(own).not.toBe(t1.projectId); await w.admin.ok('DELETE', `/api/projects/${own}`)
  // Existing sessions keep their settings, and take the new name.
  expect((await put(await named('site'), { name: 'Website', profileId: 'work', permission: 'all' })).status).toBe(200); expect(await w.admin.thread(r.body.id)).toMatchObject({ project: 'Website', permission: 'edits' })
  expect((await w.admin.req('DELETE', `/api/projects/${id}`)).status).toBe(409)
})

test('project settings are checked, and private', async () => {
  const p = await named('Website')
  for (const [x, status] of [[{ name: ' ' }, 400], [{ name: 'x'.repeat(101) }, 400], [{ permission: 'root' }, 400], [{ profileId: 'nope' }, 409], [{ model: 'made-up' }, 400], [{ profileId: null, model: 'made-up' }, 400], [{ checkoutId: 'nope' }, 409], [{ machineId: randomUUID() }, 404], [{ checkoutId: await folder(S().id, '/outboard') }, 409]] as const) expect((await put(p, x)).status, JSON.stringify(x)).toBe(status)
  expect(await named('Website')).toEqual(p); expect((await post({ projectId: randomUUID(), target: await w.target('snotrock') })).status).toBe(404)
  const sam = await new Client(w.origin).login('sam'); expect(await projects(sam)).toEqual([]); expect((await put(p, { name: 'mine' }, sam)).status).toBe(404); expect((await sam.req('DELETE', `/api/projects/${p.id}`)).status).toBe(404); expect((await sam.req('POST', '/api/projects', { machineId: S().id, checkoutId: p.checkoutId })).status).toBe(404)
  // With access to the machine, someone else's project is still theirs alone.
  await w.admin.ok('POST', `/api/machines/${S().id}/access`, { userId: (await sam.state()).me.id, allow: true, direct: true }); expect((await projects(sam))).toEqual([]); const theirs = await sam.req('POST', '/api/threads', { projectId: p.id, target: await w.target('snotrock'), text: 'x', actionId: randomUUID() }); expect(theirs.status).toBe(404)
  expect(await w.admin.ok('GET', '/api/audit')).toContainEqual(expect.objectContaining({ action: 'project.permission', target: p.id, detail: { permission: 'all' } }))
})

const open = async (path: string, phone = false) => {
  const p = await (await b.newContext({ viewport: phone ? { width: 390, height: 844 } : { width: 1280, height: 860 }, colorScheme: phone ? 'light' : 'dark', hasTouch: phone, isMobile: phone, reducedMotion: 'reduce' })).newPage(); p.setDefaultTimeout(6000)
  p.on('pageerror', (e) => errors.push(e.message)); p.on('console', (m) => { if (['error', 'warning'].includes(m.type()) && !/40[19]|502|ERR_/.test(m.text())) errors.push(m.text()) })
  await p.goto(w.origin); await p.getByRole('link', { name: /Sign in/ }).click(); await p.getByRole('link', { name: 'Derek McTavish' }).click(); await p.getByRole('link', { name: 'New session' }).or(p.getByRole('button', { name: 'Open sessions' })).first().waitFor(); await p.goto(w.origin + path); return p
}
const shot = async (p: Page, n: string) => { await sleep(150); await p.screenshot({ path: join(shots, n + '.png') }) }

test('one click starts a session in a project, with its defaults', async () => {
  const site = await named('Website'), p = await open('/new'), box = p.getByRole('combobox', { name: 'Message' }), dest = p.getByRole('button', { name: /^Destination/ }), menu = p.getByRole('dialog', { name: 'Where it runs' }), to = async () => (await dest.getAttribute('aria-label'))!
  const plus = (n: string) => p.getByRole('link', { name: `Start a session in ${n}`, exact: true })
  await plus('Website').click(); await p.waitForURL('**/p/' + site.id); await p.getByRole('heading', { name: 'Website' }).waitFor(); await until('ready to type', () => box.evaluate((e) => e === document.activeElement)); expect(await to()).toBe('Destination: Claude, Work, snotrock. Change'); await p.getByText('Allow everything').first().waitFor(); await shot(p, '80-project')
  await box.fill('!say from the project'); await box.press('Enter'); await p.waitForURL(/\/s\//); await p.locator('.md').getByText('from the project').waitFor(); let t = (await w.admin.state()).threads[0]; expect(t).toMatchObject({ projectId: site.id, permission: 'all', path: join(S().dir, 'site'), label: { profile: 'Work', machine: 'snotrock' } }); await w.admin.idle(t.id)
  // Another login does not inherit the permission. A machine without the repository needs a folder, and never gets just any.
  await plus('Website').click(); await box.fill('!say elsewhere'); await dest.click(); await menu.getByText('Claude · Personal').click(); await until('login', async () => (await to()).includes('Personal')); expect(await p.locator('.composer').getByText('Allow everything').count()).toBe(0)
  await menu.getByText('brainrock').click(); await p.keyboard.press('Escape'); await p.getByText('Website has no folder on brainrock. Choose one above.').waitFor(); expect(await p.getByRole('button', { name: 'Send' }).isDisabled()).toBe(true); await shot(p, '81-no-folder')
  await p.getByRole('button', { name: 'Change folder' }).click(); await p.getByRole('listbox', { name: 'Projects' }).getByText('Outboard', { exact: true }).click(); await p.getByText(/Only for this session/).waitFor(); await shot(p, '82-override'); expect(await box.inputValue()).toBe('!say elsewhere')
  await p.getByRole('button', { name: 'Reset' }).click(); await until('back to the defaults', async () => (await to()).includes('Work, snotrock')); await p.getByRole('button', { name: 'Change folder' }).click(); await p.getByRole('listbox', { name: 'Projects' }).getByText('Outboard', { exact: true }).click(); await box.press('Enter'); await p.waitForURL(/\/s\//); await p.locator('.md').getByText('elsewhere').waitFor()
  t = (await w.admin.state()).threads[0]; expect(t).toMatchObject({ project: 'Website', projectId: site.id, path: S().repo }); await w.admin.idle(t.id); await plus('Website').click(); await p.locator('.place').getByText(/\/snotrock\/site$/).waitFor() // only that session
  // Settings.
  await p.getByRole('button', { name: 'Project settings' }).click(); const sheet = p.getByRole('dialog', { name: 'Project settings' }); await shot(p, '83-settings'); expect(await sheet.getByRole('button', { name: 'Remove project' }).count()).toBe(0); await sheet.getByLabel('Project name').fill('Homepage'); await sheet.getByLabel('Login').click(); await p.getByRole('option', { name: /Codex/ }).click(); await sheet.getByLabel('Permissions').click(); await p.getByRole('option', { name: /Ask/ }).first().click(); await sheet.getByRole('button', { name: 'Save' }).click(); await sheet.waitFor({ state: 'detached' })
  await p.getByRole('heading', { name: 'Homepage' }).waitFor(); await until('new login', async () => (await to()).includes('Codex')); await plus('Homepage').waitFor(); expect(await named('Homepage')).toMatchObject({ profileId: 'codex' }); await p.context().close()
}, 40_000)

test('a new session has the login chosen last, unless its project names one', async () => {
  const lab = (await w.admin.ok('POST', '/api/projects', { machineId: S().id, checkoutId: await repo(S(), 'lab') })).id, at = (p: Page) => p.getByRole('button', { name: /^Destination/ }), to = (p: Page, l: string) => until(l, async () => (await at(p).getAttribute('aria-label'))!.includes(l)), chosen = async () => (await w.admin.state()).me.logins[0]
  const p = await open('/p/' + lab), menu = p.getByRole('dialog', { name: 'Where it runs' }); await at(p).click(); await menu.getByText('Claude · Work').click(); await until('kept', async () => await chosen() === 'work')
  // Another device, and then another choice there. The page that is open already does not change under the message.
  const q = await open('/p/' + lab); await to(q, 'Claude, Work, snotrock'); await q.goto(w.origin + '/new'); await to(q, 'Claude, Work'); await w.admin.ok('PUT', '/api/me/login', { profileId: 'personal' }); await sleep(300); await to(p, 'Claude, Work'); await p.reload(); await to(p, 'Claude, Personal')
  // Starting a session where the project names the login is no choice. Continuing with another login is.
  await p.goto(w.origin + '/p/' + (await named('Homepage')).id); await to(p, 'Codex'); const id = await w.admin.start({ machineId: S().id, checkoutId: await folder(S().id, '/lab'), profileId: 'personal' }, '!say hi'); await w.admin.idle(id); expect(await chosen()).toBe('personal'); expect((await projects()).find((x) => x.id === lab).profileId).toBe(null)
  const h = await w.admin.ok('POST', `/api/threads/${id}/handoffs`, { machineId: S().id, profileId: 'work' }); await w.admin.ok('POST', `/api/handoffs/${h.id}/commit`, { confirm: true, context: h.context, untracked: [], text: '', actionId: randomUUID() }); await until('moved', async () => await chosen() === 'work'); await p.goto(w.origin + '/p/' + lab); await to(p, 'Claude, Work')
  await p.getByRole('button', { name: 'Project settings' }).click(); await p.getByText('The one chosen last').waitFor(); await shot(p, '91-login-chosen-last'); await p.context().close(); await q.context().close()
}, 40_000)

test('new project from the sidebar, and its removal', async () => {
  const p = await open('/'); await p.getByRole('link', { name: 'New project' }).click(); await p.waitForURL('**/new-project'); const find = p.getByLabel('Search projects'); await p.getByLabel('Machine').click(); await p.getByRole('option', { name: 'snotrock' }).click(); await p.getByText('Directly in a folder').click(); await find.waitFor()
  // The repositories that are there come first. Choosing one is all it takes.
  await repo(S(), 'lander'); await p.getByText('lander', { exact: true }).first().waitFor(); expect(await p.getByLabel('Project name').count()).toBe(0); await shot(p, '83-open-repository')
  await find.fill('land'); await until('one left', async () => (await p.getByRole('listbox', { name: 'Projects' }).getByRole('option').count()) === 1); await find.press('Enter'); await p.waitForURL(/\/p\//); await p.getByRole('heading', { name: 'lander' }).waitFor(); expect(await named('lander')).toMatchObject({ machineId: S().id, empty: true })
  await p.getByRole('link', { name: 'New project' }).click(); await p.getByLabel('Machine').click(); await p.getByRole('option', { name: 'snotrock' }).click(); await p.getByText('Directly in a folder').click(); await p.getByRole('button', { name: 'Create new' }).click(); const name = p.getByLabel('Project name'); await name.fill('orbit'); await shot(p, '84-new-project'); await name.press('Enter'); await p.waitForURL(/\/p\//); await p.getByRole('heading', { name: 'orbit' }).waitFor(); expect(git(join(S().dir, 'orbit'), 'rev-parse', '--is-inside-work-tree')).toBe('true'); expect(await named('orbit')).toMatchObject({ machineId: S().id, empty: true })
  const group = p.getByRole('group', { name: 'orbit' }); await group.getByText('No sessions yet.').waitFor(); await shot(p, '85-created'); await group.hover(); await group.getByRole('button', { name: 'Settings of orbit' }).click(); await p.getByRole('button', { name: 'Remove project' }).click(); await p.waitForURL('**/new'); await group.waitFor({ state: 'detached' }); expect(await folder(S().id, '/orbit')).toBeTruthy() // the folder stays
  // Projects are offered by name in the palette, once something is typed.
  await p.keyboard.press('Control+k'); const pal = p.getByRole('dialog').last(); await pal.getByText('New project').waitFor(); expect(await pal.getByText('New session in Homepage').count()).toBe(0); await p.keyboard.type('homep'); await pal.getByText('New session in Homepage').click(); await p.waitForURL('**/p/' + (await named('Homepage')).id)
  // A project stays in the list while its only session is pinned, and steps aside when it is archived.
  const id = await w.admin.start({ machineId: S().id, checkoutId: await folder(S().id, '/orbit'), profileId: 'work' }, '!say hi'); await w.admin.idle(id); await group.waitFor(); await w.admin.ok('PATCH', `/api/threads/${id}`, { pinned: true }); await p.getByText('Pinned', { exact: true }).waitFor(); expect(await group.count()).toBe(1); await w.admin.ok('PATCH', `/api/threads/${id}`, { pinned: false, archived: true }); await group.waitFor({ state: 'detached' })
  await p.goto(w.origin + '/p/' + randomUUID()); await p.getByText('This project is not available').waitFor(); await p.context().close()
}, 40_000)

test('a session is archived and brought back from the sidebar', async () => {
  const start = async (text: string) => w.admin.start({ machineId: S().id, checkoutId: await folder(S().id, '/orbit'), profileId: 'work' }, text), id = await start('!say put away'); await w.admin.idle(id)
  const p = await open('/s/' + id); await p.locator('.request').first().waitFor(); await p.goto(w.origin + '/new') // its project stays open in the sidebar
  const side = p.locator('aside'), row = side.locator('.entry').filter({ hasText: 'put away' }), box = row.getByRole('button'), seen = () => box.evaluate((e) => getComputedStyle(e).opacity), gone = async () => (await w.admin.thread(id)).archived
  await row.waitFor(); await p.mouse.move(900, 400); expect(await seen()).toBe('0'); await row.hover(); expect(await seen()).toBe('1'); expect(await row.locator('.meta').evaluate((e) => getComputedStyle(e).visibility)).toBe('hidden'); await shot(p, '89-archive')
  await box.click(); await p.getByText('Archived. “Show archived”').waitFor(); await row.waitFor({ state: 'detached' }); expect(await gone()).toBe(true); expect(p.url()).toMatch(/\/new$/)
  await side.getByRole('button', { name: 'Show archived' }).click(); await row.hover(); await row.getByRole('button', { name: /^Unarchive/ }).click(); await until('back', async () => !(await gone())); await p.getByText('Back in the list.').waitFor()
  // One that works has no such button.
  await w.admin.say(id, '!sleep 20000'); await row.getByText('Running').waitFor(); expect(await box.count()).toBe(0); await w.admin.ok('POST', `/api/threads/${id}/stop`, {}); await w.admin.idle(id); await p.context().close()
}, 40_000)
test('the machines page says how to add a login', async () => {
  const p = await open('/new'); await p.getByRole('button', { name: /^Machines/ }).click(); const card = p.getByRole('dialog', { name: 'Machines' }).locator('.machine').filter({ has: p.locator('b', { hasText: 'snotrock' }) }); await card.getByRole('button', { name: 'Add a login' }).click()
  const name = card.getByLabel('Name of the login'), cmd = card.locator('pre'); await name.fill('work'); await card.getByText('There is a login with this name already').waitFor(); expect(await cmd.count()).toBe(0)
  await name.fill('side'); expect(await cmd.innerText()).toBe('jibjarb profile add side --adapter claude && jibjarb login side'); await card.getByText('Codex', { exact: true }).click(); await name.fill("Derek's team"); await until('command', async () => (await cmd.innerText()).includes('codex')); await shot(p, '90-add-login')
  // The command works as it is written. Signing in needs the real program, so only the first half runs here.
  const line = await cmd.innerText(); expect(line).toMatch(/ && jibjarb login derek-s-team$/); w.shell(S().env, line.split(' && ')[0]! + ' --simulated'); await card.getByText("Codex · Derek's team", { exact: false }).first().waitFor(); expect((await machine(S().id)).inventory.profiles.find((x: any) => x.id === 'derek-s-team')).toMatchObject({ label: "Derek's team", adapter: 'codex' })
  await p.context().close()
}, 40_000)
test('it fits a phone', async () => {
  const p = await open('/', true); await p.getByRole('button', { name: 'Open sessions' }).tap(); const start = p.getByRole('link', { name: 'Start a session in Homepage' }); await start.waitFor(); await sleep(250); await shot(p, '86-sidebar-phone')
  const tile = p.getByRole('button', { name: 'Show the sessions of Homepage' }); if (await tile.count()) await tile.tap()
  const more = (await p.getByRole('button', { name: 'Settings of Homepage' }).boundingBox())!; expect(more.width).toBeGreaterThanOrEqual(40); expect(more.height).toBeGreaterThanOrEqual(40); await start.tap(); await p.getByRole('heading', { name: 'Homepage' }).waitFor(); await start.waitFor({ state: 'hidden' }); await shot(p, '87-project-phone'); expect(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true); expect(await p.evaluate(() => document.activeElement?.tagName)).not.toBe('TEXTAREA')
  await p.getByRole('button', { name: 'Project settings' }).tap(); await p.getByRole('dialog', { name: 'Project settings' }).waitFor(); await shot(p, '88-settings-phone'); await p.context().close()
})
test('nothing was logged as an error along the way', () => expect(errors).toEqual([]))
