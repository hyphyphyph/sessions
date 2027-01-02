// The pages for boxes. The hub and the daemon here know nothing of them yet, so their answers are made up.
import { afterAll, beforeAll, expect, test } from 'vitest'
import { chromium, type Browser, type Page } from 'playwright'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { BoxRepo, MachineView, ProjectView, ThreadSummary } from '../packages/protocol/index.ts'
import { byRepo, noBoxes, repoName, reposIn, reposWrong } from '../packages/web/repos.ts'
import { sleep, until, world, type World } from './fixture.ts'
let w: World, b: Browser
const errors: string[] = [], shots = join(import.meta.dirname, '../test-results'), SHOP = '11111111-1111-4111-8111-111111111111', WHY = 'Podman is not reachable. On the machine, run: systemctl --user enable --now podman.socket'
const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGmadeUpKeyForTheTestsOnlyNotARealOne00 jibjarb-shop'
const ids: Record<'box' | 'system' | 'empty', string> = { box: '', system: '', empty: '' }
beforeAll(async () => {
  mkdirSync(shots, { recursive: true }); w = await world({ machines: ['snotrock', 'dunlin'] }); b = await chromium.launch(); const home = { machineId: w.machines.snotrock!.id, checkoutId: 'home', profileId: 'personal' }
  ids.box = await w.admin.start(home, '!say The checkout page is done.'); ids.system = await w.admin.start(home, '!say The disk is fine.'); ids.empty = await w.admin.start(home, '!say Nothing here.'); for (const id of Object.values(ids)) await w.admin.idle(id)
  for (const [id, title] of [[ids.box, 'Add a checkout page'], [ids.system, 'Look at the disk'], [ids.empty, 'Try an idea']]) await w.admin.ok('PATCH', `/api/threads/${id}`, { title })
}, 120_000)
afterAll(async () => { await b?.close(); await w?.close() })

const repo = (name: string, x: Partial<BoxRepo> = {}): BoxRepo => ({ path: '/home/agent/' + name, branch: 'main', changed: 0, ahead: 0, ...x })
const shop = (): ProjectView => ({ id: SHOP, name: 'Shop', key: 'box:' + SHOP, createdAt: Date.now(), machineId: w.machines.snotrock!.id, checkoutId: 'box:' + SHOP, path: '', profileId: null, model: null, permission: null, worktree: false, setup: 'pnpm install', copy: '', parallel: 4, empty: false, place: 'box', ownKey: false, repos: ['git@github.com:acme/storefront.git', 'https://github.com/acme/api'], image: null, logins: null })
/** What a test can change about the made-up answers. */
const fresh = () => ({ ready: true as boolean | null, why: WHY, direct: true, running: true, project: shop(), repos: [repo('storefront', { branch: 'sessions/checkout-page', changed: 3, ahead: 2 }), repo('api', { changed: 1 }), repo('design-tokens')], ports: [] as number[], agents: [] as string[], calls: [] as { method: string; path: string; body: any }[] })
type Fake = ReturnType<typeof fresh>
async function open(path: string, phone = false, f: Fake = fresh()) {
  const p = await (await b.newContext({ viewport: phone ? { width: 390, height: 844 } : { width: 1280, height: 860 }, colorScheme: phone ? 'light' : 'dark', hasTouch: phone, isMobile: phone, reducedMotion: 'reduce' })).newPage(); p.setDefaultTimeout(6000)
  p.on('pageerror', (e) => errors.push(e.message)); p.on('console', (m) => { if (['error', 'warning'].includes(m.type()) && !/40[149]|502|ERR_/.test(m.text())) errors.push(m.text()) })
  await p.route((u) => u.pathname === '/api/state', async (r) => {
    const a = await r.fetch(); if (!a.ok()) return r.fulfill({ response: a }); const s = await a.json(), own = w.machines.snotrock!.id
    s.projects = [f.project, ...s.projects.filter((x: ProjectView) => x.id !== SHOP)]
    s.machines = s.machines.map((m: MachineView) => ({ ...m, direct: f.direct, inventory: m.inventory && { ...m.inventory, boxes: m.id !== own || f.ready === null ? undefined : { ready: f.ready, ...(f.ready ? {} : { why: f.why }), list: [{ thread: ids.box, running: f.running, repos: f.repos, ports: f.ports }, { thread: ids.empty, running: true, repos: [], ports: [] }] } } }))
    s.threads = s.threads.map((t: ThreadSummary) => t.id === ids.system ? t : { ...t, box: true, path: '/home/agent', preview: `https://{port}-brisk-otter.preview.example`, target: { ...t.target, checkoutId: 'box:' + t.id }, ...(t.id === ids.box ? { project: 'Shop', projectId: SHOP, ...(f.agents.length ? { run: { id: 'r1', status: 'running', startedAt: Date.now(), background: null, agents: f.agents.map((name) => ({ id: name, name })) } } : {}) } : {}) })
    return r.fulfill({ response: a, json: s })
  })
  await p.goto(w.origin); await p.getByRole('link', { name: /Sign in/ }).click(); await p.getByRole('link', { name: 'Derek McTavish' }).click(); await p.locator('.app .main').waitFor(); await p.goto(w.origin + path); return p
}
/** Answers a request with what `f` gives back, and remembers it. */
const answer = (p: Page, f: Fake, path: string | RegExp, give: (body: any, method: string, url: URL) => { status?: number; json: unknown } | null) => p.route((u) => typeof path === 'string' ? u.pathname === path : path.test(u.pathname), async (r) => { const q = r.request(), u = new URL(q.url()), body = q.postDataJSON(), a = give(body, q.method(), u); if (!a) return r.fallback(); f.calls.push({ method: q.method(), path: u.pathname + u.search, body }); await r.fulfill({ status: a.status ?? 200, json: a.json }) })
const shot = async (p: Page, n: string) => { await sleep(200); await p.screenshot({ path: join(shots, n + '.png') }); expect(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth), n + ' scrolls sideways').toBe(true) }
/** Lets answers that are on their way go first. */
const leave = async (p: Page) => { await p.unrouteAll({ behavior: 'ignoreErrors' }); await p.context().close() }
/** Has the hub say that something changed. */
const poke = () => w.admin.ok('PATCH', `/api/threads/${ids.empty}`, { title: 'Try an idea' })

test('addresses, reasons and changed files', () => {
  expect(reposIn(' git@github.com:a/b.git\n\nhttps://x.org/c \nhttps://x.org/c')).toEqual(['git@github.com:a/b.git', 'https://x.org/c']); expect(reposWrong('https://x.org/c')).toBe(''); for (const x of ['/etc', '--upload-pack=x', 'https://me:secret@x.org/c', 'https://x.org/../c']) expect(reposWrong('https://x.org/c\n' + x)).toContain(`“${x}”`)
  expect(['git@github.com:a/b.git', 'https://x.org/c/', 'ssh://git@x.org:22/d.git'].map(repoName)).toEqual(['b', 'c', 'd'])
  const m = (boxes?: object) => ({ name: 'snotrock', inventory: { boxes } }) as unknown as MachineView; expect(noBoxes(m({ ready: true, list: [] }))).toBe(null); expect(noBoxes(m({ ready: false, why: WHY, list: [] }))).toBe(WHY); expect(noBoxes(m())).toMatch(/has to update/)
  const d = (path: string) => ({ path, diff: '', additions: 1, deletions: 0 }), g = byRepo([d('app/a.ts'), d('/home/agent/app/sub/b.ts'), d('notes.txt')], [repo('app'), repo('app/sub')]); expect(g.map((x) => [x.name, x.files.map((f) => f.path)])).toEqual([['app', ['a.ts']], ['sub', ['b.ts']], ['Other files', ['notes.txt']]]); expect(byRepo([d('src/a.ts')], [repo('app')])[0]).toMatchObject({ name: 'app', files: [{ path: 'src/a.ts' }] })
})

for (const phone of [false, true]) test.concurrent(`a new project for boxes, ${phone ? 'phone' : 'desktop'}`, async () => {
  const f = fresh(), p = await open('/new-project', phone, f), end = phone ? '-phone' : '', make = p.getByRole('button', { name: 'Create project' }); f.project = { ...f.project, empty: true }
  await answer(p, f, '/api/projects', (_b, m) => m === 'POST' ? { json: { id: SHOP } } : null); await answer(p, f, `/api/projects/${SHOP}/key`, () => ({ json: { publicKey: KEY, own: false } }))
  await p.getByLabel('Machine').click(); await p.getByRole('option', { name: 'snotrock' }).click(); await p.getByRole('radio', { name: 'In boxes' }).waitFor({ state: 'attached' }); expect(await p.getByRole('radio', { name: 'In boxes' }).isChecked()).toBe(true); expect(await make.isDisabled()).toBe(true)
  await p.getByLabel('Repositories').fill('git@github.com:acme/shop.git\n/etc/passwd'); expect(await p.getByLabel('Project name').inputValue()).toBe('shop'); await p.getByLabel('Project name').focus(); await p.getByRole('alert').getByText('“/etc/passwd” is not an address').waitFor(); expect(await make.isDisabled()).toBe(true); await shot(p, '200-new-project-wrong' + end)
  await p.getByLabel('Repositories').fill('git@github.com:acme/shop.git\nhttps://github.com/acme/api'); await p.getByLabel('Project name').fill('Shop'); await p.getByRole('button', { name: 'Advanced' }).click(); await p.getByLabel('Image').fill('docker.io/library/node:26'); await shot(p, '201-new-project' + end); await make.click(); await p.waitForURL('**/p/' + SHOP)
  expect(f.calls[0]!.body).toEqual({ machineId: w.machines.snotrock!.id, name: 'Shop', repos: ['git@github.com:acme/shop.git', 'https://github.com/acme/api'], image: 'docker.io/library/node:26' })
  // Before the first session, its key is at hand.
  await p.getByText(KEY).waitFor(); await p.getByRole('button', { name: 'Copy the key' }).waitFor(); await shot(p, '202-project' + end)
  // The machine itself is the second way.
  await p.goto(w.origin + '/new-project'); await p.getByLabel('Machine').click(); await p.getByRole('option', { name: 'snotrock' }).click(); await p.getByText('Directly in a folder').click(); await p.getByRole('listbox', { name: 'Projects' }).getByText('Outboard').waitFor(); await shot(p, '203-open-folder' + end); await leave(p)
  const g = { ...fresh(), direct: false }, q = await open('/new-project', phone, g); await q.getByLabel('Repositories').waitFor(); expect(await q.getByText('Directly in a folder').count()).toBe(0); await leave(q)
}, 40_000)

for (const phone of [false, true]) test.concurrent(`a new session, ${phone ? 'phone' : 'desktop'}`, async () => {
  const f = fresh(), p = await open('/p/' + SHOP, phone, f), end = phone ? '-phone' : '', box = p.getByRole('combobox', { name: 'Message' }), send = p.getByRole('button', { name: 'Send' }), body = () => f.calls.at(-1)!.body
  await answer(p, f, '/api/threads', () => ({ json: { id: ids.box } }))
  // A project for boxes asks nothing more.
  await p.getByText('storefront, api · snotrock').waitFor(); expect(await p.getByRole('button', { name: 'Change folder' }).count()).toBe(0); await shot(p, '204-in-project' + end); await box.fill('Hello'); await send.click(); await p.waitForURL('**/s/' + ids.box); expect(body()).toMatchObject({ target: { machineId: w.machines.snotrock!.id, checkoutId: 'box' }, projectId: SHOP, worktree: null })
  await p.goto(w.origin + '/new'); await p.getByRole('option').filter({ hasText: 'Shop' }).and(p.locator('[aria-selected=true]')).waitFor() // the last choice
  await p.getByRole('button', { name: /^Empty box/ }).click(); await shot(p, '205-empty-box' + end); await box.fill('Hello'); await send.click(); await p.waitForURL('**/s/' + ids.box); expect(body()).toMatchObject({ target: { checkoutId: 'box' }, projectId: null })
  await p.goto(w.origin + '/new'); await p.getByRole('button', { name: /^On this machine/ }).click(); await p.getByText('This is a system session.').waitFor(); await shot(p, '206-system-session' + end); await box.fill('Hello'); await send.click(); await p.waitForURL('**/s/' + ids.box); expect(body()).toMatchObject({ target: { checkoutId: 'home' } })
  // Not ready: why, and what to run. The machine itself can still be used.
  f.ready = false; await p.goto(w.origin + '/new'); await p.getByRole('button', { name: /^Empty box/ }).click(); const note = p.getByRole('status', { name: 'Boxes on snotrock' }); await note.getByText('systemctl --user enable --now podman.socket').waitFor(); await box.fill('Hello'); expect(await send.isDisabled()).toBe(true); await shot(p, '207-not-ready' + end); await p.getByRole('button', { name: /^On this machine/ }).click(); await until('possible', async () => !(await send.isDisabled()))
  await p.goto(w.origin + '/p/' + SHOP); await note.waitFor(); await shot(p, '208-project-not-ready' + end)
  // Only boxes: no folders, and no system session.
  f.ready = true; f.direct = false; await p.goto(w.origin + '/new'); await p.getByRole('button', { name: /^Empty box/ }).waitFor(); expect(await p.getByRole('button', { name: /^On this machine/ }).count()).toBe(0); await p.getByRole('option').filter({ hasText: 'Shop' }).waitFor(); expect(await p.getByRole('option').count()).toBe(1); await shot(p, '209-only-boxes' + end); await leave(p)
}, 120_000)

for (const phone of [false, true]) test.concurrent(`a session in a box, ${phone ? 'phone' : 'desktop'}`, async () => {
  const f = fresh(), p = await open('/s/' + ids.box, phone, f), end = phone ? '-phone' : '', head = p.locator('header.session'), sheet = (name: string) => p.getByRole('dialog', { name })
  await answer(p, f, `/api/threads/${ids.box}/diff`, () => ({ json: { files: [{ path: 'storefront/src/pages/checkout.tsx', diff: '@@ -1,2 +1,3 @@\n import { Cart } from "./cart"\n+import { Pay } from "./pay"\n export default Checkout', additions: 1, deletions: 0 }, { path: 'storefront/package.json', diff: '@@ -1 +1 @@\n-1\n+2', additions: 1, deletions: 1 }, { path: 'api/src/orders.ts', diff: '@@ -4 +4 @@\n-old\n+new', additions: 1, deletions: 1 }], truncated: false, branch: null, head: null } }))
  await head.getByText('3 repositories').waitFor(); await head.getByText('· 2 changed · 1 unpushed').waitFor(); expect(await p.getByLabel('Open preview').count()).toBe(0); await p.getByText('The checkout page is done.').last().waitFor(); await shot(p, '210-box' + end)
  // A new port appears by itself. One opens at once, several are a menu.
  f.ports = [3000]; await poke(); const link = head.getByRole('link', { name: 'Open preview' }); await link.waitFor(); expect(await link.getAttribute('href')).toBe('https://3000-brisk-otter.preview.example'); expect([await link.getAttribute('target'), await link.getAttribute('rel')]).toEqual(['_blank', 'noopener']); await shot(p, '211-preview' + end)
  f.ports = [5173, 3000]; await poke(); await p.context().route(/preview\.example/, (r) => r.fulfill({ contentType: 'text/html', body: '<title>Shop</title>' })); await head.getByRole('button', { name: 'Open preview' }).click(); await p.getByRole('menuitem', { name: 'Port 5173' }).waitFor(); await shot(p, '212-previews' + end); const [tab] = await Promise.all([p.context().waitForEvent('page'), p.getByRole('menuitem', { name: 'Port 5173' }).click()]); await tab.waitForURL(/5173-brisk-otter/); expect(await tab.evaluate(() => opener)).toBe(null); await tab.close()
  await head.getByRole('button', { name: /^Box:/ }).click(); await sheet('Box of this session').getByText('3 changed files · 2 unpushed commits').waitFor(); await sheet('Box of this session').getByText('All pushed').waitFor(); await shot(p, '213-box-sheet' + end)
  await sheet('Box of this session').getByRole('button', { name: 'Show changes' }).click(); const part = sheet('Changes').getByRole('region', { name: 'storefront' }); await part.getByText('src/pages/checkout.tsx').waitFor(); await sheet('Changes').getByRole('region', { name: 'api' }).getByText('src/orders.ts').waitFor(); await shot(p, '214-changes' + end); await p.keyboard.press('Escape')
  // One repository is named with its branch.
  f.repos = [repo('storefront', { branch: 'sessions/checkout-page', changed: 3, ahead: 2 })]; await poke(); await head.getByText('sessions/checkout-page').waitFor(); await head.getByText('· 3 changed · 2 unpushed').waitFor(); await shot(p, '215-one-repository' + end); f.agents = ['Write the tests', 'Check the styles']; await poke(); await head.getByText('2 agents').waitFor(); await shot(p, '227-agents' + end); expect((await head.boundingBox())!.height).toBeLessThan(90); f.agents = []; await poke(); await head.getByText('2 agents').waitFor({ state: 'detached' })
  // Stopping, and deleting only after saying what is lost.
  await answer(p, f, `/api/threads/${ids.box}/box/stop`, () => { f.running = false; return { json: { ok: true } } }); await answer(p, f, `/api/threads/${ids.box}`, (_b, m, u) => m !== 'DELETE' ? null : u.searchParams.get('force') === '1' ? { json: { ok: true } } : { status: 409, json: { error: 'The box has work that is nowhere else.', repos: f.repos } })
  const options = head.getByRole('button', { name: 'Session options' }); await options.click(); await shot(p, '216-session-menu' + end); await sheet('Session').getByRole('button', { name: 'Stop the box' }).click(); await p.getByText('The box is stopped. The next message starts it again.').waitFor(); await poke(); await head.getByText('stopped').waitFor(); expect(await p.getByLabel('Open preview').count()).toBe(0); await p.getByText('The box is stopped.').waitFor({ state: 'detached' })
  await options.click(); expect(await sheet('Session').getByRole('button', { name: 'Stop the box' }).count()).toBe(0); await sheet('Session').getByRole('button', { name: 'Delete…' }).click(); await sheet('Session').getByText('Its box is deleted too').waitFor(); await sheet('Session').getByRole('button', { name: 'Delete session' }).click(); await sheet('Session').getByText('This work is only in the box.').waitFor(); await sheet('Session').getByText('3 changed files · 2 unpushed commits').waitFor(); expect(f.calls.filter((c) => c.method === 'DELETE').map((c) => c.path)).toEqual([`/api/threads/${ids.box}`]); await shot(p, '217-delete' + end)
  await sheet('Session').getByRole('button', { name: 'Keep' }).click(); await sheet('Session').getByRole('button', { name: 'Delete…' }).click(); await sheet('Session').getByRole('button', { name: 'Delete session' }).click(); await sheet('Session').getByRole('button', { name: 'Delete and lose this work' }).click(); await p.waitForURL('**/new'); expect(f.calls.at(-1)!.path).toBe(`/api/threads/${ids.box}?force=1`); await leave(p)
}, 120_000)

for (const phone of [false, true]) test.concurrent(`another login, and the marks of a system session, ${phone ? 'phone' : 'desktop'}`, async () => {
  const f = fresh(), p = await open('/s/' + ids.box, phone, f), end = phone ? '-phone' : ''; f.project = { ...f.project, logins: ['personal', 'work'] }; await poke()
  const said = { session: '', to: '' }; await answer(p, f, `/api/threads/${ids.box}/handoffs`, (b) => { said.to = b.profileId; return { json: { id: 'h1', mode: 'native', sameHost: true, from: {}, to: {}, blockers: [], context: '', omitted: [], inspection: null, destination: '/home/agent', crosses: [] } } }); await answer(p, f, '/api/handoffs/h1/cancel', () => ({ json: { ok: true } }))
  await p.getByRole('button', { name: /^Destination/ }).click(); const d = p.getByRole('dialog', { name: 'Continue on' }); await d.getByText('Stays in its box', { exact: true }).waitFor(); expect(said.to).toBe('work'); expect(await d.getByLabel('Machine').count()).toBe(0); await shot(p, '218-continue' + end); await d.getByLabel('Login').click(); expect(await p.getByRole('option').allInnerTexts()).toEqual([expect.stringContaining('current'), expect.stringContaining('Work')]); await p.keyboard.press('Escape'); await p.keyboard.press('Escape')
  await p.goto(`${w.origin}/s/${ids.system}`); await p.locator('header.session').getByText('System session').waitFor(); await p.getByText('The disk is fine.').last().waitFor(); await shot(p, '219-system' + end)
  if (phone) await p.getByRole('button', { name: 'Open sessions' }).click(); const row = p.getByRole('link', { name: /Look at the disk/ }); await row.getByText('System session').waitFor({ state: 'attached' }); expect(await p.getByRole('link', { name: /Try an idea/ }).getByText('System session').count()).toBe(0); expect(await p.getByRole('link', { name: 'Branches of Shop' }).count()).toBe(0); if (phone) await shot(p, '220-sidebar-phone')
  await leave(p)
}, 40_000)

for (const phone of [false, true]) test.concurrent(`project settings, ${phone ? 'phone' : 'desktop'}`, async () => {
  const f = fresh(), p = await open('/p/' + SHOP, phone, f), end = phone ? '-phone' : '', d = p.getByRole('dialog', { name: 'Project settings' }), pick = async (label: string, name: string | RegExp) => { await d.getByLabel(label, { exact: true }).click(); await p.getByRole('option', { name }).click() }
  await answer(p, f, `/api/projects/${SHOP}/key`, () => ({ json: { publicKey: KEY, own: true } })); await answer(p, f, '/api/projects/' + SHOP, (_b, m) => m === 'PUT' ? { json: { ok: true } } : null)
  await p.getByRole('button', { name: 'Project settings' }).click(); await d.getByText(KEY).waitFor(); await d.getByText('snotrock still uses a key of its own').waitFor() /* an old daemon */; for (const x of ['Folder', 'Sessions work in', 'Files to copy into new worktrees']) expect(await d.getByLabel(x, { exact: true }).count(), x).toBe(0); await shot(p, '221-settings' + end)
  await pick('Login', /Codex/); await pick('Logins in the box', 'Only some'); await d.getByText('Codex · Work').last().click(); await until('no login that is not in the box', async () => (await d.getByLabel('Login', { exact: true }).innerText()).includes('The one chosen last')); await d.getByRole('region', { name: 'SSH key' }).scrollIntoViewIfNeeded(); await shot(p, '222-settings-logins' + end)
  await d.getByLabel('Setup command').fill('pnpm i'); await d.getByRole('button', { name: 'Save' }).click(); await d.waitFor({ state: 'detached' }); expect(f.calls.at(-1)!.body).toMatchObject({ place: 'box', checkoutId: 'box:' + SHOP, repos: f.project.repos, image: null, logins: ['personal', 'work'], setup: 'pnpm i', profileId: null })
  // To the machine, where it needs a folder.
  await p.getByRole('button', { name: 'Project settings' }).click(); await d.getByText('This machine', { exact: true }).click(); await d.getByLabel('Sessions work in').waitFor(); expect(await d.getByLabel('Repositories').count()).toBe(0); expect(await d.getByRole('button', { name: 'Save' }).isDisabled()).toBe(true); await pick('Folder', /outboard/); await shot(p, '223-settings-machine' + end); await d.getByRole('button', { name: 'Save' }).click(); await d.waitFor({ state: 'detached' }); expect(f.calls.at(-1)!.body).toMatchObject({ place: 'machine', checkoutId: (await w.target('snotrock')).checkoutId }); await leave(p)
}, 40_000)

for (const phone of [false, true]) test.concurrent(`machines and who may use them directly, ${phone ? 'phone' : 'desktop'}`, async () => {
  const f = { ...fresh(), ready: false }, p = await open('/new', phone, f), end = phone ? '-phone' : '', d = p.getByRole('dialog', { name: 'Machines' }), card = (name: string) => d.locator('.machine').filter({ has: p.locator('b', { hasText: new RegExp(`^${name}$`) }) })
  if (phone) await p.getByRole('button', { name: 'Open sessions' }).click(); await p.getByRole('button', { name: /^Machines/ }).click(); await card('snotrock').getByText('systemctl --user enable --now podman.socket').waitFor(); await card('dunlin').getByText('has to update before it can run boxes').waitFor(); await shot(p, '224-machines' + end); f.ready = true; await poke(); await card('snotrock').getByText('Boxes are ready').waitFor(); await shot(p, '225-machines-ready' + end)
  let direct = false; await answer(p, f, `/api/machines/${w.machines.snotrock!.id}/access`, (b, m) => { if (m === 'POST') direct = b.direct; return { json: m === 'POST' ? { ok: true } : { users: [{ id: 'u1', name: 'Alex Rowan', isAdmin: false, granted: true, effective: true, direct }, { id: 'u2', name: 'Derek McTavish', isAdmin: true, granted: true, effective: true, direct: false }, { id: 'u3', name: 'Sam Ito', isAdmin: false, granted: false, effective: false, direct: false }], groups: ['devs'] } } })
  await card('snotrock').getByRole('button', { name: 'Access' }).click(); const a = p.getByRole('dialog', { name: 'snotrock access' }), may = a.getByRole('checkbox', { name: /May also run directly/ }); await may.first().waitFor({ state: 'attached' }); expect(await may.count()).toBe(2); expect([await may.nth(0).isChecked(), await may.nth(1).isChecked(), await may.nth(1).isDisabled()]).toEqual([false, true, true]); await shot(p, '226-access' + end)
  await a.getByText('May also run directly on this machine', { exact: true }).first().click(); await until('on', () => may.first().isChecked()); expect(f.calls.find((c) => c.method === 'POST')!.body).toEqual({ userId: 'u1', direct: true }); await leave(p)
}, 40_000)
test.concurrent('a schedule for boxes, and no list of branches', async () => {
  const f = fresh(), p = await open('/schedules', false, f); await p.getByRole('button', { name: 'New schedule' }).click(); const d = p.getByRole('dialog', { name: 'New schedule' }); await d.getByLabel('Project').click(); await p.getByRole('option', { name: 'Shop' }).click(); await d.getByText('In a new box').waitFor(); expect(await d.getByText('dunlin', { exact: true }).count()).toBe(0); await shot(p, '228-schedule')
  f.ready = false; await poke(); await d.getByText('Boxes are not ready on the machine of this project.').waitFor(); await p.goto(`${w.origin}/p/${SHOP}/branches`); await p.getByText('Every box has its own branches').waitFor(); await leave(p)
}, 40_000)
test('nothing was logged as an error along the way', () => expect(errors).toEqual([]))
