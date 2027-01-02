// All worktrees on all machines: what is merged and used, and deleting only what is safe or confirmed.
import { afterAll, beforeAll, expect, test } from 'vitest'
import { chromium, type Browser } from 'playwright'
import { chmodSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { deleteTree, listTrees } from '../packages/daemon/trees.ts'
import type { TreeInfo } from '../packages/protocol/index.ts'
import { Client, git, makeRepo, sleep, until, world, type World } from './fixture.ts'
const shots = join(import.meta.dirname, '../test-results'), errors: string[] = []
let w: World, b: Browser, n = 0
beforeAll(async () => { mkdirSync(shots, { recursive: true }); w = await world({ machines: ['snotrock', 'dunlin'] }); b = await chromium.launch() }, 60_000)
afterAll(async () => { await b?.close(); await w?.close() })
const commit = (d: string, file: string) => { writeFileSync(join(d, file), file + '\n'); git(d, 'add', '.'); git(d, 'commit', '-qm', 'Add ' + file) }
const has = (d: string, ref: string) => { try { return git(d, 'rev-parse', '--verify', '-q', ref) } catch { return '' } }
const idle = () => false
/** A repository with one worktree of every kind. */
function setup() {
  const dir = join(w.dir, 'trees' + ++n), repo = join(dir, 'app'), at = (x: string) => join(dir, x); mkdirSync(dir); makeRepo(repo)
  const add = (x: string, ...files: string[]) => { git(repo, 'worktree', 'add', '-q', '-b', x, at(x)); for (const f of files) commit(at(x), f) }
  add('merged', 'm1'); git(repo, 'merge', '-q', '--no-ff', '-m', 'Merge', 'merged'); add('squashed', 's1', 's2'); git(repo, 'merge', '-q', '--squash', 'squashed'); git(repo, 'commit', '-qm', 'Squash')
  add('work', 'w1', 'w2'); add('draft'); writeFileSync(join(at('draft'), 'new.txt'), 'x'); add('gone'); rmSync(at('gone'), { recursive: true })
  git(repo, 'worktree', 'add', '-q', '--detach', at('loose')); commit(at('loose'), 'l1')
  return { repo, at, places: [{ path: at('merged'), label: 'merged' }, { path: repo, label: 'app' }, { path: dir, label: 'not one' }] }
}
const rows = async (s: ReturnType<typeof setup>, busy = idle as (p: string) => boolean) => Object.fromEntries((await listTrees(s.places, false, busy)).trees.map((t) => [t.path.split('/').at(-1), t])) as Record<string, TreeInfo>
const del = (s: ReturnType<typeof setup>, t: TreeInfo, withBranch: boolean, force = false, busy = idle as (p: string) => boolean) => deleteTree(s.places, { repo: t.repo, path: t.path, branch: t.branch, head: t.head, changed: t.changed, withBranch, force }, busy)

test('lists each worktree once, with what is merged and what would be lost', async () => {
  const s = setup(), r = await rows(s); expect(Object.keys(r).sort()).toEqual(['draft', 'gone', 'loose', 'merged', 'squashed', 'work']); expect((await listTrees(s.places, true, idle)).errors).toEqual([])
  expect(r.merged).toMatchObject({ project: 'app', base: 'main', branch: 'merged', merged: 'yes', loses: false, changed: 0, why: null }); expect(r.squashed).toMatchObject({ merged: 'content', loses: false }); expect(r.work).toMatchObject({ merged: 'no', ahead: 2, loses: true, subject: 'Add w2' })
  expect(r.draft).toMatchObject({ merged: 'yes', changed: 1 }); expect(r.gone).toMatchObject({ missing: true, changed: 0 }); expect(r.loose).toMatchObject({ branch: null, merged: 'no', loses: true, subject: 'Add l1' })
  expect((await rows(s, () => true)).work!.why).toMatch(/session is working/); git(s.repo, 'tag', 'keep', r.loose!.head); expect((await rows(s)).loose!.loses).toBe(false)
  // One repository that cannot be read does not hide the others.
  const bad = setup(); writeFileSync(join(bad.repo, '.git/HEAD'), 'nonsense'); const l = await listTrees([...bad.places, ...s.places], false, idle); expect(l.trees.length).toBeGreaterThanOrEqual(6)
})

test('nothing is lost without force, and only what was shown is deleted', async () => {
  const s = setup(), r = await rows(s), stays = (x: string) => expect(existsSync(s.at(x)), x).toBe(true)
  await expect(del(s, r.work!, true)).rejects.toThrow(/nowhere else/); await expect(del(s, r.draft!, true)).rejects.toThrow(/uncommitted/); await expect(del(s, r.draft!, false)).rejects.toThrow(/uncommitted/); await expect(del(s, r.loose!, false)).rejects.toThrow(/nowhere else/); await expect(del(s, r.merged!, true, true, () => true)).rejects.toThrow(/session is working/); await expect(del(s, r.merged!, false, true, () => true)).rejects.toThrow(/session is working/)
  await expect(del(s, { ...r.merged!, path: s.repo, branch: 'main', head: has(s.repo, 'main') }, false, true)).rejects.toThrow(/not a worktree/); await expect(del(s, { ...r.merged!, repo: '/etc' }, false, true)).rejects.toThrow(/no worktrees/)
  writeFileSync(join(s.at('merged'), 'late.txt'), 'x'); await expect(del(s, r.merged!, false, true)).rejects.toThrow(/changed since/); rmSync(join(s.at('merged'), 'late.txt')); commit(s.at('squashed'), 's3'); await expect(del(s, r.squashed!, false, true)).rejects.toThrow(/changed since/)
  for (const x of ['merged', 'squashed', 'work', 'draft', 'loose']) stays(x)
  // The branch can stay, and then keeps commits that are not merged.
  await del(s, r.work!, false); expect(existsSync(s.at('work'))).toBe(false); expect(has(s.repo, 'refs/heads/work')).toBe(r.work!.head)
  await del(s, r.merged!, true); expect(has(s.repo, 'refs/heads/merged')).toBe(''); await del(s, r.gone!, true); await del(s, r.draft!, true, true); await del(s, r.loose!, false, true); expect(Object.keys(await rows(s))).toEqual(['squashed'])
})

test('work that landed another way counts, and what another branch keeps is not lost', async () => {
  const s = setup(), edit = (d: string, text: string) => { writeFileSync(join(d, 'README.md'), text); git(d, 'commit', '-qam', 'Edit') }, add = (x: string) => { git(s.repo, 'worktree', 'add', '-q', '-b', x, s.at(x)); return s.at(x) }
  // Squashed or picked, and main has changed the same lines since.
  const a = add('squash-old'); edit(a, 'one\n'); edit(a, 'two\n'); git(s.repo, 'merge', '-q', '--squash', 'squash-old'); git(s.repo, 'commit', '-qm', 'Squash'); edit(s.repo, 'later\n')
  const c = add('picked'); commit(c, 'p1'); commit(c, 'p2'); commit(s.repo, 'between'); git(s.repo, 'cherry-pick', 'picked~1', 'picked'); writeFileSync(join(s.repo, 'p1'), 'later\n'); git(s.repo, 'commit', '-qam', 'Later')
  // Only a part of it is there.
  const h = add('half'); commit(h, 'h1'); commit(h, 'h2'); commit(s.repo, 'more'); git(s.repo, 'cherry-pick', 'half~1')
  const k = add('kept'); commit(k, 'k1'); git(s.repo, 'branch', 'integration', 'kept')
  const objects = () => git(s.repo, 'count-objects'), r = await rows(s), n = objects(); await rows(s); expect(objects()).toBe(n)
  expect(r['squash-old']).toMatchObject({ merged: 'content', loses: false, worked: true }); expect(r.picked).toMatchObject({ merged: 'content', loses: false }); expect(r.half).toMatchObject({ merged: 'no', loses: true }); expect(r.kept).toMatchObject({ merged: 'no', loses: false }); expect(r.draft).toMatchObject({ worked: false })
  await del(s, r['squash-old']!, true); await del(s, r.kept!, true); expect(has(s.repo, 'refs/heads/integration')).toBe(r.kept!.head); await expect(del(s, r.half!, true)).rejects.toThrow(/nowhere else/)
  // A folder without write permission, as in some package caches.
  writeFileSync(join(s.repo, '.git/info/exclude'), 'cache\n'); mkdirSync(join(c, 'cache/in'), { recursive: true }); writeFileSync(join(c, 'cache/in/f'), 'x'); chmodSync(join(c, 'cache/in'), 0o555); chmodSync(join(c, 'cache'), 0o555)
  expect(await del(s, r.picked!, true)).toEqual({ error: null }); expect(readdirSync(join(s.repo, '..')).filter((x) => x.startsWith('picked'))).toEqual([])
})

const message = (text: string) => ({ text, attachments: [], model: null, effort: null, mode: 'default', actionId: crypto.randomUUID() })
test('across machines, with their sessions: shown in the session, and cleaned up', async () => {
  const start = async (machine: string, text: string) => { const target = await w.target(machine), id = (await w.admin.ok('POST', '/api/threads', { ...message(text), target, worktree: { from: null } })).id as string; await w.admin.idle(id); return (await w.admin.thread(id))! }
  const open = await start('snotrock', 'Still open'), old = await start('snotrock', 'Long done'), far = await start('dunlin', 'On the other one'), left = await start('dunlin', 'Left something\n!write src/new.c int x;')
  // Its work is merged, so it is ready although its session is open.
  const done = await start('snotrock', 'All done'); commit(done.path, 'done.c'); git(w.machines.snotrock!.repo, 'merge', '-q', '--no-ff', '-m', 'Merge', done.branch)
  for (const t of [old, far, left]) await w.admin.ok('PATCH', `/api/threads/${t.id}`, { archived: true })
  const own = w.machines.snotrock!, url = `/api/machines/${own.id}/worktrees`, l = await w.admin.ok('POST', url, { fetch: false }), t = l.trees.find((t: any) => t.path === old.path)
  expect(t).toMatchObject({ project: 'Outboard', branch: old.branch, merged: 'yes', others: 0, sessions: [{ id: old.id, title: 'Long done', archived: true }] })
  const body = { repo: t.repo, path: t.path, branch: t.branch, head: t.head, changed: 0, withBranch: true, force: false }, sam = await new Client(w.origin).login('sam')
  expect((await sam.req('POST', url, { fetch: false })).status).toBe(404); expect((await sam.req('POST', url + '/delete', body)).status).toBe(404); expect((await w.admin.req('POST', url + '/delete', { ...body, head: '--all' })).status).toBe(400)
  // Someone else on the machine sees that it is used, but not by what.
  const me = (await w.admin.ok('GET', `/api/machines/${own.id}/access`)).users.find((u: any) => u.name === 'Sam Ito').id; await w.admin.ok('POST', `/api/machines/${own.id}/access`, { userId: me, allow: true, direct: true })
  expect((await sam.ok('POST', url, { fetch: false })).trees.find((t: any) => t.path === open.path)).toMatchObject({ sessions: [], others: 1 })
  // Names: friendly unless chosen, never used twice, and changed without moving anything.
  const call = async (name: string) => { const id = (await w.admin.ok('POST', '/api/threads', { ...message('Called'), target: await w.target('snotrock'), worktree: { from: null, name } })).id; await w.admin.idle(id); return (await w.admin.thread(id))! }, nameOf = async (path: string) => (await w.admin.state()).machines.find((m: any) => m.id === own.id).inventory.checkouts.find((c: any) => c.path === path)?.name
  const a = await call('Über Menü!'), a2 = await call('Über Menü!'); expect([a.branch, a2.branch]).toEqual(['sessions/uber-menu', 'sessions/uber-menu-2']); expect(a.path).toMatch(/\/worktrees\/uber-menu\/outboard$/); expect(await nameOf(a.path)).toBe('Über Menü!')
  const rename = (who: Client, path: string, name: string) => who.req('POST', url + '/rename', { path, name }); expect((await rename(await new Client(w.origin).login('alex'), a.path, 'x')).status).toBe(404); expect((await rename(w.admin, own.repo, 'x')).status).toBe(502); expect((await rename(w.admin, a.path, ' ')).status).toBe(400); expect((await rename(w.admin, a.path, 'Menu')).status).toBe(200); expect(await nameOf(a.path)).toBe('Menu'); expect((await w.admin.thread(a.id))!.path).toBe(a.path)
  for (const x of [a, a2]) { const l = (await w.admin.ok('POST', url, { fetch: false })).trees.find((t: any) => t.path === x.path); await w.admin.ok('POST', url + '/delete', { repo: l.repo, path: l.path, branch: l.branch, head: l.head, changed: 0, withBranch: true, force: false }) }
  const a3 = await call('Uber menu'); expect(a3.branch).toBe('sessions/uber-menu-3'); await w.admin.say(a.id, 'Back'); await w.admin.idle(a.id); expect(await w.admin.thread(a.id)).toMatchObject({ path: a.path, branch: a.branch, lastStatus: 'completed' }); expect(await nameOf(a.path)).toBe('Menu')
  for (const x of [a, a3]) { const l = (await w.admin.ok('POST', url, { fetch: false })).trees.find((t: any) => t.path === x.path); await w.admin.ok('POST', url + '/delete', { repo: l.repo, path: l.path, branch: l.branch, head: l.head, changed: 0, withBranch: true, force: false }) }
  // A folder in which a project starts its sessions stays.
  const p = (await sam.ok('POST', '/api/projects', { machineId: own.id, checkoutId: old.target.checkoutId })).id; expect((await w.admin.ok('POST', url, { fetch: false })).trees.find((t: any) => t.path === old.path).why).toMatch(/a project starts/); expect((await w.admin.req('POST', url + '/delete', body)).status).toBe(409); await sam.ok('DELETE', '/api/projects/' + p)

  // One made by hand has nothing to do with JibJarb: it is only counted.
  git(own.repo, 'worktree', 'add', '-q', '-b', 'by-hand', join(own.repo, '../by-hand')); const some = await w.admin.ok('POST', url, { fetch: false }); expect(some.hidden).toBe(1); expect(some.trees.some((t: any) => t.branch === 'by-hand')).toBe(false); expect(some.trees.find((t: any) => t.path === open.path).of).toMatchObject({ name: 'Outboard' })

  const visit = async (phone: boolean) => { const q = await (await b.newContext({ viewport: phone ? { width: 390, height: 844 } : { width: 1280, height: 900 }, colorScheme: phone ? 'light' : 'dark', hasTouch: phone, isMobile: phone, reducedMotion: 'reduce' })).newPage(); q.setDefaultTimeout(6000); q.on('pageerror', (e) => errors.push(e.message)); await q.goto(w.origin); await q.getByRole('link', { name: /Sign in/ }).click(); await q.getByRole('link', { name: 'Derek McTavish' }).click(); await q.locator('.app .main').waitFor(); await q.goto(`${w.origin}/s/${open.id}`); await q.locator('header').getByText(open.branch!).waitFor(); await q.getByText('Heard: Still open').first().waitFor(); await sleep(150); await q.screenshot({ path: join(shots, phone ? '161-where-phone.png' : '160-where.png') }); expect(await q.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    expect(await q.locator('.where-at .clip').evaluateAll((l) => l.every((e) => e.scrollWidth <= e.clientWidth))).toBe(true)
    await q.locator('header').getByRole('link', { name: /^Worktree / }).click(); await q.waitForURL(/\/worktrees\?session=/); await q.locator('.branch.here', { hasText: open.branch! }).waitFor(); await q.getByText(far.branch!).waitFor(); await q.getByRole('button', { name: 'Check again' }).waitFor(); await sleep(150); await q.screenshot({ path: join(shots, phone ? '163-worktrees-phone.png' : '162-worktrees.png') }); expect(await q.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true); return q }
  const m = await visit(true); await m.context().close(); const q = await visit(false), d = q.getByRole('dialog'), group = (name: string) => q.getByRole('region', { name, exact: true }), row = (t: string, state: string) => group('Outboard').getByRole('listitem').filter({ hasText: t }).filter({ hasText: state }), part = (name: string) => d.getByRole('region', { name, exact: true })
  for (const t of [old, done, far]) await row(t.branch!, 'Can be deleted').waitFor(); await row(left.branch!, '1 uncommitted change').waitFor(); await row(open.branch!, 'No commits yet').waitFor(); await q.getByText('1 other worktree that JibJarb did not make is not shown.').waitFor(); expect(await q.getByText('by-hand').count()).toBe(0)
  await q.getByRole('button', { name: 'Rename the worktree ' + open.branch!.slice(9) }).click(); await d.getByLabel('Name').fill('My own name'); await sleep(150); await q.screenshot({ path: join(shots, '167-rename.png') }); await d.getByRole('button', { name: 'Save' }).click(); await d.waitFor({ state: 'detached' }); await group('Outboard').getByText('My own name').waitFor()
  // The branch the agent switched to is what counts.
  git(open.path, 'switch', '-qc', 'renamed'); await w.admin.say(open.id, 'Again'); await w.admin.idle(open.id); await q.goto(`${w.origin}/s/${open.id}`); await q.locator('header').getByText('renamed', { exact: true }).waitFor(); await q.locator('header').getByText('My own name').waitFor(); await q.goto(w.origin + '/worktrees'); await q.getByText(far.branch!).waitFor()
  await q.getByRole('button', { name: 'Clean up 3…' }).click(); await d.getByRole('button', { name: 'Delete 3' }).waitFor(); await d.getByText('“All done” is archived').waitFor(); expect(await part('Not needed any more').getByRole('checkbox', { checked: true }).count()).toBe(3); expect(await part('Not in use').getByRole('checkbox', { checked: false }).count()).toBe(1); expect(await part('In use').getByRole('checkbox', { checked: false }).count()).toBe(1); await sleep(150); await q.screenshot({ path: join(shots, '164-clean-up.png') })
  await d.getByRole('button', { name: 'Check all', exact: true }).click(); await d.getByRole('button', { name: 'Delete 5 anyway' }).waitFor(); await d.getByText('1 uncommitted change will be lost for good.').waitFor(); await sleep(150); await q.screenshot({ path: join(shots, '168-clean-up-all.png') })
  await d.getByRole('button', { name: 'Uncheck all' }).click(); await d.getByText('0 of 5 checked').waitFor(); expect(await d.getByRole('button', { name: 'Delete 0' }).isDisabled()).toBe(true); await d.getByRole('button', { name: 'Cancel' }).click(); await d.waitFor({ state: 'detached' }); await q.getByRole('button', { name: 'Clean up 3…' }).click(); await d.getByText('3 of 5 checked').waitFor()
  await d.getByRole('button', { name: 'Delete 3' }).click(); await d.waitFor({ state: 'detached' }); await until('no longer listed', async () => !(await q.getByText('Can be deleted').count())); for (const x of [old, far, done]) expect(existsSync(join(x.path, '..'))).toBe(false); expect((await w.admin.thread(done.id)).archived).toBe(true); expect((await w.admin.thread(open.id)).archived).toBe(false); expect(has(own.repo, 'refs/heads/' + old.branch)).toBe(''); expect(existsSync(open.path)).toBe(true); expect(existsSync(left.path)).toBe(true)
  expect((await w.admin.ok('GET', '/api/audit')).filter((a: any) => a.action === 'worktree.deleted' && !a.detail.path.includes('uber')).map((a: any) => a.detail.path).sort()).toEqual([old.path, far.path, done.path].sort())
  await q.getByRole('button', { name: 'Delete the worktree ' + left.branch!.slice(9) }).click(); await d.getByText(/1 uncommitted change will be lost/).waitFor(); await sleep(150); await q.screenshot({ path: join(shots, '165-delete-worktree.png') }); await d.getByRole('button', { name: 'Delete anyway' }).click(); await d.waitFor({ state: 'detached' }); await until('deleted', () => !existsSync(left.path))
  // What was being deleted when the daemon stopped is deleted by the next one.
  const rest = join(far.path, '../outboard.deleted-abc'), other = join(far.path, '../../other/outboard'); mkdirSync(rest, { recursive: true }); writeFileSync(join(rest, 'f'), 'x'); mkdirSync(other, { recursive: true }); w.machines.dunlin!.proc!.kill('SIGINT'); await until('stopped', () => w.machines.dunlin!.proc!.exitCode !== null); await w.run('dunlin'); await until('swept', () => !existsSync(join(rest, '..'))); expect(existsSync(other)).toBe(true)
  // A machine that is offline says so.
  w.machines.dunlin!.proc!.kill('SIGINT'); await q.getByText('dunlin is offline, so its worktrees are not shown.').waitFor({ timeout: 10_000 }); await sleep(150); await q.screenshot({ path: join(shots, '166-offline.png') }); await q.context().close(); expect(errors).toEqual([])
}, 120_000)
