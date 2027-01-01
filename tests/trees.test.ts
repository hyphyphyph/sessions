// All worktrees on all machines: what is merged and used, and deleting only what is safe or confirmed.
import { afterAll, beforeAll, expect, test } from 'vitest'
import { chromium, type Browser } from 'playwright'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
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

const message = (text: string) => ({ text, attachments: [], model: null, effort: null, mode: 'default', actionId: crypto.randomUUID() })
test('across machines, with their sessions: shown in the session, and cleaned up', async () => {
  const start = async (machine: string, text: string) => { const target = await w.target(machine), id = (await w.admin.ok('POST', '/api/threads', { ...message(text), target, worktree: { from: null } })).id as string; await w.admin.idle(id); return (await w.admin.thread(id))! }
  const open = await start('snotrock', 'Still open'), old = await start('snotrock', 'Long done'), far = await start('dunlin', 'On the other one'), left = await start('dunlin', 'Left something\n!write src/new.c int x;')
  for (const t of [old, far, left]) await w.admin.ok('PATCH', `/api/threads/${t.id}`, { archived: true })
  const own = w.machines.snotrock!, url = `/api/machines/${own.id}/worktrees`, l = await w.admin.ok('POST', url, { fetch: false }), t = l.trees.find((t: any) => t.path === old.path)
  expect(t).toMatchObject({ project: 'Outboard', branch: old.branch, merged: 'yes', others: 0, sessions: [{ id: old.id, title: 'Long done', archived: true }] })
  const body = { repo: t.repo, path: t.path, branch: t.branch, head: t.head, changed: 0, withBranch: true, force: false }, sam = await new Client(w.origin).login('sam')
  expect((await sam.req('POST', url, { fetch: false })).status).toBe(404); expect((await sam.req('POST', url + '/delete', body)).status).toBe(404); expect((await w.admin.req('POST', url + '/delete', { ...body, head: '--all' })).status).toBe(400)
  // Someone else on the machine sees that it is used, but not by what.
  const me = (await w.admin.ok('GET', `/api/machines/${own.id}/access`)).users.find((u: any) => u.name === 'Sam Ito').id; await w.admin.ok('POST', `/api/machines/${own.id}/access`, { userId: me, allow: true })
  expect((await sam.ok('POST', url, { fetch: false })).trees.find((t: any) => t.path === open.path)).toMatchObject({ sessions: [], others: 1 })
  // A folder in which a project starts its sessions stays.
  const p = (await sam.ok('POST', '/api/projects', { machineId: own.id, checkoutId: old.target.checkoutId })).id; expect((await w.admin.ok('POST', url, { fetch: false })).trees.find((t: any) => t.path === old.path).why).toMatch(/a project starts/); expect((await w.admin.req('POST', url + '/delete', body)).status).toBe(409); await sam.ok('DELETE', '/api/projects/' + p)

  const visit = async (phone: boolean) => { const q = await (await b.newContext({ viewport: phone ? { width: 390, height: 844 } : { width: 1280, height: 900 }, colorScheme: phone ? 'light' : 'dark', hasTouch: phone, isMobile: phone, reducedMotion: 'reduce' })).newPage(); q.setDefaultTimeout(6000); q.on('pageerror', (e) => errors.push(e.message)); await q.goto(w.origin); await q.getByRole('link', { name: /Sign in/ }).click(); await q.getByRole('link', { name: 'Derek McTavish' }).click(); await q.waitForURL(/\/s\//); await q.goto(`${w.origin}/s/${open.id}`); await q.locator('header').getByText(open.branch!).waitFor(); await q.getByText('Heard: Still open').first().waitFor(); await sleep(150); await q.screenshot({ path: join(shots, phone ? '161-where-phone.png' : '160-where.png') }); expect(await q.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    expect(await q.locator('.where-at .clip').evaluateAll((l) => l.every((e) => e.scrollWidth <= e.clientWidth))).toBe(true)
    await q.locator('header').getByRole('link', { name: /^Worktree / }).click(); await q.waitForURL(/\/worktrees\?session=/); await q.locator('.branch.here', { hasText: open.branch! }).waitFor(); await q.getByText(far.branch!).waitFor(); await q.getByRole('button', { name: 'Check again' }).waitFor(); await sleep(150); await q.screenshot({ path: join(shots, phone ? '163-worktrees-phone.png' : '162-worktrees.png') }); expect(await q.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true); return q }
  const m = await visit(true); await m.context().close(); const q = await visit(false), d = q.getByRole('dialog'), group = (name: string) => q.getByRole('region', { name })
  await group('Ready to clean up').getByText(old.branch!).waitFor(); await group('Ready to clean up').getByText(far.branch!).waitFor(); await group('Unused, with something left').getByText(left.branch!).waitFor(); await group('In use').getByText(open.branch!).waitFor()
  // The branch the agent switched to is what counts.
  git(open.path, 'switch', '-qc', 'renamed'); await w.admin.say(open.id, 'Again'); await w.admin.idle(open.id); await q.goto(`${w.origin}/s/${open.id}`); await q.locator('header').getByText('renamed', { exact: true }).waitFor(); await q.goto(w.origin + '/worktrees'); await q.getByText(far.branch!).waitFor()
  await q.getByRole('button', { name: 'Clean up…' }).click(); await d.getByRole('button', { name: 'Delete 2' }).waitFor(); expect(await d.getByText(left.branch!).count()).toBe(0); await d.getByText('renamed').waitFor(); await sleep(150); await q.screenshot({ path: join(shots, '164-clean-up.png') })
  await d.getByRole('button', { name: 'Delete 2' }).click(); await d.waitFor({ state: 'detached' }); await group('Ready to clean up').waitFor({ state: 'detached' }); for (const x of [old, far]) expect(existsSync(join(x.path, '..'))).toBe(false); expect(has(own.repo, 'refs/heads/' + old.branch)).toBe(''); expect(existsSync(open.path)).toBe(true); expect(existsSync(left.path)).toBe(true)
  expect((await w.admin.ok('GET', '/api/audit')).filter((a: any) => a.action === 'worktree.deleted').map((a: any) => a.detail.path).sort()).toEqual([old.path, far.path].sort())
  await q.getByRole('button', { name: 'Delete the worktree ' + left.branch }).click(); await d.getByText(/1 uncommitted change will be lost/).waitFor(); await sleep(150); await q.screenshot({ path: join(shots, '165-delete-worktree.png') }); await d.getByRole('button', { name: 'Delete anyway' }).click(); await d.waitFor({ state: 'detached' }); await until('deleted', () => !existsSync(left.path))
  // A machine that is offline says so.
  w.machines.dunlin!.proc!.kill('SIGINT'); await q.getByText('dunlin is offline, so its worktrees are not shown.').waitFor({ timeout: 10_000 }); await sleep(150); await q.screenshot({ path: join(shots, '166-offline.png') }); await q.context().close(); expect(errors).toEqual([])
}, 60_000)
