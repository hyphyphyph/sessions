import { afterAll, beforeAll, expect, test } from 'vitest'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { Client, sleep, until, world, type World } from './fixture.ts'
let w: World
beforeAll(async () => { w = await world({ machines: ['snotrock'] }) })
afterAll(() => w?.close())
const set = (id: string, permission: string, c = w.admin) => c.req('PUT', `/api/threads/${id}/permission`, { permission })
const asks = async (id: string) => (await w.admin.events(id)).filter((e) => e.body.type === 'approval_requested').length
const waiting = (id: string) => until('waiting', async () => (await w.admin.thread(id)).waiting)
const made = (f: string) => existsSync(join(w.machines.snotrock!.repo, f))

test('"Allow everything" is set from the hub, belongs to one session, and can be withdrawn mid-turn', async () => {
  const target = await w.target('snotrock'), id = await w.admin.start(target, '!run touch one'); await waiting(id)
  expect((await w.admin.thread(id)).permission).toBeNull(); expect((await set(id, 'bogus')).status).toBe(400)
  expect((await set(id, 'edits')).status).toBe(200); await sleep(200); expect(made('one')).toBe(false) // commands are not edits
  // Raising it answers the command that is waiting.
  expect((await set(id, 'all')).status).toBe(200); expect(await w.admin.idle(id)).toBe('completed'); expect(made('one')).toBe(true)
  await w.admin.say(id, '!run touch two'); await w.admin.idle(id); expect(made('two')).toBe(true); expect(await asks(id)).toBe(1)
  const sam = await new Client(w.origin).login('sam'); expect((await set(id, 'ask', sam)).status).toBe(404)
  // Lowering it applies to the turn that is running.
  await w.admin.say(id, '!sleep 1500\n!run touch three'); expect((await set(id, 'ask')).status).toBe(200); await waiting(id); expect(made('three')).toBe(false); await w.admin.ok('POST', `/api/threads/${id}/stop`, {}); await w.admin.idle(id)
  const other = await w.admin.start(target, '!run touch five'); await waiting(other); expect(made('five')).toBe(false); await w.admin.ok('POST', `/api/threads/${other}/stop`, {}); await w.admin.idle(other)
})
test('questions and plans still wait, and a plan is never skipped', async () => {
  const target = await w.target('snotrock')
  const { id } = await w.admin.ok('POST', '/api/threads', { target, text: '!ask Which?|A|B', actionId: 'p-ask', permission: 'all' }); await waiting(id); const q = await w.admin.ask(id); await w.admin.ok('POST', `/api/approvals/${q.approvalId}`, { decision: 'allow', answers: { 'Which?': 'A' } }); await w.admin.idle(id)
  await w.admin.ok('POST', `/api/threads/${id}/messages`, { text: '!run touch early\n!propose Do it\n!run touch late', actionId: 'p-plan', mode: 'plan' })
  const early = await w.admin.ask(id, 2); await set(id, 'all'); await sleep(200); expect(made('early')).toBe(false); await w.admin.ok('POST', `/api/approvals/${early.approvalId}`, { decision: 'deny' })
  const plan = await w.admin.ask(id, 3); expect(plan.tool).toBe('Plan'); expect(made('late')).toBe(false); await w.admin.ok('POST', `/api/approvals/${plan.approvalId}`, { decision: 'allow' }); expect(await w.admin.idle(id)).toBe('completed'); expect(made('late')).toBe(true); expect(await asks(id)).toBe(3)
  // Another login starts from its own default.
  const h = await w.admin.ok('POST', `/api/threads/${id}/handoffs`, { machineId: w.machines.snotrock!.id, profileId: 'work' }); await w.admin.ok('POST', `/api/handoffs/${h.id}/commit`, { confirm: true, context: h.context, untracked: [], text: '', actionId: 'p-move' }); expect((await w.admin.thread(id)).permission).toBeNull()
})
test('the picker works in new and existing sessions', async () => {
  const b = await chromium.launch()
  try {
    const p = await b.newPage({ viewport: { width: 1200, height: 800 } }); p.setDefaultTimeout(8000); await p.goto(w.origin); await p.getByRole('link', { name: /Sign in/ }).click(); await p.getByRole('link', { name: 'Derek McTavish' }).click(); await p.getByRole('button', { name: 'New session' }).click()
    const pick = p.getByRole('button', { name: /^Permissions/ }), shows = (l: string) => p.getByRole('button', { name: `Permissions: ${l}`, exact: true }).waitFor(), choose = async (l: string) => { await pick.click(); await p.getByRole('menuitemradio', { name: l }).click(); await shows(l) }, box = p.getByLabel('Message', { exact: true }); await shows('Ask')
    // Moving through the menu changes nothing until one is chosen.
    await pick.click(); await p.keyboard.press('ArrowDown'); await p.keyboard.press('ArrowDown'); await sleep(250); await p.screenshot({ path: join(import.meta.dirname, '../test-results/52-permission-menu.png') }); await p.keyboard.press('Escape'); await shows('Ask'); expect(await pick.evaluate((e) => e === document.activeElement)).toBe(true)
    await choose('Allow everything'); await p.screenshot({ path: join(import.meta.dirname, '../test-results/50-permission.png') })
    await box.fill('!run touch picked'); await box.press('Enter'); await p.waitForURL('**/s/*'); await until('ran', () => made('picked')); await shows('Allow everything')
    await choose('Allow edits'); await until('saved', async () => (await w.admin.state()).threads[0].permission === 'edits'); await p.screenshot({ path: join(import.meta.dirname, '../test-results/51-permission-thread.png') })
    await p.getByRole('button', { name: 'New session' }).click(); await box.waitFor(); await shows('Ask')
  } finally { await b.close() }
})
