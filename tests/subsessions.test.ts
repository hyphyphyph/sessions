// A session that splits its work: sub-sessions in worktrees of their own, merged into the parent's branch, cleaned up, and reported back.
import { afterAll, beforeAll, expect, test } from 'vitest'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { chromium, type Browser, type Page } from 'playwright'
import { Client, git, sleep, until, world, type World } from './fixture.ts'

let w: World, base: any, browser: Browser, page: Page
beforeAll(async () => { w = await world({ machines: ['forge'] }); base = await w.target('forge'); browser = await chromium.launch() }, 90_000)
afterAll(async () => { await browser?.close(); await w?.close() })

const open = async (text: string, tree = true, more: object = {}) => (await w.admin.ok('POST', '/api/threads', { target: base, text, actionId: 'a-' + Math.random(), permission: 'all', worktree: tree ? { from: null } : null, ...more })).id as string
const start = (...tasks: [string, string][]) => '!tool start_subsessions ' + JSON.stringify({ tasks: tasks.map(([name, prompt]) => ({ name, prompt })) })
const kids = async (id: string) => { const s = await w.admin.state(), t = s.threads.find((x: any) => x.id === id); return { t, subs: t.subs as any[], of: (name: string) => s.threads.find((x: any) => x.id === t.subs.find((y: any) => y.name === name)?.threadId) } }
const results = async (id: string, nth = 1) => until('results in the parent', async () => { const l = (await w.admin.events(id)).filter((e) => e.body.type === 'user_message' && e.body.from === 'subs'); return l.length >= nth && !(await w.admin.thread(id)).run && (l[nth - 1]!.body as any).text as string }, 30_000)

test('the work of sub-sessions is merged into the branch of the parent, which is told, and their worktrees are deleted', async () => {
  const main = git(w.machines.forge!.repo, 'rev-parse', 'main'), id = await open(start(['Alpha', '!write a.txt one\nAlpha is done.'], ['Beta', '!write b.txt two\nBeta is done.'], ['Look', 'Nothing to change.']))
  const text = await results(id), { t, subs, of } = await kids(id)
  expect(subs.map((s) => [s.name, s.status, s.told])).toEqual([['Alpha', 'merged', true], ['Beta', 'merged', true], ['Look', 'empty', true]])
  expect(text).toMatch(/## Alpha\n\nMerged into your branch, 1 file\.[\s\S]*## Beta[\s\S]*## Look\n\nIt changed no files/); expect(text).toContain('with the tests')
  expect(readFileSync(join(t.path, 'a.txt'), 'utf8')).toContain('one'); expect(existsSync(join(t.path, 'b.txt'))).toBe(true)
  expect(git(w.machines.forge!.repo, 'rev-parse', 'main')).toBe(main); expect(git(t.path, 'status', '--porcelain')).toBe('')
  const a = of('Alpha'); expect(a).toMatchObject({ title: 'Alpha', parentId: id, worktree: true, permission: 'all', tidied: true }); expect(a.branch).toBe('sessions/alpha'); expect(a.subs).toEqual([])
  expect(existsSync(a.path)).toBe(false); expect(git(w.machines.forge!.repo, 'branch', '--list', 'sessions/alpha*')).toBe('')
  expect((await w.admin.events(a.id))[0]!.body).toMatchObject({ type: 'user_message', from: 'parent' })
  expect((await w.admin.req('GET', `/api/threads/${a.id}/diff`)).body.error).toContain('left to merge')
  // Going on with it brings the worktree back, from what the parent has now.
  expect((await w.admin.say(a.id, '!write a2.txt three')).status).toBe(200)
  const more = await results(id, 2); expect(more).toContain('## Alpha'); expect(more).not.toContain('## Beta')
  expect(existsSync(join(t.path, 'a2.txt'))).toBe(true); await until('deleted again', () => !existsSync(a.path))
  // A question that changes nothing is between the user and the sub-session.
  await w.admin.say(a.id, 'Why?'); await w.admin.idle(a.id); await until('tidied', async () => (await w.admin.thread(a.id)).tidied); await sleep(1500)
  expect((await w.admin.events(id)).filter((e) => e.body.type === 'user_message').length).toBe(3); expect((await kids(id)).subs[0].status).toBe('merged')
}, 180_000)

test('a conflict leaves the parent as it was, and its branch goes once the parent has merged it', async () => {
  const id = await open(start(['One', '!write same.txt one'], ['Two', '!write same.txt two'])), text = await results(id), { t, subs, of } = await kids(id)
  expect(subs.map((s) => s.status)).toEqual(['merged', 'conflict']); expect(text).toMatch(/NOT merged: conflicts in same\.txt\. Its work is committed on branch `sessions\/two`/); expect(text).toContain('git merge <branch>')
  expect(git(t.path, 'status', '--porcelain')).toBe(''); const two = of('Two'); expect(existsSync(two.path)).toBe(true)
  git(t.path, 'merge', '-q', '-X', 'ours', two.branch)
  await w.admin.say(id, 'Resolved.'); await until('gone', () => !existsSync(two.path)); await until('merged', async () => (await kids(id)).subs[1].status === 'merged')
}, 120_000)

test('as many work at a time as the project allows, and the parent can be told to go on after it was stopped', async () => {
  const p = (await w.admin.state()).projects[0], put = (parallel: number) => w.admin.ok('PUT', `/api/projects/${p.id}`, { name: p.name, machineId: p.machineId, checkoutId: p.checkoutId, profileId: p.profileId, model: p.model, permission: p.permission, parallel })
  await put(1)
  const id = await open(start(['First', '!sleep 2500\n!write 1.txt x'], ['Second', '!write 2.txt x'], ['Third', '!sleep 60000']) + '\n!sleep 60000')
  await until('first runs', async () => (await kids(id)).of('First')?.run); expect((await kids(id)).subs.map((s) => s.status)).toEqual(['running', 'queued', 'queued'])
  await w.admin.ok('POST', `/api/threads/${id}/stop`, {}); await w.admin.idle(id)
  await until('third runs', async () => (await kids(id)).of('Third')?.run, 20_000)
  await w.admin.ok('POST', `/api/threads/${id}/subs/stop`, { id: (await kids(id)).subs[2].id })
  await until('all over', async () => (await kids(id)).subs.every((s) => !['queued', 'running'].includes(s.status))); await sleep(1500)
  let k = await kids(id); expect(k.subs.map((s) => s.status)).toEqual(['finished', 'finished', 'stopped']); expect(k.t.run).toBe(null); expect(existsSync(join(k.t.path, '1.txt'))).toBe(false)
  await w.admin.ok('POST', `/api/threads/${id}/subs/collect`, {}); expect(await results(id)).toMatch(/## Third\n\nStopped/)
  k = await kids(id); expect(existsSync(join(k.t.path, '2.txt'))).toBe(true); expect(existsSync(k.of('Third').path)).toBe(true); await put(4)
}, 180_000)

test('starting them needs approval and committed files; only the parent can do it; and nothing is merged into the project folder', async () => {
  const id = await open('!write x.txt x\n' + start(['Early', 'x'])); await w.admin.idle(id)
  expect(await w.admin.text(id)).toContain('uncommitted changes'); expect((await kids(id)).subs).toEqual([])
  const ask = await open(start(['Asked', '!write ask.txt x']), true, { permission: 'ask' }), q = await w.admin.ask(ask)
  expect(q).toMatchObject({ tool: 'Sub-sessions' }); expect(q.command).toContain('!write ask.txt'); await w.admin.ok('POST', `/api/approvals/${q.approvalId}`, { decision: 'deny', message: 'Not now' }); await w.admin.idle(ask)
  expect(await w.admin.text(ask)).toContain('Not now'); expect((await kids(ask)).subs).toEqual([])
  const top = await open(start(['Nested', start(['Deeper', 'x'])], ['Side', '!write side.txt x']) + '\n!tool message_subsession {"name":"nobody","text":"x"}', false), text = await results(top), { subs, of } = await kids(top)
  expect(await w.admin.text(top)).toContain('no sub-session with that name'); expect(await w.admin.text(subs[0].threadId)).toContain('Tool: none'); expect(subs.map((s) => s.status)).toEqual(['empty', 'left'])
  expect(text).toContain('ask before you merge'); expect(existsSync(join(w.machines.forge!.repo, 'side.txt'))).toBe(false); expect(git(of('Side').path, 'log', '-1', '--format=%s')).toBe('Side')
  const alex = await new Client(w.origin).login('alex'); for (const x of ['stop', 'collect']) expect((await alex.req('POST', `/api/threads/${top}/subs/${x}`, {})).status).toBe(404)
  // Deleting the parent leaves the others.
  const side = of('Side').id; await w.admin.ok('DELETE', `/api/threads/${top}`); expect(await w.admin.thread(side)).toMatchObject({ parentId: null })
}, 180_000)

test('a restart of the hub loses nothing', async () => {
  const id = await open(start(['Slow', '!sleep 3000\n!write slow.txt x'], ['Quick', '!write quick.txt x'])); await until('works', async () => (await kids(id)).of('Slow')?.run)
  await w.restartHub(async () => { await sleep(3500) }); expect(await results(id)).toMatch(/Slow[\s\S]*Quick/); const { t } = await kids(id); expect(existsSync(join(t.path, 'slow.txt'))).toBe(true)
  expect((await w.admin.events(id)).filter((e) => e.body.type === 'user_message').length).toBe(2)
}, 120_000)

test('a stop that comes while the turn is only starting counts too', async () => {
  // The daemon is paused, so that it gets the start and the stop at once.
  const daemon = w.machines.forge!.proc!; daemon.kill('SIGSTOP')
  const made = open('Stopped early\n!sleep 60000', false), id = await until('there', async () => (await w.admin.state()).threads.find((t: any) => t.title === 'Stopped early' && t.run)?.id as string), stopped = w.admin.ok('POST', `/api/threads/${id}/stop`, {})
  await sleep(300); daemon.kill('SIGCONT'); await Promise.all([made, stopped]); await until('stopped', async () => !(await w.admin.thread(id)).run, 8000); expect((await w.admin.thread(id)).lastStatus).toBe('cancelled')
}, 60_000)

test('on the page: nested, with their state, and a request can be answered from the parent', async () => {
  const errors: string[] = [], shot = (n: string) => page.screenshot({ path: join(import.meta.dirname, `../test-results/170-subs-${n}.png`) })
  page = await browser.newPage({ viewport: { width: 1280, height: 800 } }); page.on('pageerror', (e) => errors.push(e.message))
await page.goto(w.origin); await page.getByRole('link', { name: /Sign in/ }).click(); await page.getByRole('link', { name: 'Derek McTavish' }).click(); await page.getByRole('link', { name: 'New session' }).first().waitFor()
  const id = await open('I will split this up.\n' + start(['Parser', '!sleep 4000\n!write parser.c x'], ['Lexer', '!ask Which tokenizer?|Fast|Small'], ['Docs', '!write docs.md x']), true)
  await until('lexer', async () => (await kids(id)).of('Lexer')); await page.goto(`${w.origin}/s/${id}`)
  const panel = page.locator('.subs'); await panel.getByText('of 3 finished').waitFor(); const side = page.locator('aside'), subs = side.locator('.item.sub'), count = side.getByRole('button', { name: '3 sub-sessions of I will split this up.' }), first = side.locator('.entry').filter({ hasText: 'I will split this up.' })
  // Hidden until asked for, also while they work. The session speaks for them.
  await first.getByText('Needs you').waitFor(); expect(await subs.count()).toBe(0); expect(await panel.getByRole('listitem').count()).toBe(0); expect(await first.getByRole('button', { name: /^Archive/ }).count()).toBe(0); await shot('closed')
  await count.click(); await expect.poll(() => subs.count()).toBe(3); await panel.getByText('of 3 finished').click(); await panel.getByRole('listitem').first().waitFor(); await page.locator('.asked').getByText('Lexer asks:').waitFor(); await shot('working'); await page.locator('.asked').getByText('Fast', { exact: true }).click(); await page.locator('.asked').getByRole('button', { name: 'Answer' }).click()
  await until('merged', async () => (await kids(id)).subs.every((s) => s.told), 20_000); await results(id)
  await page.getByText('Results of the sub-sessions').click(); await panel.waitFor({ state: 'detached' }); await shot('done') // it has the results, so the line goes
  await subs.filter({ hasText: 'Parser' }).click(); await page.locator('header.top small a').waitFor(); await shot('child'); expect(await page.getByText('was deleted, so it cannot go on').count()).toBe(0)
  // All or none, wherever one is, and remembered. One can be archived by itself.
  await page.locator('.subs').waitFor({ state: 'detached' }); expect(await subs.count()).toBe(3); await count.click(); await expect.poll(() => subs.count()).toBe(0); expect(await side.locator('.item.within').count()).toBe(1); await shot('within')
  await page.goto(`${w.origin}/new`); await count.waitFor(); expect(await subs.count()).toBe(0); await count.click(); await expect.poll(() => subs.count()).toBe(3); await page.reload(); await expect.poll(() => subs.count()).toBe(3)
  const docs = side.locator('.entry').filter({ has: page.locator('.sub', { hasText: 'Docs' }) }); await docs.hover(); await shot('hover'); await docs.getByRole('button', { name: 'Archive Docs' }).click(); await expect.poll(() => subs.count()).toBe(2); await side.getByRole('button', { name: '2 sub-sessions of I will split this up.' }).waitFor()
  await side.getByRole('button', { name: 'Show archived' }).click(); const gone = side.locator('.entry').filter({ hasText: 'Docs' }); await gone.hover(); await gone.getByRole('button', { name: 'Unarchive Docs' }).click(); await expect.poll(() => subs.count()).toBe(3)
  // A subagent of the agent itself is not a session. What it does is inside its own row.
  const own = await open('!agent Find the parser'); await page.goto(`${w.origin}/s/${own}`); await w.admin.idle(own); await page.getByText('2 steps').click(); await page.getByText('two files').waitFor(); await shot('subagent')
  // With permission to ask, both the start and a command in a sub-session ask here.
  const ask = await open('!write .gitignore x\n!run git add . && git -c user.name=F -c user.email=f@example.invalid commit -qm x\n' + start(['Cleaner', '!run rm -rf build\n!write clean.txt x']), true, { permission: 'ask' })
  await page.goto(`${w.origin}/s/${ask}`); const over = Date.now() + 40_000
  while (Date.now() < over && !(await kids(ask)).subs.length) { const b = page.getByRole('button', { name: 'Allow once' }); if (await page.getByText('Start these sub-sessions?').count()) await shot('ask'); if (await b.count()) await b.first().click({ timeout: 1000 }).catch(() => {}); await sleep(150) }
  await page.locator('.asked').getByText('Cleaner asks:').waitFor(); await page.setViewportSize({ width: 390, height: 780 }); await shot('asked-phone'); await page.getByRole('button', { name: 'Open sessions' }).click(); await page.getByRole('button', { name: '1 sub-session of !write .gitignore x' }).click(); await page.locator('aside .item.sub').first().waitFor(); await sleep(300); await shot('side-phone'); await page.keyboard.press('Escape'); await page.setViewportSize({ width: 1280, height: 800 }); await shot('asked')
  while (Date.now() < over + 20_000 && !(await kids(ask)).subs.every((s) => s.told)) { await page.locator('.asked').getByRole('button', { name: 'Allow once' }).click({ timeout: 500 }).catch(() => {}); await sleep(150) }
  expect(await results(ask)).toContain('## Cleaner'); expect(errors).toEqual([])
}, 150_000)
