// Agents make branches and worktrees, and start other agents, without being asked. The page shows what is there, not what was asked for.
import { afterAll, beforeAll, expect, test } from 'vitest'
import { chromium, type Browser } from 'playwright'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Client, git, until, world, type World } from './fixture.ts'
const shots = join(import.meta.dirname, '../test-results'), errors: string[] = []
let w: World, b: Browser
beforeAll(async () => { mkdirSync(shots, { recursive: true }); [w, b] = await Promise.all([world({ machines: ['snotrock'] }), chromium.launch()]) }, 60_000)
afterAll(async () => { await b?.close(); await w?.close() })
const inv = async (who: Client = w.admin) => (await who.state()).machines.find((m: any) => m.id === w.machines.snotrock!.id).inventory
const made = async (id: string) => ((await inv()).made as any[]).filter((m) => m.thread === id).map(({ path, branch }) => ({ path, branch }))
const start = async (text: string, worktree: object | null = null) => (await w.admin.ok('POST', '/api/threads', { target: await w.target('snotrock'), text, actionId: 'r-' + Math.random(), permission: 'all', worktree })).id as string
const running = async (id: string) => expect((await w.admin.thread(id)).run, 'the turn still runs').toBeTruthy()
const stop = async (id: string) => { await w.admin.ok('POST', `/api/threads/${id}/stop`, {}); await w.admin.idle(id) }

test('another branch, and what the agent makes, show while it works, and go when they are gone', async () => {
  const repo = w.machines.snotrock!.repo, side = join(w.machines.snotrock!.dir, 'side'), id = await start(`!run git switch -q -c feature/live && git branch spare && git worktree add -q -b aside ${side}\n!sleep 60000`)
  await until('the branch', async () => (await inv()).checkouts.find((c: any) => c.path === repo).branch === 'feature/live'); await until('the rest', async () => (await made(id)).length === 3); await running(id)
  expect(await made(id)).toEqual(expect.arrayContaining([{ path: side, branch: 'aside' }, { path: null, branch: 'feature/live' }, { path: null, branch: 'spare' }]))
  // The worktrees page knows whose it is, and it stays while the turn runs. Its changes can be read, those of other folders not.
  writeFileSync(join(side, 'new.txt'), 'x\n'); const url = `/api/machines/${w.machines.snotrock!.id}/worktrees`, row = (await w.admin.ok('POST', url, { fetch: false })).trees.find((t: any) => t.path === side)
  expect(row).toMatchObject({ sessions: [{ id, made: true }], others: 0, why: expect.stringMatching(/session is working/) })
  expect((await w.admin.ok('GET', `/api/threads/${id}/diff?tree=${encodeURIComponent(side)}`)).files.map((f: any) => f.path)).toEqual(['new.txt']); expect((await w.admin.req('GET', `/api/threads/${id}/diff?tree=${encodeURIComponent('/etc')}`)).status).toBe(404)
  // Others with access to the machine do not learn which session it was.
  const sam = await new Client(w.origin).login('sam'), who = (await w.admin.ok('GET', `/api/machines/${w.machines.snotrock!.id}/access`)).users.find((u: any) => u.name === 'Sam Ito').id; await w.admin.ok('POST', `/api/machines/${w.machines.snotrock!.id}/access`, { userId: who, allow: true }); expect((await inv(sam)).made).toEqual([])
  // It outlasts the turn and the daemon, and follows what happens later.
  await stop(id); expect(await made(id)).toHaveLength(3); git(side, 'switch', '-q', '-c', 'renamed'); git(repo, 'branch', '-D', 'spare')
  const m = w.machines.snotrock!; m.proc!.kill('SIGINT'); await until('offline', async () => !(await w.admin.state()).machines[0].online); await w.run('snotrock')
  await until('what is left', async () => JSON.stringify((await made(id)).map((x) => x.branch).sort()) === JSON.stringify(['aside', 'feature/live', 'renamed']), 45_000)
  git(repo, 'worktree', 'remove', '--force', side); git(repo, 'switch', '-q', 'main'); git(repo, 'branch', '-D', 'aside', 'renamed', 'feature/live'); await until('none', async () => !(await made(id)).length, 45_000)
  expect((await inv()).checkouts.find((c: any) => c.path === repo).branch).toBe('main')
}, 240_000)

test('sessions that work side by side are told apart, and nothing is guessed', async () => {
  const repo = w.machines.snotrock!.repo, [x, y] = [await start('!run sleep 1; git branch from-x\n!sleep 60000', { from: null }), await start('!run sleep 1; git branch from-y\n!sleep 60000', { from: null })]
  await until('both', async () => (await made(x)).length && (await made(y)).length); git(repo, 'branch', 'by-hand')
  const z = await start('!run git branch from-z', { from: null }); await w.admin.idle(z); await until('the third', async () => (await made(z)).length)
  // Worktrees that JibJarb made for the sessions are not something an agent did, and a branch made by hand is nobody's.
  expect(await made(x)).toEqual([{ path: null, branch: 'from-x' }]); expect(await made(y)).toEqual([{ path: null, branch: 'from-y' }]); expect(await made(z)).toEqual([{ path: null, branch: 'from-z' }]); await Promise.all([stop(x), stop(y)])
}, 120_000)

test('on the page', async () => {
  const side = join(w.machines.snotrock!.dir, 'try-the-other-way'), id = await start(`!run git switch -q -c feature/a-rather-long-name-for-a-branch && git branch second && git worktree add -q -b third ${side}\n!agents Look through the tests|Write the parser|Check the docs\n!sleep 60000`)
  await until('agents', async () => (await w.admin.thread(id)).run?.agents.length === 3); await until('made', async () => (await made(id)).length === 3); writeFileSync(join(side, 'parser.txt'), 'x\n')
  const visit = async (phone: boolean) => {
    const p = await (await b.newContext({ viewport: phone ? { width: 390, height: 844 } : { width: 1280, height: 900 }, colorScheme: phone ? 'light' : 'dark', hasTouch: phone, isMobile: phone, reducedMotion: 'reduce' })).newPage(); p.setDefaultTimeout(8000); p.on('pageerror', (e) => errors.push(e.message))
    await p.goto(w.origin); await p.getByRole('link', { name: /Sign in/ }).click(); await p.getByRole('link', { name: 'Derek McTavish' }).click(); await p.waitForURL((u) => u.origin === w.origin); await p.goto(`${w.origin}/s/${id}`); await p.getByRole('button', { name: '3 agents · +1 worktree · +1 branch' }).waitFor()
    await p.screenshot({ path: join(shots, phone ? '191-reality-phone.png' : '190-reality.png') }); expect(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    await p.getByRole('button', { name: '3 agents · +1 worktree · +1 branch' }).click(); await p.getByRole('dialog').getByText('Write the parser').waitFor(); await p.getByText('Began on main').waitFor(); await p.waitForTimeout(200); await p.screenshot({ path: join(shots, phone ? '193-reality-sheet-phone.png' : '192-reality-sheet.png') }); return p
  }
  const q = await visit(true); await q.context().close(); const p = await visit(false), d = p.getByRole('dialog')
  await d.getByRole('button', { name: 'Show changes in try-the-other-way' }).click(); await d.getByText('parser.txt').first().waitFor(); await p.keyboard.press('Escape'); await d.waitFor({ state: 'detached' })
  // The agents go with the turn; what they made stays.
  await stop(id); await p.getByRole('button', { name: '+1 worktree · +1 branch', exact: true }).waitFor(); await p.getByRole('button', { name: 'Show changes' }).first().click(); await d.getByText('No uncommitted changes.').waitFor(); await p.context().close(); expect(errors).toEqual([])
}, 180_000)
