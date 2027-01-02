// Git access and moving boxes, as the pages show them. The answers of the hub are made up, and GitHub is never asked.
import { afterAll, beforeAll, expect, test } from 'vitest'
import { chromium, type Browser, type Page } from 'playwright'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { GitHubRepo, GitView, HandoffPreview, MachineView, ProjectView, ThreadSummary } from '../packages/protocol/index.ts'
import { gitHubName, hostOf } from '../packages/web/repos.ts'
import { sleep, until, world, type World } from './fixture.ts'
let w: World, b: Browser, session = ''
const errors: string[] = [], shots = join(import.meta.dirname, '../test-results'), SHOP = '11111111-1111-4111-8111-111111111111', GITHUB = 'https://github.example', INSTALL = GITHUB + '/apps/jibjarb/installations/new'
const MINE = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGmadeUpKeyOfTheUserForTheTestsOnly00000 jibjarb', NEXT = MINE.replace('OfTheUser', 'ThatIsNewer'), OWN = MINE.replace('OfTheUser', 'OfAProject')
beforeAll(async () => { mkdirSync(shots, { recursive: true }); w = await world({ machines: ['snotrock', 'dunlin', 'wigeon'] }); b = await chromium.launch(); session = await w.admin.start({ machineId: w.machines.snotrock!.id, checkoutId: 'home', profileId: 'personal' }, '!say The checkout page is done.'); await w.admin.idle(session); await w.admin.ok('PATCH', `/api/threads/${session}`, { title: 'Add a checkout page' }) }, 90_000)
afterAll(async () => { await b?.close(); await w?.close() })

const DAY = 86_400_000, repo = (name: string, days: number, x: Partial<GitHubRepo> = {}): GitHubRepo => ({ name, url: `${GITHUB}/${name}.git`, private: false, push: true, updatedAt: Date.now() - days * DAY, ...x })
const REPOS = () => [repo('acme/storefront', 0.1, { private: true }), repo('acme/api', 1, { private: true }), repo('derek/dotfiles', 3), repo('acme/design-tokens', 9), repo('acme/a-repository-with-quite-a-long-name-for-a-phone', 20, { private: true }), repo('upstream/handbook', 41, { push: false })]
const project = (x: Partial<ProjectView> = {}): ProjectView => ({ id: SHOP, name: 'Shop', key: 'box:' + SHOP, createdAt: Date.now(), machineId: w.machines.snotrock!.id, checkoutId: 'box:' + SHOP, path: '', profileId: null, model: null, permission: null, worktree: false, setup: 'pnpm install', copy: '', parallel: 4, empty: true, place: 'box', ownKey: false, repos: [`${GITHUB}/acme/storefront.git`], image: null, logins: null, ...x })
/** What a test can change about the made-up answers. */
const fresh = (x: { app?: boolean; login?: string | null } = {}) => ({ git: { publicKey: MINE, github: { app: true, login: 'derek' as string | null, installUrl: INSTALL as string | null, problem: null as string | null, ...x } } satisfies GitView as GitView, repos: REPOS(), admin: true, moved: false, project: project(), calls: [] as { method: string; path: string; body: any }[] })
type Fake = ReturnType<typeof fresh>
/** Answers a request with what `give` gives back, and remembers it. */
const answer = (p: Page, f: Fake, path: string | RegExp, give: (body: any, method: string, url: URL) => { status?: number; json: unknown } | null | Promise<{ status?: number; json: unknown }>) => p.route((u) => typeof path === 'string' ? u.pathname === path : path.test(u.pathname), async (r) => { const q = r.request(), u = new URL(q.url()), body = q.postDataJSON(), a = await give(body, q.method(), u); if (!a) return r.fallback(); f.calls.push({ method: q.method(), path: u.pathname + u.search, body }); await r.fulfill({ status: a.status ?? 200, json: a.json }).catch(() => {}) })
async function open(path: string, phone = false, f: Fake = fresh(), light = phone) {
  const p = await (await b.newContext({ viewport: phone ? { width: 390, height: 844 } : { width: 1280, height: 860 }, colorScheme: light ? 'light' : 'dark', hasTouch: phone, isMobile: phone, reducedMotion: 'reduce', serviceWorkers: 'block' })).newPage(); p.setDefaultTimeout(6000)
  p.on('pageerror', (e) => errors.push(e.message)); p.on('console', (m) => { if (['error', 'warning'].includes(m.type()) && !/40[149]|50[0-9]|ERR_|Service Worker registration blocked/.test(m.text())) errors.push(m.text()) })
  await p.route((u) => u.pathname === '/api/state', async (r) => {
    const a = await r.fetch(); if (!a.ok()) return r.fulfill({ response: a }); const s = await a.json(), old = w.machines.wigeon!.id
    s.me.isAdmin = f.admin; s.projects = [f.project, ...s.projects.filter((x: ProjectView) => x.id !== SHOP)]
    s.machines = s.machines.map((m: MachineView) => ({ ...m, inventory: m.inventory && { ...m.inventory, moves: m.id !== old, access: m.id !== old, boxes: m.id === old ? undefined : { ready: true, list: m.id === w.machines.snotrock!.id ? [{ thread: session, running: true, repos: [{ path: '/home/agent/storefront', branch: 'main', changed: 3, ahead: 2 }], ports: [] }] : [] } } }))
    s.threads = s.threads.map((t: ThreadSummary) => ({ ...t, box: true, project: 'Shop', projectId: SHOP, path: '/home/agent', target: { ...t.target, checkoutId: 'box:' + t.id, ...(f.moved ? { machineId: w.machines.dunlin!.id } : {}) } })); return r.fulfill({ response: a, json: s })
  })
  await answer(p, f, '/api/git', () => ({ json: f.git }))
  await answer(p, f, '/api/git/github/repos', (_b, _m, u) => ({ json: { repos: f.repos.filter((r) => r.name.includes(u.searchParams.get('q') ?? '')) } }))
  await p.goto(w.origin); await p.getByRole('link', { name: /Sign in/ }).click(); await p.getByRole('link', { name: 'Derek McTavish' }).click(); await p.waitForURL(/\/s\//); await p.goto(w.origin + path); return p
}
const shot = async (p: Page, n: string) => { await sleep(200); await p.screenshot({ path: join(shots, n + '.png') }); expect(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth), n + ' scrolls sideways').toBe(true) }
const leave = async (p: Page) => { await p.unrouteAll({ behavior: 'ignoreErrors' }); await p.context().close() }, back = async (p: Page) => { await sleep(350); await p.evaluate(() => dispatchEvent(new Event('focus'))) }
const made = (f: Fake, path: string, method = 'POST') => f.calls.filter((c) => c.path === path && c.method === method)

test('which addresses are at GitHub', () => {
  for (const u of ['https://github.com/Acme/Api', 'https://github.com/acme/api.git', 'https://github.com/acme/api/', 'git@github.com:acme/api.git', 'ssh://git@github.com/acme/api.git', 'ssh://git@github.com:22/acme/api']) expect(gitHubName(u), u).toBe('acme/api')
  for (const u of ['https://gitlab.com/acme/api', 'https://github.com.evil.example/acme/api', 'https://github.com/acme', 'https://x.org/github.com/acme/api', 'acme/api']) expect(gitHubName(u), u).toBe(null)
  expect(gitHubName('git@git.corp.example:a/b.c.git', 'git.corp.example')).toBe('a/b.c'); expect(['git@gitlab.com:a/b.git', 'ssh://git@x.org:22/a', 'https://y.org/a'].map(hostOf)).toEqual(['gitlab.com', 'x.org', 'y.org'])
})

for (const phone of [false, true]) test.concurrent(`the page for Git access, ${phone ? 'phone' : 'desktop'}`, async () => {
  const f = fresh({ login: null }), p = await open('/new', phone, f), end = phone ? '-phone' : '', gh = p.getByRole('region', { name: 'GitHub' }), ssh = p.getByRole('region', { name: 'SSH key for every other host' })
  // From the menu of the user, and from the search.
  if (phone) await p.getByRole('button', { name: 'Open sessions' }).click(); await p.getByRole('button', { name: 'Derek McTavish' }).click(); await shot(p, '240-menu' + end); await p.getByRole('dialog', { name: 'Settings' }).getByRole('link', { name: /Git access/ }).click(); await p.waitForURL('**/settings/git'); expect(await p.getByRole('dialog').count()).toBe(0)
  if (!phone) { await p.goto(w.origin + '/new'); await p.getByRole('option').first().waitFor(); await p.keyboard.press('Control+k'); await p.keyboard.type('git acc'); await p.getByRole('option', { name: 'Git access' }).waitFor(); await p.keyboard.press('Enter'); await p.waitForURL('**/settings/git') }
  const connect = gh.getByRole('link', { name: 'Connect GitHub' }); expect([await connect.getAttribute('href'), await connect.getAttribute('target')]).toEqual(['/auth/github', null]); await ssh.getByText('GitLab, Forgejo, Gitea, Tangled or your own server').waitFor(); expect(await p.getByRole('main').or(p.locator('section.main')).getByRole('region').count()).toBe(2); await ssh.getByText(MINE).waitFor(); await ssh.getByRole('button', { name: 'Copy the key' }).waitFor(); await shot(p, '241-connect' + end)
  // What the return address says is shown once.
  f.git.github.login = 'derek'; f.repos = []; await p.goto(w.origin + '/settings/git?done=connected'); await p.getByRole('status').getByText('GitHub is connected.').waitFor(); await until('gone from the address', () => !p.url().includes('?')); await gh.getByText('JibJarb may not use any repository yet.').waitFor(); const choose = gh.getByRole('link', { name: 'Choose repositories' }); expect([await choose.getAttribute('href'), await choose.getAttribute('target')]).toEqual([INSTALL, '_blank']); await shot(p, '242-connected' + end)
  // Coming back from GitHub, the list is as it is there now.
  f.repos = REPOS(); await back(p); await gh.getByText('6 repositories allowed').waitFor(); const rows = gh.getByRole('list', { name: 'Repositories JibJarb may use at GitHub' }).getByRole('listitem'); expect(await rows.count()).toBe(6); await rows.first().getByText('private').waitFor(); await rows.last().getByText('read only').waitFor()
  await p.reload(); await gh.getByText('Connected as').waitFor(); expect(await p.getByText('GitHub is connected.').count()).toBe(0); await shot(p, '243-repositories' + end)
  await p.goto(w.origin + '/settings/git?error=denied'); await p.getByRole('alert').getByText('it was declined there').waitFor(); await shot(p, '244-declined' + end); await p.getByRole('button', { name: 'Dismiss' }).click(); expect(await p.getByRole('alert').count()).toBe(0)
  await p.goto(w.origin + '/settings/git?error=Call+this+number'); await p.getByRole('alert').getByText('That did not work at GitHub.').waitFor(); expect(await p.getByText('Call this number').count()).toBe(0)
  // A new key, after a question.
  await answer(p, f, '/api/git/key', () => { f.git.publicKey = NEXT; return { json: { publicKey: NEXT } } }); await ssh.getByRole('button', { name: 'Make a new key…' }).click(); await ssh.getByText('The old key stops working at once.').waitFor(); await ssh.scrollIntoViewIfNeeded(); await shot(p, '245-new-key' + end); await ssh.getByRole('button', { name: 'Keep it' }).click(); expect(made(f, '/api/git/key')).toEqual([])
  await ssh.getByRole('button', { name: 'Make a new key…' }).click(); await ssh.getByRole('button', { name: 'Make a new key', exact: true }).click(); await ssh.getByText(NEXT).waitFor(); await ssh.getByText('This is your new key.').waitFor(); expect(await ssh.getByText(MINE).count()).toBe(0)
  // A problem, with what to do. Disconnecting asks too.
  f.git.github.problem = 'GitHub no longer accepts this connection. Connect again to go on.'; await back(p); await gh.getByRole('alert').getByText('no longer accepts').waitFor(); expect(await gh.getByRole('link', { name: 'Connect again' }).getAttribute('href')).toBe('/auth/github'); await shot(p, '246-problem' + end); f.git.github.problem = null; await back(p)
  await answer(p, f, '/api/git/github', (_b, m) => { if (m !== 'DELETE') return null; f.git.github.login = null; return { json: { ok: true } } }); await gh.getByRole('button', { name: 'Disconnect…' }).click(); expect(made(f, '/api/git/github', 'DELETE')).toEqual([]); await gh.getByRole('button', { name: 'Disconnect', exact: true }).click(); await connect.waitFor()
  // The key cannot be read any more.
  f.git.publicKey = ''; await back(p); await ssh.getByText('Your key can no longer be read.').waitFor(); await leave(p)
}, 60_000)

for (const phone of [false, true]) test.concurrent(`setting GitHub up, ${phone ? 'phone' : 'desktop'}`, async () => {
  const f = fresh({ app: false, login: null }), p = await open('/new', phone, f, !phone), end = phone ? '-phone' : '', gh = p.getByRole('region', { name: 'GitHub' }); f.git.github.installUrl = null; f.admin = false
  await p.goto(w.origin + '/settings/git'); await gh.getByText('An administrator has to set up GitHub once').waitFor(); await gh.getByText('Derek (ext. 12)').waitFor(); expect(await gh.getByRole('button').count()).toBe(0); await shot(p, '247-not-set-up' + end)
  // The hub has to let forms go to GitHub.
  f.admin = true; await p.route('**/settings/git', async (r) => { const a = await r.fetch(), h = a.headers(); await r.fulfill({ response: a, headers: { ...h, 'content-security-policy': h['content-security-policy']!.replace("form-action 'self'", `form-action 'self' ${GITHUB}`) } }) }); await p.reload()
  let sent = ''; await p.context().route((u) => u.origin === GITHUB, (r) => { sent = `${r.request().method()} ${r.request().url()} ${new URLSearchParams(r.request().postData() ?? '').get('manifest')}`; return r.fulfill({ contentType: 'text/html', body: '<title>GitHub</title>Create the app' }) }); await answer(p, f, '/api/git/github/app', (body) => ({ json: { url: `${GITHUB}/organizations/${body.organization}/settings/apps/new?state=s1`, manifest: { name: 'JibJarb' } } }))
  await gh.getByRole('button', { name: 'Set up GitHub' }).click(); await gh.getByText('An organization').click(); const go = gh.getByRole('button', { name: 'Continue at GitHub' }); expect(await go.isDisabled()).toBe(true); await gh.getByLabel('Name of the organization').fill('acme'); await shot(p, '248-set-up' + end)
  await go.click(); await p.waitForURL(GITHUB + '/**'); expect(sent).toBe(`POST ${GITHUB}/organizations/acme/settings/apps/new?state=s1 {"name":"JibJarb"}`); expect(made(f, '/api/git/github/app')[0]!.body).toEqual({ organization: 'acme' }); await leave(p)
}, 40_000)

for (const phone of [false, true]) test.concurrent(`repositories of a new project, ${phone ? 'phone' : 'desktop'}`, async () => {
  const f = fresh(), p = await open('/new-project', phone, f), end = phone ? '-phone' : '', find = p.getByRole('combobox', { name: 'Repositories' }), chosen = p.getByRole('list', { name: 'Chosen' }).getByRole('listitem'), option = (name: string | RegExp) => p.getByRole('option', { name })
  await answer(p, f, '/api/projects', (_b, m) => m === 'POST' ? { json: { id: SHOP } } : null); await answer(p, f, `/api/projects/${SHOP}/key`, () => ({ json: { publicKey: MINE, own: false } }))
  await find.click(); await option(/storefront/).waitFor(); expect((await p.getByRole('option').allInnerTexts()).map((x) => x.split('\n')[0]!.trim())).toEqual(f.repos.map((r) => r.name)); await shot(p, '249-choose' + end)
  await option(/storefront/).click(); expect(await p.getByLabel('Project name').inputValue()).toBe('storefront'); await option(/acme\/api/).click(); expect(await option(/acme\/api/).getAttribute('aria-selected')).toBe('true'); await option(/acme\/api/).click(); await until('taken back', async () => await chosen.count() === 1)
  // One that is not in the first answer is looked for at the hub. The keyboard does all of it.
  await find.fill('hand'); await until('only that', async () => await p.getByRole('option').count() === 1); await p.keyboard.press('Enter'); await until('two', async () => await chosen.count() === 2); await shot(p, '250-searched' + end)
  await find.fill('git@gitlab.com:acme/tools.git'); await option(/Add git@gitlab/).waitFor(); await shot(p, '251-by-hand' + end); await p.keyboard.press('Enter'); await until('three', async () => await chosen.count() === 3); expect(p.url()).toContain('/new-project')
  // Typed and left counts too, and what is no address says so.
  await find.fill('https://codeberg.org/acme/docs'); await p.getByLabel('Project name').focus(); await until('four', async () => await chosen.count() === 4); await find.fill('/etc/passwd'); await p.getByLabel('Project name').focus(); await p.getByRole('alert').getByText('“/etc/passwd” is not an address').waitFor(); await find.fill(''); await p.getByLabel('Project name').focus()
  await p.getByRole('button', { name: 'Remove upstream/handbook' }).click(); expect(await chosen.count()).toBe(3); await shot(p, '252-chosen' + end); f.project = project({ name: 'storefront', repos: [`${GITHUB}/acme/storefront.git`, 'git@gitlab.com:acme/tools.git', 'https://codeberg.org/acme/docs'] })
  await p.getByRole('button', { name: 'Create project' }).click(); await p.waitForURL('**/p/' + SHOP); expect(made(f, '/api/projects')[0]!.body).toEqual({ machineId: expect.any(String), name: 'storefront', repos: f.project.repos }); await p.getByText('Add it to your account at gitlab.com once').waitFor(); await p.getByText(MINE).waitFor(); await shot(p, '253-first-access' + end)
  // With GitHub alone there is nothing left to do.
  f.project = project(); await p.reload(); await p.getByText('A new box').waitFor(); await sleep(400); expect(await p.getByText('Before the first session').count()).toBe(0)
  // Without GitHub there is the field as before, with a quiet offer that keeps what was typed.
  f.git.github.login = null; await p.goto(w.origin + '/new-project'); const text = p.getByLabel('Repositories'); await text.fill('https://github.example/acme/api'); const offer = p.getByRole('link', { name: 'Connect it' }); expect([await offer.getAttribute('href'), await offer.getAttribute('target')]).toEqual(['/auth/github', '_blank']); await shot(p, '254-offer' + end)
  f.git.github.login = 'derek'; await back(p); await chosen.getByText('api').waitFor(); expect(await chosen.count()).toBe(1)
  f.git.github = { app: false, login: null, installUrl: null, problem: null }; f.admin = false; await p.goto(w.origin + '/new-project'); await text.waitFor(); await sleep(300); expect(await p.getByText('On GitHub?').count()).toBe(0); await leave(p)
}, 60_000)

for (const phone of [false, true]) test.concurrent(`repositories and key in the project settings, ${phone ? 'phone' : 'desktop'}`, async () => {
  const f = fresh(); f.project = project({ repos: [`${GITHUB}/acme/storefront.git`, 'git@github.example:acme/secret-plans.git'] }); const p = await open('/p/' + SHOP, phone, f), end = phone ? '-phone' : '', d = p.getByRole('dialog', { name: 'Project settings' }), key = d.getByRole('region', { name: 'SSH key' })
  await answer(p, f, `/api/projects/${SHOP}/key`, (_b, m) => { if (m !== 'GET') f.project = { ...f.project, ownKey: m === 'POST' }; return { json: { publicKey: f.project.ownKey ? OWN : MINE, own: f.project.ownKey } } }); await answer(p, f, '/api/projects/' + SHOP, (_b, m) => m === 'PUT' ? { json: { ok: true } } : null)
  await p.getByText('acme/secret-plans').first().waitFor(); await p.getByText('JibJarb may not use this one at GitHub yet.').waitFor(); await shot(p, '255-not-shared-first' + end)
  await p.getByRole('button', { name: 'Project settings' }).click(); const row = d.getByRole('list', { name: 'Chosen' }).getByRole('listitem').filter({ hasText: 'secret-plans' }); await row.getByText('JibJarb may not use this one').waitFor(); expect(await row.getByRole('link', { name: 'Add it there' }).getAttribute('href')).toBe(INSTALL); await row.scrollIntoViewIfNeeded(); await shot(p, '256-not-shared' + end)
  f.repos.push(repo('acme/secret-plans', 2, { private: true })); await back(p); await row.getByText('private').waitFor(); expect(await row.getByText('JibJarb may not use this one').count()).toBe(0)
  await d.getByRole('combobox', { name: 'Repositories' }).click(); await p.getByRole('option', { name: /design-tokens/ }).click(); await shot(p, '257-settings-choose' + end); await p.keyboard.press('Escape'); await d.waitFor() // only the list closes
  await key.getByText('Uses your key').waitFor(); expect(await key.getByText(MINE).count()).toBe(0); expect(await key.getByRole('link', { name: 'Git access' }).getAttribute('target')).toBe('_blank'); await key.scrollIntoViewIfNeeded(); await shot(p, '258-your-key' + end)
  await key.getByRole('button', { name: 'Use a key of its own…' }).click(); await key.getByText('no longer get your key').waitFor(); await shot(p, '259-ask' + end); expect(made(f, `/api/projects/${SHOP}/key`)).toEqual([]); await key.getByRole('button', { name: 'Make a key for this project' }).click(); await key.getByText(OWN).waitFor(); await key.scrollIntoViewIfNeeded(); await shot(p, '260-own-key' + end)
  await key.getByRole('button', { name: 'Use my key instead…' }).click(); await key.getByRole('button', { name: 'Use my key', exact: true }).click(); await key.getByText('Uses your key').waitFor(); expect(made(f, `/api/projects/${SHOP}/key`, 'DELETE').length).toBe(1)
  await d.getByRole('button', { name: 'Save' }).click(); await d.waitFor({ state: 'detached' }); expect(made(f, '/api/projects/' + SHOP, 'PUT')[0]!.body.repos).toEqual([...project().repos, 'git@github.example:acme/secret-plans.git', `${GITHUB}/acme/design-tokens.git`]); await leave(p)
}, 60_000)

for (const phone of [false, true]) test.concurrent(`a box goes on on another machine, ${phone ? 'phone' : 'desktop'}`, async () => {
  const f = fresh(), p = await open('/s/' + session, phone, f), end = phone ? '-phone' : '', d = p.getByRole('dialog', { name: 'Continue on' }), to = w.machines.dunlin!.id; let n = 0, go = (_: { status?: number; json: unknown }) => {}
  const left = ['storefront/node_modules', 'storefront/dist', 'api/node_modules', 'api/.venv', 'api/target', 'design-tokens/node_modules']
  await answer(p, f, `/api/threads/${session}/handoffs`, (q): { json: Partial<HandoffPreview> } => { const same = q.machineId !== to, label = (machine: string) => ({ machine, adapter: 'claude' as const, profile: 'Personal', simulated: true }); return { json: { id: 'h' + ++n, mode: 'native', sameHost: same, from: label('snotrock'), to: label(same ? 'snotrock' : 'dunlin'), blockers: [], context: '', omitted: [], inspection: null, destination: '/home/agent', crosses: [], ...(same ? {} : { box: { bytes: 1_340_000_000, left } }) } } })
  await answer(p, f, /^\/api\/handoffs\/h\d+\/commit$/, () => new Promise((r) => { go = r })); await answer(p, f, /^\/api\/handoffs\/h\d+\/cancel$/, () => ({ json: { ok: true } }))
  const start = async () => { await p.getByRole('button', { name: /^Destination/ }).click(); await d.getByText('Stays in its box').waitFor(); await d.getByLabel('Machine').click(); expect(await p.getByRole('option').allInnerTexts()).toEqual(['dunlin', 'snotrock (current)']); await p.getByRole('option', { name: 'dunlin' }).click(); await d.getByText('Everything comes along').waitFor() }
  await start(); await d.getByText('1.2 GB.').waitFor(); await d.getByText('The setup command runs again on dunlin.').waitFor(); expect(await d.getByText('api/.venv').count()).toBe(0); await shot(p, '261-move' + end); await d.getByRole('button', { name: /6 folders stay behind/ }).click(); await d.getByText('api/.venv').waitFor(); await shot(p, '262-stays-behind' + end)
  // Under way. Esc only asks, and cancelling tells the hub.
  await d.getByRole('button', { name: 'Continue on dunlin' }).click(); await d.getByText('Moving to dunlin…').waitFor(); await shot(p, '263-moving' + end); await p.keyboard.press('Escape'); await d.getByText('Cancel the move? The session then stays on snotrock').waitFor(); await shot(p, '264-cancel' + end); await d.getByRole('button', { name: 'Keep moving' }).click(); const cancels = () => f.calls.filter((c) => c.path.endsWith('/cancel')).length, before = cancels(); await d.getByRole('button', { name: 'Cancel the move' }).click(); await d.waitFor({ state: 'detached' }); await until('told', () => cancels() === before + 1); go({ status: 409, json: { error: 'The handoff was cancelled.' } })
  // A failure leaves everything as it was, and says why.
  await start(); await d.getByRole('button', { name: 'Continue on dunlin' }).click(); await d.getByText('Moving to dunlin…').waitFor(); await until('asked', () => f.calls.length > 0); await sleep(200); go({ status: 409, json: { error: 'dunlin has too little space. The session is still on snotrock.' } }); await d.getByRole('alert').getByText('too little space').waitFor(); await shot(p, '265-failed' + end)
  await d.getByRole('button', { name: 'Continue on dunlin' }).click(); await d.getByText('Moving to dunlin…').waitFor(); await sleep(200); go({ json: { ok: true } }); await d.waitFor({ state: 'detached' })
  // A proxy that gives up says nothing about the move: it closes once the session is there.
  await start(); await d.getByRole('button', { name: 'Continue on dunlin' }).click(); await d.getByText('Moving to dunlin…').waitFor(); await sleep(200); go({ status: 504, json: {} }); await d.getByText('The connection was interrupted.').waitFor(); await shot(p, '267-interrupted' + end); f.moved = true; await w.admin.ok('PATCH', `/api/threads/${session}`, { title: 'Add a checkout page' }); await d.waitFor({ state: 'detached' }); await leave(p)
}, 60_000)

for (const phone of [false, true]) test.concurrent(`a clone that failed leads to Git access, ${phone ? 'phone' : 'desktop'}`, async () => {
  const f = fresh(), p = await open('/new', phone, f); let live = false
  await p.routeWebSocket(/\/api\/live/, (ws) => { const hub = ws.connectToServer(); hub.onMessage((m) => { const x = JSON.parse(String(m)); if (x.t === 'events' && x.threadId === session && !live) { live = true; const at = x.events.findIndex((e: any) => e.body.type === 'text'); if (at > 0) { const e = x.events[at]; x.events.splice(at, 0, { ...e, id: 'made-up', seq: e.seq - 0.5, body: { type: 'notice', level: 'warn', code: 'setup', message: 'git@gitlab.com:acme/tools.git could not be cloned. The agent starts anyway.', recovery: 'If it is private, give JibJarb access to it. It is tried again with the next message.' } }) } } ws.send(JSON.stringify(x)) }) })
  await p.goto(`${w.origin}/s/${session}`); const link = p.locator('.notice').getByRole('link', { name: 'Git access' }); await link.waitFor(); await shot(p, '266-clone-failed' + (phone ? '-phone' : '')); await link.click(); await p.waitForURL('**/settings/git'); await p.getByText('Connected as').waitFor(); await leave(p)
}, 40_000)
test('nothing was logged as an error along the way', () => expect(errors).toEqual([]))
