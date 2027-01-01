// Branches of a project here and on the remote: what is merged, and deleting only what is safe or confirmed.
import { afterAll, beforeAll, expect, test } from 'vitest'
import { chromium, type Browser } from 'playwright'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { deleteBranch, listBranches } from '../packages/daemon/branches.ts'
import type { BranchView } from '../packages/protocol/index.ts'
import { Client, git, makeRepo, sleep, until, world, type World } from './fixture.ts'
let w: World, b: Browser, n = 0
const errors: string[] = [], shots = join(import.meta.dirname, '../test-results')
beforeAll(async () => { w = await world({ machines: ['snotrock'] }); b = await chromium.launch(); mkdirSync(shots, { recursive: true }) }, 60_000)
afterAll(async () => { await b?.close(); await w?.close() })
const has = (d: string, ref: string) => { try { return git(d, 'rev-parse', '--verify', '-q', ref) } catch { return '' } }
const commit = (d: string, file: string, text = file) => { writeFileSync(join(d, file), text + '\n'); git(d, 'add', '.'); git(d, 'commit', '-qm', 'Add ' + file) }
/** A clone with a remote and one branch of every kind, and a colleague's clone. */
function setup(dir: string, clone = join(dir, 'app')) {
  const src = join(dir, 'src'), hub = join(dir, 'hub.git'), other = join(dir, 'other'); mkdirSync(dir, { recursive: true }); makeRepo(src); git(dir, 'clone', '-q', '--bare', src, hub); git(dir, 'clone', '-q', hub, clone); git(dir, 'clone', '-q', hub, other)
  const on = (name: string, ...files: string[]) => { git(clone, 'switch', '-qc', name, 'main'); for (const f of files) commit(clone, f) }, back = () => git(clone, 'switch', '-q', 'main')
  on('merged', 'm1'); git(clone, 'push', '-qu', 'origin', 'merged'); back(); git(clone, 'merge', '-q', '--no-ff', '-m', 'Merge', 'merged')
  on('squashed', 's1', 's2'); back(); git(clone, 'merge', '-q', '--squash', 'squashed'); git(clone, 'commit', '-qm', 'Squash')
  on('work', 'w1', 'w2'); on('pushed', 'p1'); git(clone, 'push', '-qu', 'origin', 'pushed'); on('ahead', 'a1'); git(clone, 'push', '-qu', 'origin', 'ahead'); commit(clone, 'a2'); back(); git(clone, 'push', '-q', 'origin', 'main')
  git(clone, 'branch', 'busy'); git(clone, 'worktree', 'add', '-q', join(dir, 'tree'), 'busy')
  git(other, 'switch', '-qc', 'theirs'); commit(other, 't1'); git(other, 'push', '-q', 'origin', 'theirs')
  return { clone, hub, other }
}
const fresh = () => setup(join(w.dir, 'case' + ++n)), rows = async (d: string, fetch = false) => Object.fromEntries((await listBranches(d, fetch)).branches.map((x) => [x.name, x])) as Record<string, BranchView>
const del = (d: string, x: BranchView, local: boolean, remote: boolean, force = false) => deleteBranch(d, { name: x.name, local: local ? x.local!.sha : null, remote: remote ? x.remote!.sha : null, force })

test('what is merged, and where each branch is', async () => {
  const { clone, hub } = fresh(); expect((await rows(clone)).theirs).toBeUndefined(); const r = await rows(clone, true)
  expect(await listBranches(clone, false)).toMatchObject({ base: 'main', remote: 'origin', error: null, more: 0 }); expect(r.main).toMatchObject({ base: true, usedIn: clone })
  expect(r.merged).toMatchObject({ local: { merged: 'yes' }, remote: { merged: 'yes' }, ahead: 0 }); expect(r.squashed).toMatchObject({ local: { merged: 'content' }, remote: null, ahead: 2 }); expect(r.work).toMatchObject({ local: { merged: 'no' }, remote: null, ahead: 2, subject: 'Add w2' })
  expect(r.ahead).toMatchObject({ unpushed: 1, unpulled: 0 }); expect(r.theirs).toMatchObject({ local: null, remote: { merged: 'no' } }); expect(r.busy!.usedIn).toMatch(/\/tree$/); expect(r.HEAD).toBeUndefined()
  // Gone from the remote, and a remote that does not answer.
  git(hub, 'branch', '-D', 'theirs'); expect((await rows(clone, true)).theirs).toBeUndefined(); git(clone, 'remote', 'set-url', 'origin', join(w.dir, 'nowhere')); const bad = await listBranches(clone, true); expect(bad.error).toBeTruthy(); expect(bad.branches.length).toBeGreaterThan(5)
  const empty = join(w.dir, 'empty'); mkdirSync(empty); git(empty, 'init', '-q'); expect(await listBranches(empty, true)).toMatchObject({ base: null, remote: null, branches: [] })
})

test('nothing is lost without force, and only what was shown is deleted', async () => {
  const { clone, hub, other } = fresh(), r = await rows(clone, true)
  await expect(del(clone, r.main!, true, false, true)).rejects.toThrow(/default branch/); await expect(del(clone, r.busy!, true, false, true)).rejects.toThrow(/checked out/); await expect(del(clone, r.work!, true, false)).rejects.toThrow(/nowhere else/); await expect(del(clone, r.pushed!, true, true)).rejects.toThrow(/nowhere else/); await expect(del(clone, r.ahead!, true, false)).rejects.toThrow(/nowhere else/); await expect(del(clone, r.theirs!, false, true)).rejects.toThrow(/nowhere else/)
  expect(Object.keys(await rows(clone, true)).sort()).toEqual(Object.keys(r).sort())
  await del(clone, r.merged!, true, true); expect(has(clone, 'refs/heads/merged') + has(hub, 'refs/heads/merged')).toBe(''); await del(clone, r.squashed!, true, false); await del(clone, r.work!, true, false, true); expect(has(clone, 'refs/heads/work')).toBe('')
  // The commits stay on the remote; not if that copy has gone meanwhile.
  await del(clone, r.pushed!, true, false); expect(has(clone, 'refs/heads/pushed')).toBe(''); expect(has(hub, 'refs/heads/pushed')).toBeTruthy(); git(clone, 'branch', 'pushed', r.pushed!.local!.sha); git(hub, 'branch', '-D', 'pushed'); await expect(del(clone, r.pushed!, true, false)).rejects.toThrow(/nowhere else/)
  // Someone pushed after the list was made, or there is a new commit here.
  commit(other, 't2'); git(other, 'push', '-q', 'origin', 'theirs'); const tip = has(hub, 'refs/heads/theirs'); await expect(del(clone, r.theirs!, false, true, true)).rejects.toThrow(/did not delete/); expect(has(hub, 'refs/heads/theirs')).toBe(tip)
  git(clone, 'switch', '-q', 'ahead'); commit(clone, 'a3'); git(clone, 'switch', '-q', 'main'); await expect(del(clone, r.ahead!, true, false, true)).rejects.toThrow(/changed since/); expect(has(clone, 'refs/heads/ahead')).toBeTruthy()
})

test('a worktree goes with its branch, and what is not committed only when that was shown', async () => {
  const { clone } = fresh(), tree = join(clone, '../tree'), one = async (busy?: (p: string) => boolean) => (await listBranches(clone, false, busy)).branches.find((x) => x.name === 'busy')!
  const go = (x: BranchView, force = false, busy?: (p: string) => boolean) => deleteBranch(clone, { name: 'busy', local: x.local!.sha, remote: null, force, worktree: { path: x.usedIn!, changed: x.tree!.changed } }, busy), stays = () => { expect(existsSync(tree)).toBe(true); expect(has(clone, 'refs/heads/busy')).toBeTruthy() }
  const clean = await one(); expect(clean.tree).toEqual({ changed: 0, why: null }); expect((await rows(clone)).main!.tree).toBeNull()
  // Also when Git is set to hide new files.
  git(clone, 'config', 'status.showUntrackedFiles', 'no'); writeFileSync(join(tree, 'new.txt'), 'x'); await expect(go(clean, true)).rejects.toThrow(/changed since/); const dirty = await one(); expect(dirty.tree!.changed).toBe(1); await expect(go(dirty)).rejects.toThrow(/uncommitted/); stays()
  const working = () => true; expect((await one(working)).tree!.why).toMatch(/session is working/); await expect(go(dirty, true, working)).rejects.toThrow(/session is working/); await expect(deleteBranch(clone, { name: 'busy', local: clean.local!.sha, remote: null, force: true, worktree: { path: clone, changed: 0 } })).rejects.toThrow(/checked out/)
  git(clone, 'worktree', 'lock', tree); expect((await one()).tree!.why).toMatch(/locked/); await expect(go(dirty, true)).rejects.toThrow(/locked/); git(clone, 'worktree', 'unlock', tree)
  git(clone, 'worktree', 'add', '-q', '--detach', join(tree, 'inner')); expect((await one()).tree!.why).toMatch(/inside/); git(clone, 'worktree', 'remove', join(tree, 'inner')); stays()
  // Seen from the worktree itself, it is the folder of the project, and the repository is never one.
  const from = Object.fromEntries((await listBranches(tree, false)).branches.map((x) => [x.name, x])); expect(from.busy!.tree).toBeNull(); expect(from.main!.tree).toBeNull()
  await go(dirty, true); expect(existsSync(tree)).toBe(false); expect(has(clone, 'refs/heads/busy')).toBe(''); expect(git(clone, 'worktree', 'list').split('\n').length).toBe(1)
  // Deleted by hand before: only the branch is left to delete. Commits are still guarded.
  git(clone, 'worktree', 'add', '-q', tree, 'work'); let x = (await rows(clone)).work!; const same = { name: 'work', local: x.local!.sha, remote: null, worktree: { path: x.usedIn!, changed: 0 } }; await expect(deleteBranch(clone, { ...same, force: false })).rejects.toThrow(/nowhere else/); expect(existsSync(tree)).toBe(true)
  rmSync(tree, { recursive: true }); await deleteBranch(clone, { ...same, force: true }); expect(has(clone, 'refs/heads/work')).toBe('')
})

test('only for those with the project, and written down', async () => {
  const dir = join(w.dir, 'api'), root = w.machines.snotrock!, { hub } = setup(dir, join(root.dir, 'app')), id = root.id; await w.admin.ok('POST', `/api/machines/${id}/projects/scan`, {})
  const c = await until('found', async () => (await w.admin.state()).machines[0].inventory.checkouts.find((c: any) => c.path.endsWith('/app'))), p = (await w.admin.ok('POST', '/api/projects', { machineId: id, checkoutId: c.id })).id, url = `/api/projects/${p}/branches`
  const l = await w.admin.ok('POST', url, { fetch: true }), x = l.branches.find((b: any) => b.name === 'squashed'), body = { name: 'squashed', local: x.local.sha, remote: null, force: false }
  const sam = await new Client(w.origin).login('sam'); expect((await sam.req('POST', url, { fetch: false })).status).toBe(404); expect((await sam.req('POST', url + '/delete', body)).status).toBe(404)
  for (const name of ['-D', '--all', 'a b', 'a:b', 'x\ny', '']) expect((await w.admin.req('POST', url + '/delete', { ...body, name })).status, name).toBe(400)
  expect((await w.admin.req('POST', url + '/delete', { ...body, name: 'main', force: true })).status).toBe(502); expect(await w.admin.ok('POST', url + '/delete', body)).toEqual({ error: null }); expect((await w.admin.ok('GET', '/api/audit'))[0]).toMatchObject({ action: 'branch.deleted', target: p, detail: { name: 'squashed', local: x.local.sha } })

  const go = async (phone: boolean) => {
    const q = await (await b.newContext({ viewport: phone ? { width: 390, height: 844 } : { width: 1280, height: 900 }, colorScheme: phone ? 'light' : 'dark', hasTouch: phone, isMobile: phone, reducedMotion: 'reduce' })).newPage(); q.setDefaultTimeout(6000); q.on('pageerror', (e) => errors.push(e.message))
    await q.goto(w.origin); await q.getByRole('link', { name: /Sign in/ }).click(); await q.getByRole('link', { name: 'Derek McTavish' }).click(); await q.getByRole('link', { name: 'New session' }).or(q.getByRole('button', { name: 'Open sessions' })).first().waitFor(); if (phone) await q.getByRole('button', { name: 'Open sessions' }).tap(); const link = q.getByRole('link', { name: 'Branches of app' }), seen = () => link.evaluate((e) => getComputedStyle(e).opacity); if (!phone) { await q.mouse.move(700, 400); expect(await seen()).toBe('0'); await q.getByRole('group', { name: 'app' }).getByText('app', { exact: true }).hover(); await until('shown on hover', async () => (await seen()) === '1') } else { expect(await seen()).toBe('1'); await sleep(250) } await q.screenshot({ path: join(shots, phone ? '94-hover-phone.png' : '94-hover.png') }); if (!phone) await q.locator('.label.project').screenshot({ path: join(shots, '94-icons.png') }); await link.click(); await q.getByText(/origin checked/).waitFor(); await sleep(150); return q
  }
  const m = await go(true); await m.screenshot({ path: join(shots, '96-branches-phone.png') }); expect(await m.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true); await m.context().close()
  const q = await go(false), sheet = q.getByRole('dialog'), row = (name: string) => q.getByRole('listitem').filter({ has: q.getByText(name, { exact: true }) }), yes = sheet.getByRole('button', { name: /^Delete/ }); await q.screenshot({ path: join(shots, '95-branches.png') })
  expect(await row('main').getByRole('button').count()).toBe(0); expect(await row('busy').getByRole('button').count()).toBe(1); await row('ahead').getByText(/1 not pushed/).waitFor()
  // Pushed: safe to delete here. With the remote too, there is a warning.
  await q.getByRole('button', { name: 'Delete pushed' }).click(); await sheet.getByText('The other copy keeps all commits.').waitFor(); await sheet.getByText(/^On origin/).click(); await sheet.getByText(/would be left without a branch/).waitFor(); await sleep(150); await q.screenshot({ path: join(shots, '97-delete.png') }); await sheet.getByText(/^On origin/).click(); await yes.click(); await sheet.waitFor({ state: 'detached' }); await q.getByText(/^git branch pushed /).waitFor(); expect(has(c.path, 'refs/heads/pushed')).toBe(''); expect(has(hub, 'refs/heads/pushed')).toBeTruthy()
  // Merged ones together. The remote is left alone until it is ticked.
  git(c.path, 'branch', 'develop'); await q.getByRole('button', { name: 'Check again' }).click(); await row('develop').waitFor(); await q.getByRole('button', { name: 'Delete merged…' }).click(); await sheet.getByRole('button', { name: 'Delete 2' }).waitFor(); await sheet.getByText(/^On origin/).click(); await sleep(150); await q.screenshot({ path: join(shots, '98-delete-merged.png') }); await yes.click(); await sheet.waitFor({ state: 'detached' }); await row('merged').waitFor({ state: 'detached' }); expect(has(c.path, 'refs/heads/merged') + has(hub, 'refs/heads/merged')).toBe(''); expect(has(c.path, 'refs/heads/develop')).toBeTruthy(); expect(has(c.path, 'refs/heads/busy')).toBe(''); expect(existsSync(join(dir, 'tree'))).toBe(false)
  await q.getByRole('button', { name: 'Delete work' }).click(); await sheet.getByRole('button', { name: 'Delete anyway' }).click(); await row('work').waitFor({ state: 'detached' }); await sleep(150); await q.screenshot({ path: join(shots, '99-deleted.png') }); expect(errors).toEqual([]); await q.context().close()
}, 50_000)
