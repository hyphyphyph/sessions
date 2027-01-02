// Sessions in a worktree of their own: made on purpose, made ready by the project's setup, and shown.
import { afterAll, beforeAll, expect, test } from 'vitest'
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { chromium, type Browser } from 'playwright'
import { Client, git, sleep, until, world, type World } from './fixture.ts'
const shots = join(import.meta.dirname, '../test-results'), errors: string[] = []
let w: World, b: Browser, repo = '', project = ''
const T = 20_000
beforeAll(async () => {
  mkdirSync(shots, { recursive: true }); w = await world({ machines: ['snotrock'] }); b = await chromium.launch(); repo = w.machines.snotrock!.repo
  writeFileSync(join(repo, '.git/info/exclude'), '.env\nlocal/\nout\n'); writeFileSync(join(repo, '.env'), 'KEY=from-the-folder\n', { mode: 0o600 }); mkdirSync(join(repo, 'local')); writeFileSync(join(repo, 'local/a.json'), '{}'); symlinkSync('/etc/passwd', join(repo, 'out'))
  const t = await w.target('snotrock'); project = (await w.admin.ok('POST', '/api/projects', { machineId: t.machineId, checkoutId: t.checkoutId })).id
}, 120_000)
afterAll(async () => { await b?.close(); await w?.close() })
const msg = (text: string, actionId: string = crypto.randomUUID()) => ({ text, attachments: [], model: null, effort: null, mode: 'default', actionId })
const begin = async (text: string, from: string | null = null, actionId?: string): Promise<string> => (await w.admin.ok('POST', '/api/threads', { ...msg(text, actionId), target: await w.target('snotrock'), projectId: project, worktree: { from } })).id
const trees = () => git(repo, 'worktree', 'list', '--porcelain').split('\n').filter((l) => l.startsWith('worktree ')).length
const edit = async (x: object) => { const p = (await w.admin.state()).projects.find((p: any) => p.id === project); await w.admin.ok('PUT', `/api/projects/${project}`, { name: p.name, machineId: p.machineId, checkoutId: p.checkoutId, profileId: p.profileId, model: p.model, permission: p.permission, ...x }) }

test('two sessions of one project work at the same time, each on its own branch', async () => {
  const a = await w.admin.start(await w.target('snotrock'), '!sleep 4000'), before = trees()
  expect((await w.admin.req('POST', '/api/threads', { ...msg('Hi'), target: await w.target('snotrock') })).status).toBe(409)
  const c = await begin('Fix the Übergang: close/open!\n!write src/new.c int x;'); await w.admin.idle(c); const t = (await w.admin.thread(c))!
  expect((await w.admin.thread(a))!.run).toBeTruthy(); expect(t.worktree).toBe(true); expect(t.projectId).toBe(project); expect(t.branch).toMatch(/^sessions\/[a-z]+-[a-z]+$/); expect(t.path.split('/').at(-2)).toBe(t.branch!.slice(9)); expect(trees()).toBe(before + 1)
  expect(existsSync(join(t.path, 'src/new.c'))).toBe(true); expect(existsSync(join(repo, 'src/new.c'))).toBe(false); expect(git(t.path, 'symbolic-ref', '--short', 'HEAD')).toBe(t.branch); expect(git(repo, 'symbolic-ref', '--short', 'HEAD')).toBe('main')
  // The same session goes on in the same place.
  await w.admin.say(c, '!write src/more.c int y;'); await w.admin.idle(c); expect(existsSync(join(t.path, 'src/more.c'))).toBe(true); expect(trees()).toBe(before + 1); await w.admin.idle(a)
}, T)

test('it starts from the chosen branch, also one that is only on the remote, and says what stays behind', async () => {
  git(repo, 'branch', 'older'); writeFileSync(join(repo, 'later.txt'), 'x'); git(repo, 'add', 'later.txt'); git(repo, 'commit', '-qm', 'Later'); git(repo, 'update-ref', 'refs/remotes/origin/theirs', 'older')
  writeFileSync(join(repo, 'README.md'), 'changed'); const t0 = await w.target('snotrock'), look = await w.admin.ok('GET', `/api/machines/${t0.machineId}/worktree?checkout=${t0.checkoutId}`)
  expect(look).toMatchObject({ why: null, branch: 'main', changed: 1 }); expect(look.branches).toEqual(expect.arrayContaining(['main', 'older', 'theirs'])); expect(look.branches[0]).toBe('main')
  for (const [from, has] of [['older', false], ['theirs', false], [null, true], ['main', true]] as const) { const id = await begin('From ' + from, from); await w.admin.idle(id); const { path } = (await w.admin.thread(id))!; expect(existsSync(join(path, 'later.txt')), String(from)).toBe(has); expect(readFileSync(join(path, 'README.md'), 'utf8')).toBe('# Outboard\n') }
  const n = trees(), r = await w.admin.req('POST', '/api/threads', { ...msg('Nope'), target: t0, worktree: { from: 'not-there' } }); expect(r.status).toBe(502); expect(trees()).toBe(n)
  expect((await w.admin.req('POST', '/api/threads', { ...msg('Nope'), target: t0, worktree: { from: '--force' } })).status).toBe(400)
  git(repo, 'checkout', '-q', '--', 'README.md'); const sam = await new Client(w.origin).login('sam'); expect((await sam.req('GET', `/api/machines/${t0.machineId}/worktree?checkout=${t0.checkoutId}`)).status).toBe(404)
}, T)

test('the setup runs once, before the agent, and brings the ignored files', async () => {
  await edit({ setup: 'cat .env; echo ready >> made.txt; pwd', copy: '.env\nlocal/a.json\nmissing.txt\n../outside\nout\nREADME.md' })
  const id = await begin('!run cat made.txt'); await w.admin.ask(id); const ev = (await w.admin.events(id)).map((e) => e.body), { path } = (await w.admin.thread(id))!, done = ev.find((e) => e.type === 'tool_finished') as any
  expect(ev.findIndex((e) => e.type === 'tool_finished')).toBeLessThan(ev.findIndex((e) => e.type === 'run_started')); expect(done).toMatchObject({ status: 'completed', exitCode: 0 }); expect(done.output).toContain('KEY='); expect(done.output).toContain(path)
  for (const l of ['.env: copied', 'local/a.json: copied', 'missing.txt: not there', '../outside: not a path inside the project', 'out: not a regular file', 'README.md: already there']) expect(done.output).toContain(l)
  expect(statSync(join(path, '.env')).mode & 0o777).toBe(0o600); expect(existsSync(join(path, 'out'))).toBe(false); await w.admin.ok('POST', `/api/threads/${id}/stop`, {}); await w.admin.idle(id)
  await w.admin.say(id, 'Again'); await w.admin.idle(id); expect(readFileSync(join(path, 'made.txt'), 'utf8')).toBe('ready\n')
}, T)

test('a setup that fails is reported and the agent still starts; stopping stops it, and it runs again', async () => {
  await edit({ setup: 'echo no such package; exit 3', copy: '' }); const a = await begin('Hello'); await w.admin.idle(a); let ev = (await w.admin.events(a)).map((e) => e.body)
  expect(ev.find((e) => e.type === 'tool_finished')).toMatchObject({ status: 'failed', exitCode: 3 }); expect(ev.find((e) => e.type === 'notice')).toMatchObject({ code: 'setup', level: 'warn' }); expect(ev.at(-1)).toMatchObject({ type: 'run_finished', status: 'completed' })
  await edit({ setup: 'test -f second && exit 0; touch second; sleep 60 & sleep 60' }); const c = await begin('Hello'); await until('setup runs', async () => (await w.admin.events(c)).some((e) => e.body.type === 'tool_started')); const { path } = (await w.admin.thread(c))!; await until('started', () => existsSync(join(path, 'second')))
  await w.admin.ok('POST', `/api/threads/${c}/stop`, {}); await w.admin.idle(c); ev = (await w.admin.events(c)).map((e) => e.body); expect(ev.at(-1)).toMatchObject({ type: 'run_finished', status: 'cancelled' }); expect(ev.some((e) => e.type === 'run_started')).toBe(false)
  await w.admin.say(c, 'Once more'); await w.admin.idle(c); ev = (await w.admin.events(c)).map((e) => e.body); expect(ev.filter((e) => e.type === 'tool_finished').at(-1)).toMatchObject({ status: 'completed' }); await edit({ setup: '' })
}, T)

test('sending the same message twice makes one worktree, and a failed start leaves none', async () => {
  const n = trees(), id = crypto.randomUUID(), [x, y] = await Promise.all([1, 2].map(async () => w.admin.req('POST', '/api/threads', { ...msg('Twice', id), target: await w.target('snotrock'), projectId: project, worktree: { from: null } })))
  expect([x!.status, y!.status]).toEqual([200, 200]); expect(x!.body.id).toBe(y!.body.id); expect((await w.admin.state()).threads.filter((t: any) => t.title === 'Twice')).toHaveLength(1); expect(trees()).toBe(n + 1); await w.admin.idle((await w.admin.state()).threads.find((t: any) => t.title === 'Twice').id); expect(await begin('Twice', null, id)).toBe((await w.admin.state()).threads.find((t: any) => t.title === 'Twice').id); expect(trees()).toBe(n + 1)
  // The image is refused only after the worktree was made.
  const branches = git(repo, 'branch', '--list', 'sessions/*').split('\n').length, r = await w.admin.req('POST', '/api/threads', { ...msg('Bad image'), attachments: [crypto.randomUUID()], target: await w.target('snotrock'), projectId: project, worktree: { from: null } }); expect(r.status).toBe(409); await until('taken back', () => trees() === n + 1 && git(repo, 'branch', '--list', 'sessions/*').split('\n').length === branches) // the folder goes first
  expect((await w.admin.req('POST', '/api/threads', { ...msg('Home'), target: { ...(await w.target('snotrock')), checkoutId: 'home' }, worktree: { from: null } })).status).toBe(400)
}, T)

test('deleting the branch deletes the worktree; the session is archived, and gets a new one when it goes on', async () => {
  const id = await begin('To be deleted'); await w.admin.idle(id); const t = (await w.admin.thread(id))!, url = `/api/projects/${project}/branches`, row = async () => (await w.admin.ok('POST', url, { fetch: false })).branches.find((x: any) => x.name === t.branch), n = trees()
  const del = (x: any, more = {}) => w.admin.req('POST', url + '/delete', { name: t.branch, local: x.local.sha, remote: null, force: false, worktree: { path: x.usedIn, changed: x.tree.changed }, ...more })
  const x = await row(); expect(x).toMatchObject({ usedIn: t.path, tree: { changed: 0, why: null } })
  await w.admin.say(id, '!sleep 1500'); expect((await row()).tree.why).toMatch(/session is working/); expect((await del(x, { force: true })).status).toBe(502); await w.admin.idle(id)
  const p = await (await b.newContext({ viewport: { width: 1280, height: 860 }, colorScheme: 'dark', reducedMotion: 'reduce' })).newPage(); p.setDefaultTimeout(6000); p.on('pageerror', (e) => errors.push(e.message))
  await p.goto(w.origin); await p.getByRole('link', { name: /Sign in/ }).click(); await p.getByRole('link', { name: 'Derek McTavish' }).click(); await p.locator('.app .main').waitFor(); writeFileSync(join(t.path, 'draft.txt'), 'x'); await p.goto(`${w.origin}/p/${project}/branches`)
  await p.locator('.branch', { hasText: t.branch }).getByText(/1 uncommitted change/).waitFor(); await p.getByRole('button', { name: 'Delete ' + t.branch }).click(); const d = p.getByRole('dialog'); await d.getByText(/1 uncommitted change in the worktree will be lost/).waitFor(); await d.getByText(/“To be deleted” is archived/).waitFor(); await sleep(150); await p.screenshot({ path: join(shots, '147-worktree-delete.png') })
  await p.setViewportSize({ width: 390, height: 844 }); await sleep(150); await p.screenshot({ path: join(shots, '148-worktree-delete-phone.png') }); expect(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true); expect(await d.evaluate((e) => [...e.querySelectorAll('p,small')].every((x) => x.getBoundingClientRect().right <= innerWidth))).toBe(true); await p.setViewportSize({ width: 1280, height: 860 })
  await d.getByRole('button', { name: 'Delete anyway' }).click(); await d.waitFor({ state: 'detached' }); expect(existsSync(join(t.path, '..'))).toBe(false); expect(trees()).toBe(n - 1); expect(git(repo, 'branch', '--list', t.branch)).toBe(''); expect(existsSync(repo)).toBe(true)
  await p.goto(`${w.origin}/s/${id}`); await p.getByText('Heard: To be deleted').first().waitFor(); await p.getByPlaceholder('Message Claude in a new worktree').waitFor(); expect((await w.admin.thread(id)).archived).toBe(true); expect((await w.admin.req('GET', `/api/threads/${id}/diff`)).body.error).toMatch(/was deleted/); await sleep(150); await p.screenshot({ path: join(shots, '149-worktree-gone.png') })
  expect((await w.admin.req('POST', `/api/threads/${id}/messages`, msg('Go on'))).status).toBe(200); await w.admin.idle(id); const back = (await w.admin.thread(id))!; expect(back).toMatchObject({ archived: false, path: t.path, lastStatus: 'completed' }); expect(back.branch).toBe(t.branch); expect(existsSync(join(back.path, 'README.md'))).toBe(true); expect(existsSync(join(back.path, 'draft.txt'))).toBe(false)
  // Deleted by hand, with the branch still there: it goes on from that branch.
  writeFileSync(join(back.path, 'kept.txt'), 'x'); git(back.path, 'add', '.'); git(back.path, 'commit', '-qm', 'Kept'); rmSync(back.path, { recursive: true }); w.machines.snotrock!.proc!.kill('SIGINT'); await until('offline', async () => !(await w.admin.state()).machines[0].online); await w.run('snotrock')
  expect((await w.admin.req('POST', `/api/threads/${id}/messages`, msg('Again'))).status).toBe(200); await w.admin.idle(id); expect(existsSync(join(back.path, 'kept.txt'))).toBe(true); expect(await w.admin.thread(id)).toMatchObject({ path: t.path, branch: t.branch })
  expect((await w.admin.ok('GET', '/api/audit')).find((a: any) => a.action === 'branch.deleted').detail).toMatchObject({ name: t.branch, worktree: { path: t.path, changed: 1 } })
  // Merged ones together: ones with changes are left out.
  const c = await begin('Has a draft'); await w.admin.idle(c); const keep = (await w.admin.thread(c))!; writeFileSync(join(keep.path, 'draft.txt'), 'x'); await p.goto(`${w.origin}/p/${project}/branches`); await p.getByRole('button', { name: 'Delete merged…' }).click(); await d.getByText(/worktrees? will be deleted too/).waitFor(); expect(await d.getByText(keep.branch!).count()).toBe(0); await sleep(150); await p.screenshot({ path: join(shots, '150-worktrees-delete-merged.png') }); await p.context().close()
}, 30_000)

test('in the browser: the choice, the project default, and where worktrees are shown', async () => {
  for (const phone of [false, true]) {
    await edit({ worktree: false, setup: 'echo set up', copy: '.env' }); const title = phone ? 'From the phone' : 'From the page'
    const p = await (await b.newContext({ viewport: phone ? { width: 390, height: 844 } : { width: 1280, height: 860 }, colorScheme: phone ? 'light' : 'dark', hasTouch: phone, isMobile: phone, reducedMotion: 'reduce' })).newPage(); p.setDefaultTimeout(6000); p.on('pageerror', (e) => errors.push(e.message))
    await p.goto(w.origin); await p.getByRole('link', { name: /Sign in/ }).click(); await p.getByRole('link', { name: 'Derek McTavish' }).click(); await p.locator('.app .main').waitFor(); await p.goto(`${w.origin}/p/${project}`)
    const box = p.getByRole('combobox', { name: 'Message' }), on = (name: string) => p.locator('.segment label.on', { hasText: name }); await on('Project folder').waitFor()
    const busy = await w.admin.start(await w.target('snotrock'), '!sleep 2500'); await p.getByText('is working in this folder').waitFor(); writeFileSync(join(repo, 'README.md'), 'changed ' + phone)
    await p.locator('.segment').getByText('New worktree').click(); await on('New worktree').waitFor(); await p.getByText('1 uncommitted change in the folder is not in it.').waitFor(); await p.getByLabel('Start from').click(); await p.getByRole('option', { name: 'older', exact: true }).click()
    await p.screenshot({ path: join(shots, phone ? '141-worktree-phone.png' : '140-worktree.png') }); expect(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    await p.getByLabel('Worktree name').fill(phone ? 'From the phone' : 'From the page'); await box.fill(title); await box.press(phone ? 'Control+Enter' : 'Enter'); await p.waitForURL(/\/s\//); await p.locator('.md').getByText('Heard: ' + title).waitFor(); await p.getByText(/^Setup/).first().waitFor(); await p.locator('header').getByText(/^sessions\/from-the-(page|phone)$/).waitFor(); await p.locator('header').getByRole('link', { name: /^Worktree / }).waitFor()
    await sleep(150); await p.screenshot({ path: join(shots, phone ? '143-worktree-session-phone.png' : '142-worktree-session.png') }); git(repo, 'checkout', '-q', '--', 'README.md'); await w.admin.idle(busy)
    const t = (await w.admin.state()).threads.find((t: any) => t.title === title); expect(existsSync(join(t.path, 'later.txt'))).toBe(false)
    await p.goto(`${w.origin}/p/${project}/branches`); const row = p.locator('.branch', { hasText: t.branch }); await row.waitFor(); expect(await p.getByLabel('Search branches').evaluate((e) => parseFloat(getComputedStyle(e).paddingLeft))).toBeGreaterThan(26); if (!phone) { await p.screenshot({ path: join(shots, '144-worktree-branches.png') }); await row.getByRole('link', { name: 'Worktree' }).click(); await p.waitForURL('**/s/' + t.id) }
    // The project can make it the usual choice.
    await p.goto(`${w.origin}/p/${project}`); await p.getByRole('button', { name: 'Project settings' }).click(); const d = p.getByRole('dialog', { name: 'Project settings' }); expect(await d.getByLabel('Setup command for new worktrees').inputValue()).toBe('echo set up'); expect(await d.getByLabel('Files to copy into new worktrees').inputValue()).toBe('.env')
    await d.getByLabel('Sessions work in').click(); await p.getByRole('option', { name: /A new worktree each/ }).click(); await sleep(100); await p.screenshot({ path: join(shots, phone ? '146-worktree-settings-phone.png' : '145-worktree-settings.png') }); await d.getByRole('button', { name: 'Save' }).click(); await d.waitFor({ state: 'detached' }); await on('New worktree').waitFor()
    // Worktrees do not crowd the list of projects, but can be found.
    if (!phone) { await p.goto(w.origin + '/new'); await p.getByRole('option', { name: /Outboard/ }).first().waitFor(); expect(await p.locator('.options-list [role=option]', { hasText: 'worktree' }).count()).toBe(0); await p.getByPlaceholder('Search projects').fill('from-the-page'); await p.locator('.options-list [role=option]', { hasText: 'worktree' }).waitFor() }
    await p.context().close()
  }
  expect(errors).toEqual([])
}, 50_000)
